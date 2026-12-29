const params = new URLSearchParams(location.search);

const ls = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* private mode */ }
  },
};

export const CONFIG = {
  appVersion: '1.1',
  backendBase: (params.get('backend') || ls.get('radar.backend', '')).replace(/\/+$/, ''),
  site: ls.get('radar.site', 'KGRR'),
  field: ls.get('radar.field', 'DBZH'),
  mode: ls.get('radar.mode', 'auto'),
  alerts: ls.get('radar.alerts', 'on') !== 'off',
  refreshMs: Number(ls.get('radar.refresh', 120)) * 1000,
  alertsPollMs: 60000,
  cacheMinutes: 60,
  maxFrames: 30,
  // Zoomed out past this width (km across the viewport) -> stitched mosaic.
  zoomSwitchKm: 150,
  beacon: {
    enabled: ls.get('radar.beacon.enabled', 'off') === 'on',
    contacts: parseContacts(ls.get('radar.beacon.contacts', ''), ls.get('radar.beacon.email', '')),
    intervalS: Number(ls.get('radar.beacon.interval', 300)) || 300,
  },
};

function parseContacts(raw, legacyEmail) {
  const out = [];
  const add = (label, email) => {
    const clean = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) return;
    if (out.some((c) => c.email.toLowerCase() === clean.toLowerCase())) return;
    out.push({ label: String(label || '').trim().slice(0, 40), email: clean });
  };
  try {
    const saved = JSON.parse(raw || '[]');
    if (Array.isArray(saved)) {
      for (const item of saved) add(item && item.label, item && item.email);
    }
  } catch { /* a fresh list */ }
  if (!out.length && legacyEmail) add('Me', legacyEmail);
  return out;
}

export function saveSetting(key, value) {
  ls.set(`radar.${key}`, String(value));
}

// WSR-88D site table (radar site id -> name + coordinates for nearest-site lock).
export const SITES = [
  { id: 'KGRR', name: 'Grand Rapids, MI', lat: 42.8939, lon: -85.5449 },
  { id: 'KDTX', name: 'Detroit / White Lake, MI', lat: 42.6999, lon: -83.4717 },
  { id: 'KAPX', name: 'Gaylord, MI', lat: 44.9071, lon: -84.7197 },
  { id: 'KIWX', name: 'Northern Indiana, IN', lat: 41.3587, lon: -85.7 },
  { id: 'KCLE', name: 'Cleveland, OH', lat: 41.4132, lon: -81.8604 },
  { id: 'KIND', name: 'Indianapolis, IN', lat: 39.7075, lon: -86.2803 },
  { id: 'KILN', name: 'Wilmington, OH', lat: 39.4203, lon: -83.8217 },
  { id: 'KLOT', name: 'Chicago / Romeoville, IL', lat: 41.6044, lon: -88.0848 },
  { id: 'KMKX', name: 'Milwaukee, WI', lat: 42.9678, lon: -88.5506 },
  { id: 'KARX', name: 'La Crosse, WI', lat: 43.8228, lon: -91.1911 },
  { id: 'KDMX', name: 'Des Moines, IA', lat: 41.7312, lon: -93.7229 },
  { id: 'KEAX', name: 'Kansas City / Pleasant Hill, MO', lat: 38.8102, lon: -94.2645 },
  { id: 'KSGF', name: 'Springfield, MO', lat: 37.2351, lon: -93.4004 },
  { id: 'KLSX', name: 'St. Louis, MO', lat: 38.6987, lon: -90.6828 },
  { id: 'KPAH', name: 'Paducah, KY', lat: 37.0683, lon: -88.7719 },
  { id: 'KDVN', name: 'Quad Cities, IA', lat: 41.6116, lon: -90.5809 },
  { id: 'KGRB', name: 'Green Bay, WI', lat: 44.4989, lon: -88.1111 },
  { id: 'KBUF', name: 'Buffalo, NY', lat: 42.9488, lon: -78.7369 },
  { id: 'KPBZ', name: 'Pittsburgh, PA', lat: 40.5317, lon: -80.2183 },
  { id: 'KOKX', name: 'New York / Upton, NY', lat: 40.8656, lon: -72.8639 },
  { id: 'KFFC', name: 'Atlanta / Peachtree City, GA', lat: 33.3636, lon: -84.5636 },
  { id: 'KTBW', name: 'Tampa Bay / Ruskin, FL', lat: 27.7055, lon: -82.4018 },
  { id: 'KAMX', name: 'Miami, FL', lat: 25.6111, lon: -80.4128 },
  { id: 'KHTX', name: 'Huntsville, AL', lat: 34.9306, lon: -86.0836 },
  { id: 'KMOB', name: 'Mobile, AL', lat: 30.6795, lon: -88.2397 },
  { id: 'KLIX', name: 'New Orleans / Slidell, LA', lat: 30.3367, lon: -89.8254 },
];

export const SITE_BY_ID = Object.fromEntries(SITES.map((s) => [s.id, s]));

export function siteInfo(id) {
  return SITE_BY_ID[id] || { id, name: id, lat: NaN, lon: NaN };
}
