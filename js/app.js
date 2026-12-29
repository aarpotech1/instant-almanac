import { CONFIG, SITES, saveSetting, siteInfo } from './config.js';
import { FIELDS, haversineKm, nearestSite } from './geo.js';
import { RadarOverlay } from './radarLayer.js';
import { demoFrame, fetchFrames, fetchHistory, toLayer } from './radarSource.js';
import { cacheStats, clearCache, recentFrames } from './cache.js';
import { AlertWatcher, describeAlert } from './alerts.js';

const $ = (sel) => document.querySelector(sel);

const els = {
  map: $('#map'),
  radar: $('#radar'),
  status: $('#status'),
  gps: $('#gps'),
  banner: $('#banner'),
  legend: $('#legend'),
  legendBar: document.querySelector('.legend-bar'),
  legendMin: $('#legend-min'),
  legendMax: $('#legend-max'),
  legendName: $('#legend-name'),
  controls: $('#controls'),
  site: $('#site'),
  mode: $('#mode'),
  settingsToggle: $('#settings-toggle'),
  sheet: $('#sheet'),
  backend: $('#backend'),
  refresh: $('#refresh'),
  alertsToggle: $('#alerts-toggle'),
  announceTest: $('#announce-test'),
  clearCache: $('#clear-cache'),
  closeSheet: $('#close-sheet'),
  cacheInfo: $('#cache-info'),
  toast: $('#toast'),
};

const state = {
  field: CONFIG.field,
  site: CONFIG.site,
  mode: CONFIG.mode,
  coords: null, // { lat, lon } — GPS position when known
  frames: {},
  layers: [],
  lastSource: null,
  lastUpdate: null,
  loading: false,
};

/* ---- map ---------------------------------------------------------------- */

const startInfo = siteInfo(state.site);
const startCenter = Number.isFinite(startInfo.lon) ? [startInfo.lon, startInfo.lat] : [-84.5555, 42.7325];

const map = new maplibregl.Map({
  container: els.map,
  style: {
    version: 8,
    sources: {
      osm: {
        type: 'raster',
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 18,
        attribution: '© OpenStreetMap contributors',
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#0b0f14' } },
      { id: 'osm', type: 'raster', source: 'osm', paint: { 'raster-brightness-max': 0.82, 'raster-saturation': -0.35, 'raster-contrast': 0.05 } },
    ],
  },
  center: startCenter,
  zoom: 7,
  attributionControl: { compact: true },
  maxZoom: 13,
});

const overlay = new RadarOverlay(map, els.radar);

/* ---- helpers ------------------------------------------------------------ */

let toastTimer = null;
function toast(message, ms = 2600) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, ms);
}

function setStatus(text) {
  els.status.textContent = text;
}

function viewportWidthKm() {
  const b = map.getBounds();
  const midLat = map.getCenter().lat;
  return haversineKm(midLat, b.getWest(), midLat, b.getEast());
}

function effectiveMode() {
  if (state.mode === 'mosaic' || state.mode === 'single') return state.mode;
  return viewportWidthKm() > CONFIG.zoomSwitchKm ? 'mosaic' : 'single';
}

function sitesForMode() {
  const mode = effectiveMode();
  if (mode === 'single') return [state.site];
  const primary = siteInfo(state.site);
  const others = SITES
    .filter((s) => s.id !== state.site)
    .map((s) => ({ s, d: haversineKm(primary.lat, primary.lon, s.lat, s.lon) }))
    .sort((a, b) => a.d - b.d)
    .filter((x) => x.d < 900)
    .slice(0, 5)
    .map((x) => x.s.id);
  return [state.site, ...others];
}

function updateModeLabel() {
  const eff = effectiveMode();
  if (state.mode === 'auto') {
    els.mode.textContent = eff === 'mosaic' ? 'Auto · Mosaic' : 'Auto · Single';
  } else {
    els.mode.textContent = eff === 'mosaic' ? 'Mosaic' : 'Single site';
  }
}

function updateLegend() {
  const field = FIELDS[state.field];
  els.legend.hidden = false;
  els.legendBar.style.background = field.cssGradient(field.stops);
  els.legendMin.textContent = `${field.min}${field.unit ? ` ${field.unit}` : ''}`;
  els.legendMax.textContent = `${field.max}${field.unit ? ` ${field.unit}` : ''}`;
  els.legendName.textContent = field.name;
}

function ageLabel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'unknown age';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins <= 0) return 'just now';
  if (mins === 1) return '1 min old';
  if (mins < 60) return `${mins} min old`;
  return `${Math.round(mins / 60)} h old`;
}

/* ---- rendering pipeline ------------------------------------------------- */

