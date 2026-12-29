/* INSTANT ALMANAC — DATA BEACON
 *
 * Captain Rick's design: a stranded outdoorsman's beacon. Arm it, list the
 * contacts who should get your location, and the Almanac keeps your last known
 * position logged on the device. One tap sends the beacon to the whole list.
 *
 * Two ways out, in order:
 *  1. Through this project's server (POST /api/beacon): it reverse-geocodes the
 *     position with OpenStreetMap Nominatim and emails the last known address
 *     straight to every contact on the list, on the interval and when you move.
 *  2. With no server mail available it falls back to the oldest trick there is:
 *     it writes the message — your last known address, or your coordinates and
 *     a map link when there is no signal to look the address up — and opens it
 *     in your mail app (or the share sheet) for you to send.
 *
 * Honest limits, stated in the open: a web app cannot send mail by itself, so
 * the fallback rides your own mail app or the share sheet; and an address
 * lookup needs a signal — without one, the coordinates ARE the address, and
 * the map link opens on any phone that receives them.
 */
import { CONFIG, saveSetting } from './config.js';

export const BEACON_MIN_INTERVAL_S = 60;
export const MAX_CONTACTS = 10;
const MOVE_THRESHOLD_DEG = 0.005; // ~500 m: a real move, not GPS jitter
const LOG_KEY = 'almanac_beacon_log.v1';
const MAX_FIXES = 50;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function loadLog() {
  try {
    const saved = JSON.parse(localStorage.getItem(LOG_KEY) || 'null');
    if (saved && Array.isArray(saved.fixes)) return saved.fixes.slice(-MAX_FIXES);
  } catch { /* a fresh log */ }
  return [];
}

function saveLog(fixes) {
  try { localStorage.setItem(LOG_KEY, JSON.stringify({ fixes })); } catch { /* storage blocked */ }
}

function cleanContacts(list) {
  const out = [];
  const source = Array.isArray(list) ? list : [];
  for (const item of source) {
    const email = String((item && item.email) || '').trim();
    const label = String((item && item.label) || '').trim().slice(0, 40);
    if (!EMAIL_RE.test(email)) continue;
    if (out.some((c) => c.email.toLowerCase() === email.toLowerCase())) continue;
    out.push({ label, email });
    if (out.length >= MAX_CONTACTS) break;
  }
  return out;
}

/** Beacon endpoint candidates: the configured backend first, then same origin. */
export function beaconEndpoints(backendBase = CONFIG.backendBase) {
  const bases = [];
  if (backendBase) bases.push(backendBase);
  bases.push('');
  return bases.map((b) => `${b}/api/beacon`);
}

function addressEndpoints(backendBase = CONFIG.backendBase) {
  const bases = [];
  if (backendBase) bases.push(backendBase);
  bases.push('');
  return bases.map((b) => `${b}/api/address`);
}

export class LocationBeacon {
  constructor({ onStatus } = {}) {
    this.onStatus = onStatus || (() => {});
    this.enabled = Boolean(CONFIG.beacon.enabled);
    this.contacts = cleanContacts(CONFIG.beacon.contacts || []);
    this.intervalS = Math.max(BEACON_MIN_INTERVAL_S, Number(CONFIG.beacon.intervalS) || 300);
    this.position = null;
    this.fixes = loadLog();
    this.lastSentAt = null;
    this.lastAddress = null;
    this.lastTo = [];
    this.lastMode = null;
    this.lastError = null;
    this.sending = false;
    this.timer = null;
    this.watchId = null;
  }

  get emails() {
    return this.contacts.map((c) => c.email);
  }

  addContact(label, email) {
    const merged = cleanContacts([...this.contacts, { label, email }]);
    const added = merged.length > this.contacts.length;
    this.contacts = merged;
    saveSetting('beacon.contacts', JSON.stringify(this.contacts));
    this.onStatus(this.status());
    return added;
  }

  removeContact(email) {
    const target = String(email || '').toLowerCase();
    this.contacts = this.contacts.filter((c) => c.email.toLowerCase() !== target);
    saveSetting('beacon.contacts', JSON.stringify(this.contacts));
    this.onStatus(this.status());
  }

