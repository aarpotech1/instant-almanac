/* Safety beacon: while it is on, the app periodically emails the last known
 * address to the address you configured, through the server's /api/beacon
 * endpoint (reverse geocode + email). */
import { CONFIG, saveSetting } from './config.js';

export const BEACON_MIN_INTERVAL_S = 60;
const MOVE_THRESHOLD_DEG = 0.005; // ~500 m: a real move, not GPS jitter

/** Beacon endpoint candidates: the configured backend first, then same origin. */
export function beaconEndpoints(backendBase = CONFIG.backendBase) {
  const bases = [];
  if (backendBase) bases.push(backendBase);
  bases.push('');
  return bases.map((b) => `${b}/api/beacon`);
}

export class LocationBeacon {
  constructor({ onStatus } = {}) {
    this.onStatus = onStatus || (() => {});
    this.enabled = Boolean(CONFIG.beacon.enabled);
    this.email = CONFIG.beacon.email || '';
    this.intervalS = Math.max(BEACON_MIN_INTERVAL_S, Number(CONFIG.beacon.intervalS) || 300);
    this.position = null;
    this.lastSentAt = null;
    this.lastAddress = null;
    this.lastTo = null;
    this.lastError = null;
    this.sending = false;
    this.timer = null;
  }

  /** Called whenever a position (GPS or map) is known. */
  setPosition(lat, lon, accuracy) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const prev = this.position;
    const moved = !prev
      || Math.hypot(lat - prev.lat, lon - prev.lon) > MOVE_THRESHOLD_DEG;
    this.position = { lat, lon, accuracy: Number.isFinite(accuracy) ? accuracy : null };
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

  async configure({ enabled, email, intervalS } = {}) {
    if (enabled !== undefined) this.enabled = Boolean(enabled);
    if (email !== undefined) this.email = String(email).trim();
    if (intervalS !== undefined) {
      this.intervalS = Math.max(BEACON_MIN_INTERVAL_S, Number(intervalS) || 300);
    }
    saveSetting('beacon.enabled', this.enabled ? 'on' : 'off');
    saveSetting('beacon.email', this.email);
    saveSetting('beacon.interval', this.intervalS);
    this.onStatus(this.status());
    if (this.enabled) {
      if (!this.email) {
        this.lastError = 'add an email address for the beacon first';
        this.onStatus(this.status());
      } else if (this.position) {
        await this.sendNow('beacon turned on');
      } else {
        this.lastError = 'waiting for a location — tap Locate or the map';
        this.onStatus(this.status());
      }
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.enabled && this.shouldSend(false)) this.sendNow('interval');
    }, 30000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Email the current position now. Returns the server payload or null. */
  async sendNow(reason = 'manual') {
    if (this.sending) return null;
    if (!this.position) {
      this.lastError = 'no location yet — tap Locate or the map';
      this.onStatus(this.status());
      return null;
    }
    if (!this.email) {
      this.lastError = 'add an email address for the beacon first';
      this.onStatus(this.status());
      return null;
    }
    this.sending = true;
    let payload = null;
    let lastErr = null;
    try {
      for (const url of beaconEndpoints()) {
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              lat: this.position.lat,
              lon: this.position.lon,
              accuracy: this.position.accuracy,
              to: this.email,
              reason,
              at: new Date().toISOString(),
            }),
          });
          if (res.status === 404) {
            lastErr = new Error('beacon endpoint not found on this host');
            continue;
          }
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
          payload = data;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!payload) throw lastErr || new Error('beacon send failed');
      this.lastSentAt = Date.now();
      this.lastAddress = payload.address || null;
      this.lastTo = payload.sentTo || this.email;
      this.lastError = null;
    } catch (err) {
      this.lastError = (err && err.message) || String(err);
    } finally {
      this.sending = false;
      this.onStatus(this.status());
    }
    return payload;
  }

  status() {
    return {
      enabled: this.enabled,
      email: this.email,
      intervalS: this.intervalS,
      sending: this.sending,
      lastSentAt: this.lastSentAt,
      lastAddress: this.lastAddress,
      lastTo: this.lastTo,
      lastError: this.lastError,
      hasPosition: Boolean(this.position),
    };
  }
}

export function describeBeaconStatus(status) {
  if (!status.enabled) return 'Beacon is off.';
  if (status.sending) return 'Beacon: sending your last known address…';
  if (status.lastError) return `Beacon on · ${status.lastError}`;
  if (status.lastSentAt) {
    const mins = Math.max(0, Math.round((Date.now() - status.lastSentAt) / 60000));
    const when = mins <= 0 ? 'just now' : `${mins}m ago`;
    const where = status.lastAddress ? ` — ${status.lastAddress}` : '';
    return `Beacon on · last sent ${when} to ${status.lastTo || status.email}${where}`;
  }
  return `Beacon on · every ${Math.round(status.intervalS / 60)} min to ${status.email || 'no address set'}`;
}