function applyFrames(frames, source) {
  state.frames = frames;
  state.lastSource = source;
  state.lastUpdate = Date.now();

  const mode = effectiveMode();
  const wanted = sitesForMode();
  const layers = [];
  for (const site of wanted) {
    const frame = frames[site];
    if (!frame) continue;
    const layer = toLayer(frame, state.field);
    if (layer) layers.push(layer);
  }
  state.layers = layers;
  overlay.setField(state.field);
  overlay.setLayers(layers);

  const shown = layers.map((l) => l.site);
  const newest = layers.reduce((acc, l) => {
    const t = Date.parse(l.frame.generated_utc);
    return Number.isFinite(t) && t > acc ? t : acc;
  }, 0);

  const bits = [];
  if (mode === 'mosaic' && shown.length > 1) bits.push(`Mosaic · ${shown.length} sites`);
  else bits.push(shown[0] || state.site);
  if (newest) bits.push(ageLabel(new Date(newest).toISOString()));
  const srcLabel = { live: 'live', cache: 'offline cache', demo: 'demo storm' }[source] || source;
  bits.push(srcLabel);
  setStatus(bits.join(' · '));
  updateModeLabel();
}

async function refresh({ force = false } = {}) {
  if (state.loading && !force) return;
  state.loading = true;
  const sites = sitesForMode();
  try {
    const result = await fetchFrames(sites, state.field);
    applyFrames(result.frames, result.source);
  } catch (err) {
    // Last resort: show whatever the rolling cache holds, or the demo storm.
    const cached = await recentFrames(sites, state.field, CONFIG.cacheMinutes).catch(() => []);
    if (cached.length) {
      const latest = {};
      for (const f of cached) latest[f.site] = f;
      applyFrames(latest, 'cache');
    } else {
      const demo = {};
      for (const site of sites) demo[site] = demoFrame(site, state.field, Math.floor(Date.now() / 30000) % 12);
      applyFrames(demo, 'demo');
    }
    setStatus(`feed error: ${err.message || err}`);
  } finally {
    state.loading = false;
  }
  refreshCacheInfo();
}

/* ---- controls ----------------------------------------------------------- */