  /** Called whenever a position (GPS or map) is known. Logs it and, while the
   * beacon is armed, sends when the interval or a real move says so. */
  setPosition(lat, lon, accuracy, source = 'gps') {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const prev = this.position;
    const moved = !prev || Math.hypot(lat - prev.lat, lon - prev.lon) > MOVE_THRESHOLD_DEG;
    const acc = Number.isFinite(accuracy) ? accuracy : 0;
    this.position = { lat, lon, accuracy: acc || null };
    this.fixes.push({ t: Date.now(), lat, lon, acc, src: source });
    if (this.fixes.length > MAX_FIXES) this.fixes = this.fixes.slice(-MAX_FIXES);
    saveLog(this.fixes);
    if (this.enabled && this.shouldSend(moved)) {
      this.sendNow(moved ? 'position changed' : 'interval');
    }
    this.onStatus(this.status());
  }

  shouldSend(moved) {
    if (!this.position) return false;
    if (!this.lastSentAt) return true;
    const elapsedMs = Date.now() - this.lastSentAt;
    if (moved && elapsedMs >= BEACON_MIN_INTERVAL_S * 1000) return true;
    return elapsedMs >= this.intervalS * 1000;
  }

  /** Arm/disarm and store the contact list + interval. */
  async configure({ enabled, contacts, intervalS } = {}) {
    const wasEnabled = this.enabled;
    if (enabled !== undefined) this.enabled = Boolean(enabled);
    if (contacts !== undefined) {
      this.contacts = cleanContacts(contacts);
      saveSetting('beacon.contacts', JSON.stringify(this.contacts));
    }
    if (intervalS !== undefined) {
      this.intervalS = Math.max(BEACON_MIN_INTERVAL_S, Number(intervalS) || 300);
    }
    saveSetting('beacon.enabled', this.enabled ? 'on' : 'off');
    saveSetting('beacon.interval', this.intervalS);

    if (this.enabled && !wasEnabled) this.startWatch();
    if (!this.enabled && wasEnabled) this.stopWatch();

    this.onStatus(this.status());
    if (this.enabled && this.enabled !== wasEnabled) {
      if (!this.contacts.length) {
        this.lastError = 'add a contact for the beacon first';
      } else if (this.position) {
        await this.sendNow('beacon armed');
      } else {
        this.lastError = 'waiting for a position fix';
      }
      this.onStatus(this.status());
    }
  }

