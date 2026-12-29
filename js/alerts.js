/* National Weather Service alert pipeline: polling, deduplication, spoken
 * announcements (with audio ducking) and OS notifications for emergencies. */

const SEEN_KEY = 'radar.alerts.seen';
const SEEN_TTL_MS = 3 * 60 * 60 * 1000; // forget ids after 3 hours

/** Any NWS warning or emergency gets spoken; statements/advisories do not. */
export function isSpokenEvent(event) {
  const e = String(event || '');
  return /warning|emergency/i.test(e);
}

/** 5 = tornado, 4 = other emergencies / severe t-storm, 3 = flash flood, 2 = other warnings. */
export function alertRank(event) {
  const e = String(event || '');
  if (/tornado/i.test(e)) return 5;
  if (/emergency/i.test(e)) return 5;
  if (/severe thunderstorm/i.test(e)) return 4;
  if (/flash flood/i.test(e)) return 3;
  if (/warning/i.test(e)) return 2;
  return 1;
}

function loadSeen() {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
    const now = Date.now();
    const out = {};
    for (const [id, ts] of Object.entries(raw)) {
      if (now - ts < SEEN_TTL_MS) out[id] = ts;
    }
    return out;
  } catch {
    return {};
  }
}

function saveSeen(seen) {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* ignore */ }
}

export class AlertWatcher {
  constructor({ onAlerts, backendBase, onSpeak } = {}) {
    this.onAlerts = onAlerts || (() => {});
    this.onSpeak = onSpeak || (() => {});
    this.backendBase = backendBase || '';
    this.lat = null;
    this.lon = null;
    this.seen = loadSeen();
    this.timer = null;
    this.enabled = true;
    this.features = [];
    this._ducking = false;
    this._ducked = [];
    this._speakQueue = [];
    this._speaking = false;
  }

  setPosition(lat, lon) {
    if (this.lat === lat && this.lon === lon) return;
    this.lat = lat;
    this.lon = lon;
    this.poll();
  }

  start() {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), 60000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async poll() {
    if (!this.enabled || this.lat === null || this.lon === null) return;
    const lat = this.lat.toFixed(4);
    const lon = this.lon.toFixed(4);
    let payload = null;

    // api.weather.gov is the authoritative NWS CAP feed and is CORS-open; the
    // backend proxy is the fallback when the browser cannot reach it.
    try {
      const url = `https://api.weather.gov/alerts/active?point=${lat},${lon}&status=actual&message_type=alert`;
      const res = await fetch(url, { headers: { Accept: 'application/geo+json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      payload = await res.json();
    } catch {
      if (this.backendBase) {
        try {
          const res = await fetch(`${this.backendBase}/alerts?lat=${lat}&lon=${lon}`);
          if (res.ok) payload = await res.json();
        } catch { /* offline: keep the last known alerts */ }
      }
    }
    if (!payload) return;

    const features = Array.isArray(payload.features) ? payload.features : [];
    this.features = features;
    this.onAlerts(features);

    for (const feature of features) {
      const props = feature.properties || {};
      const id = feature.id || `${props.event}:${props.sent}`;
      if (!id || this.seen[id]) continue;
      this.seen[id] = Date.now();
      if (!isSpokenEvent(props.event)) continue;

      const text = [
        props.event,
        props.areaDesc ? `for ${props.areaDesc}` : '',
      ].filter(Boolean).join(' ');
      this.announce(text, feature);
      this.notify(feature);
    }
    saveSeen(this.seen);
  }

  /** Post an OS notification for urgent NWS alerts when the user allowed it. */
  notify(feature) {
    const props = feature.properties || {};
    if (alertRank(props.event) < 3) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const n = new Notification(props.event || 'NWS Alert', {
        body: [props.areaDesc, props.headline].filter(Boolean).join(' — ').slice(0, 240),
        tag: feature.id || props.event,
        requireInteraction: true,
      });
      n.onclick = () => {
        try { window.focus(); } catch { /* ignore */ }
        n.close();
      };
    } catch { /* notification construction blocked */ }
  }

  announce(text, feature) {
    this.onSpeak(text, feature);
    this._speakQueue.push(text);
    this.flushSpeech();
  }

  flushSpeech() {
    if (this._speaking) return;
    const text = this._speakQueue.shift();
    if (!text) return;
    if (!('speechSynthesis' in window)) return;
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1.0;
    utter.pitch = 1.0;
    utter.volume = 1.0;
    this._speaking = true;

    const finish = () => {
      this._speaking = false;
      this.unduck();
      this.flushSpeech();
    };
    utter.onstart = () => this.duck();
    utter.onend = finish;
    utter.onerror = finish;

    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  }

  /** Lower any playing audio/video so the readout is audible. */
  duck() {
    if (this._ducking) return;
    this._ducking = true;
    this._ducked = [];
    document.querySelectorAll('audio, video').forEach((el) => {
      if (el.paused || el.muted) return;
      this._ducked.push([el, el.volume]);
      el.volume = Math.min(el.volume, 0.15);
    });
    // Hook for a player outside the DOM (e.g. a background radio widget).
    if (typeof window.radarDuck === 'function') {
      try { window.radarDuck(true); } catch { /* ignore */ }
    }
  }

  unduck() {
    if (!this._ducking) return;
    this._ducking = false;
    for (const [el, vol] of this._ducked) {
      try { el.volume = vol; } catch { /* ignore */ }
    }
    this._ducked = [];
    if (typeof window.radarDuck === 'function') {
      try { window.radarDuck(false); } catch { /* ignore */ }
    }
  }
}

export function describeAlert(feature) {
  const p = feature.properties || {};
  return {
    id: feature.id,
    event: p.event || 'Alert',
    headline: p.headline || p.description || '',
    areaDesc: p.areaDesc || '',
    severity: p.severity || '',
    expires: p.expires || p.ends || '',
    sender: p.senderName || 'National Weather Service',
    url: p.uri || '',
  };
}