function populateSites() {
  els.site.innerHTML = '';
  for (const s of SITES) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.id} — ${s.name}`;
    els.site.appendChild(opt);
  }
  if (!SITES.some((s) => s.id === state.site)) {
    const opt = document.createElement('option');
    opt.value = state.site;
    opt.textContent = state.site;
    els.site.appendChild(opt);
  }
  els.site.value = state.site;
}

function setField(field) {
  if (!FIELDS[field]) return;
  state.field = field;
  saveSetting('field', field);
  document.querySelectorAll('.segment button').forEach((b) => {
    b.classList.toggle('on', b.dataset.field === field);
  });
  updateLegend();
  // Repaint from the sweeps already in memory when the field is present,
  // otherwise refetch it.
  const haveField = state.layers.length && state.layers.every((l) => l.frame.fields && l.frame.fields[field]);
  if (haveField) {
    overlay.setField(field);
    state.layers = state.layers.map((l) => toLayer(l.frame, field)).filter(Boolean);
    overlay.setLayers(state.layers);
  } else {
    refresh({ force: true });
  }
}

function setMode(mode) {
  state.mode = mode;
  saveSetting('mode', mode);
  updateModeLabel();
  refresh({ force: true });
}

function selectSite(siteId, { fly = true, fromGps = false } = {}) {
  state.site = siteId;
  saveSetting('site', siteId);
  els.site.value = siteId;
  const info = siteInfo(siteId);
  if (fly && !fromGps && Number.isFinite(info.lon)) {
    map.flyTo({ center: [info.lon, info.lat], zoom: Math.max(map.getZoom(), 7), duration: 800 });
  }
  updateAlertsPosition();
  refresh({ force: true });
}

function updateAlertsPosition() {
  const pos = state.coords || (() => {
    const info = siteInfo(state.site);
    return Number.isFinite(info.lat) ? { lat: info.lat, lon: info.lon } : null;
  })();
  if (pos) watcher.setPosition(pos.lat, pos.lon);
}

/* ---- alerts ------------------------------------------------------------- */

const watcher = new AlertWatcher({
  backendBase: CONFIG.backendBase,
  onAlerts: (features) => renderBanner(features),
  onSpeak: (text) => toast(`Speaking: ${text}`, 4000),
});
watcher.enabled = CONFIG.alerts;

function renderBanner(features) {
  const list = features.map(describeAlert);
  const tornado = list.some((a) => /tornado/i.test(a.event));
  els.banner.classList.toggle('tor', tornado);
  if (!list.length) {
    els.banner.hidden = true;
    els.banner.innerHTML = '';
    return;
  }
  els.banner.hidden = false;
  els.banner.innerHTML = '';
  const sorted = list.sort((a, b) => severityRank(b) - severityRank(a));
  for (const alert of sorted.slice(0, 4)) {
    const row = document.createElement('div');
    row.className = 'alert-row';
    const title = document.createElement('strong');
    title.textContent = alert.event;
    const detail = document.createElement('span');
    detail.textContent = alert.areaDesc ? ` — ${alert.areaDesc}` : '';
    row.append(title, detail);
    els.banner.appendChild(row);
  }
}

function severityRank(alert) {
  const e = alert.event || '';
  if (/tornado/i.test(e)) return 5;
  if (/severe thunderstorm/i.test(e)) return 4;
  if (/flash flood/i.test(e)) return 3;
  if (/warning/i.test(e)) return 2;
  return 1;
}

/* ---- settings sheet ----------------------------------------------------- */

async function refreshCacheInfo() {
  if (els.sheet.hidden) return;
  const stats = await cacheStats();
  const mb = (stats.bytes / (1024 * 1024)).toFixed(1);
  els.cacheInfo.textContent = stats.frames
    ? `${stats.frames} frames cached (≈${mb} MB), oldest ${ageLabel(new Date(stats.oldest).toISOString())}.`
    : 'No frames cached yet.';
}

function openSheet() {
  els.sheet.hidden = false;
  els.controls.hidden = true;
  els.legend.hidden = true;
  els.backend.value = CONFIG.backendBase;
  els.refresh.value = Math.round(CONFIG.refreshMs / 1000);
  els.alertsToggle.checked = watcher.enabled;
  refreshCacheInfo();
}

function closeSheet() {
  els.sheet.hidden = true;
  els.controls.hidden = false;
  els.legend.hidden = false;
  refresh();
}

/* ---- wiring ------------------------------------------------------------- */

document.querySelectorAll('.segment button').forEach((btn) => {
  btn.addEventListener('click', () => setField(btn.dataset.field));
});

els.site.addEventListener('change', () => selectSite(els.site.value));
els.mode.addEventListener('click', () => {
  const order = ['auto', 'mosaic', 'single'];
  setMode(order[(order.indexOf(state.mode) + 1) % order.length]);
});

els.settingsToggle.addEventListener('click', openSheet);
els.closeSheet.addEventListener('click', closeSheet);

els.backend.addEventListener('change', () => {
  const value = els.backend.value.trim().replace(/\/+$/, '');
  saveSetting('backend', value);
  CONFIG.backendBase = value;
  watcher.backendBase = value;
  refresh({ force: true });
});

els.refresh.addEventListener('change', () => {
  const secs = Math.min(600, Math.max(30, Number(els.refresh.value) || 120));
  els.refresh.value = secs;
  CONFIG.refreshMs = secs * 1000;
  saveSetting('refresh', secs);
  scheduleRefresh();
});

els.alertsToggle.addEventListener('change', () => {
  watcher.enabled = els.alertsToggle.checked;
  saveSetting('alerts', watcher.enabled ? 'on' : 'off');
  if (watcher.enabled) watcher.poll();
});

els.announceTest.addEventListener('click', () => {
  watcher.announce('Test alert. Severe thunderstorm warning for Lansing, Michigan.');
});

els.clearCache.addEventListener('click', async () => {
  await clearCache();
  toast('Offline cache cleared');
  refreshCacheInfo();
});

els.gps.addEventListener('click', () => {
  if (!navigator.geolocation) {
    toast('Geolocation not available');
    return;
  }
  setStatus('locating…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude: lat, longitude: lon } = pos.coords;
      state.coords = { lat, lon };
      const near = nearestSite(lat, lon, SITES);
      map.flyTo({ center: [lon, lat], zoom: 8, duration: 900 });
      if (near && near.site.id !== state.site) {
        toast(`Nearest radar: ${near.site.id} (${near.site.name})`);
        selectSite(near.site.id, { fly: false, fromGps: true });
      } else {
        updateAlertsPosition();
      }
      setStatus(`locked to you · ${Math.round((near?.km ?? 0))} km from ${near?.site.id ?? 'radar'}`);
    },
    () => setStatus('location denied — using radar site'),
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 300000 }
  );
});

map.on('load', () => {
  overlay.schedule();
});

map.on('moveend', () => {
  updateModeLabel();
  // Crossing the 150 km threshold flips between mosaic and the single site.
  const needed = sitesForMode();
  const missing = needed.filter((s) => !state.frames[s]);
  if (missing.length) {
    refresh({ force: true });
  } else if (state.lastSource) {
    applyFrames(state.frames, state.lastSource);
  }
});

/* ---- boot + timers ------------------------------------------------------ */

function scheduleRefresh() {
  if (scheduleRefresh.timer) clearInterval(scheduleRefresh.timer);
  scheduleRefresh.timer = setInterval(() => refresh(), CONFIG.refreshMs);
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW failed', err));
  });
}

populateSites();
document.querySelectorAll('.segment button').forEach((b) => {
  b.classList.toggle('on', b.dataset.field === state.field);
});
updateLegend();
updateModeLabel();

// Show whatever is in the rolling cache right away so the loop is usable
// before the first network round-trip finishes.
(async () => {
  const cached = await recentFrames(sitesForMode(), state.field, CONFIG.cacheMinutes).catch(() => []);
  if (cached.length) {
    const latest = {};
    for (const f of cached) latest[f.site] = f;
    applyFrames(latest, 'cache');
  }
})();

refresh({ force: true });
watcher.start();
updateAlertsPosition();
scheduleRefresh();

window.addEventListener('online', () => {
  refresh({ force: true });
  watcher.poll();
});
window.addEventListener('offline', () => {
  toast('Offline — serving cached frames and tiles');
});