  startWatch() {
    if (this.watchId !== null || !navigator.geolocation) return;
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this.setPosition(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, 'gps'),
      () => { /* no fix yet; the last logged position still stands */ },
      { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 }
    );
  }

  stopWatch() {
    if (this.watchId === null || !navigator.geolocation) return;
    navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
  }

  start() {
    if (this.timer) return;
    if (this.enabled) this.startWatch();
    this.timer = setInterval(() => {
      if (this.enabled && this.shouldSend(false)) this.sendNow('interval');
    }, 30000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopWatch();
  }

  /** Reverse-geocode through our server, then Nominatim directly as a fallback. */
  async resolveAddress(lat, lon) {
    for (const url of addressEndpoints()) {
      try {
        const res = await fetch(`${url}?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`);
        if (!res.ok) continue;
        const data = await res.json();
        if (data && data.address) return data.address;
      } catch { /* try the next way */ }
    }
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}`;
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.display_name ? data.display_name : null;
    } catch {
      return null;
    }
  }

  beaconText(fix, address) {
    const when = new Date(fix.t || Date.now()).toLocaleString();
    const mapUrl = `https://www.google.com/maps?q=${fix.lat.toFixed(6)},${fix.lon.toFixed(6)}`;
    return [
      'INSTANT ALMANAC — DATA BEACON',
      'This is my last known location, sent from my Instant Almanac.',
      '',
      `When: ${when}`,
      address ? `Address: ${address}` : null,
      `Coordinates: ${fix.lat.toFixed(6)}, ${fix.lon.toFixed(6)}${fix.acc ? ` (accurate to about ${Math.round(fix.acc)} m)` : ''}`,
      `Map: ${mapUrl}`,
      '',
      'If you cannot reach me, this is where to look.',
    ].filter((line) => line !== null).join('\n');
  }

  /** Send the last known position to every contact. Returns the payload or null. */
  async sendNow(reason = 'manual') {
    if (this.sending) return null;
    if (!this.position) {
      this.lastError = 'no location yet — tap Locate or the map';
      this.onStatus(this.status());
      return null;
    }
    if (!this.contacts.length) {
      this.lastError = 'add a contact for the beacon first';
      this.onStatus(this.status());
      return null;
    }

    this.sending = true;
    this.onStatus(this.status());
    const emails = this.emails;
    const payloadBody = {
      lat: this.position.lat,
      lon: this.position.lon,
      accuracy: this.position.accuracy,
      to: emails,
      reason,
      at: new Date(Date.now()).toISOString(),
    };

    let serverPayload = null;
    let serverErr = null;
    try {
      for (const url of beaconEndpoints()) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payloadBody),
          });
          if (res.status === 404) {
            serverErr = new Error('beacon endpoint not found on this host');
            continue;
          }
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
          if (data && data.ok === false) throw new Error(data.error || 'the email was not sent');
          serverPayload = data;
          serverErr = null;
          break;
        } catch (err) {
          serverErr = err;
        }
      }
    } finally {
      this.sending = false;
    }

    if (serverPayload) {
      this.lastSentAt = Date.now();
      this.lastAddress = serverPayload.address || null;
      this.lastTo = Array.isArray(serverPayload.sentTo) ? serverPayload.sentTo : emails;
      this.lastMode = 'server';
      this.lastError = null;
      this.onStatus(this.status());
      return { ...serverPayload, mode: 'server', sentTo: this.lastTo };
    }

    // Server mail unavailable: write the message and hand it to the mail app
    // (or the share sheet / clipboard), exactly as a trail beacon should.
    const fix = { ...this.position, t: Date.now() };
    const address = await this.resolveAddress(fix.lat, fix.lon);
    const text = this.beaconText(fix, address);
    this.lastSentAt = Date.now();
    this.lastAddress = address;
    this.lastTo = emails;
    this.lastError = serverErr ? (serverErr.message || String(serverErr)) : null;

    let mode = 'draft';
    try {
      const href = `mailto:${encodeURIComponent(emails.join(','))}?subject=${encodeURIComponent('DATA BEACON — my last known location')}&body=${encodeURIComponent(text)}`;
      window.location.href = href;
      mode = 'mailto';
    } catch {
      if (navigator.share) {
        navigator.share({ title: 'DATA BEACON — my last known location', text }).catch(() => {});
        mode = 'share';
      } else if (navigator.clipboard) {
        navigator.clipboard.writeText(text).catch(() => {});
        mode = 'clipboard';
      }
    }
    this.lastMode = mode;
    this.onStatus(this.status());
    return { ok: true, mode, address, sentTo: emails, recipientCount: emails.length };
  }

  status() {
    return {
      enabled: this.enabled,
      contacts: this.contacts.slice(),
      emails: this.emails,
      intervalS: this.intervalS,
      sending: this.sending,
      lastSentAt: this.lastSentAt,
      lastAddress: this.lastAddress,
      lastTo: this.lastTo.slice(),
      lastMode: this.lastMode,
      lastError: this.lastError,
      hasPosition: Boolean(this.position),
      fixes: this.fixes.length,
    };
  }
}

export function describeBeaconStatus(status) {
  const contacts = Array.isArray(status.contacts) ? status.contacts : [];
  const emails = Array.isArray(status.emails) ? status.emails : [];
  const toList = (list) => {
    if (!list || !list.length) return 'no contacts set';
    if (list.length === 1) return list[0];
    return `${list.length} contacts (${list.join(', ')})`;
  };

  if (!status.enabled) {
    return contacts.length
      ? `Beacon is OFF. Arm it before you head out. Contacts: ${toList(emails)}.`
      : 'Beacon is OFF. Arm it before you head out.';
  }
  if (status.sending) return `Beacon ARMED — sending your last known address to ${toList(emails)}…`;
  if (status.lastSentAt) {
    const mins = Math.max(0, Math.round((Date.now() - status.lastSentAt) / 60000));
    const when = mins <= 0 ? 'just now' : `${mins}m ago`;
    const where = status.lastAddress ? ` — ${status.lastAddress}` : '';
    const mode = status.lastMode || 'server';
    const targets = Array.isArray(status.lastTo) && status.lastTo.length ? status.lastTo : emails;
    let how;
    if (mode === 'server') how = `to ${toList(targets)}`;
    else if (mode === 'mailto') how = `written to your mail app for ${toList(targets)}`;
    else if (mode === 'share') how = `opened in the share sheet for ${toList(targets)}`;
    else if (mode === 'clipboard') how = `copied for ${toList(targets)}`;
    else how = `ready to send to ${toList(targets)}`;
    return `Beacon ARMED — last sent ${when} ${how}${where}`;
  }
  if (status.lastError) return `Beacon ARMED — ${status.lastError}`;
  if (!status.hasPosition) return `Beacon ARMED — waiting for the first position fix · every ${Math.round(status.intervalS / 60)} min to ${toList(emails)}`;
  return `Beacon ARMED — every ${Math.round(status.intervalS / 60)} min to ${toList(emails)}`;
}
