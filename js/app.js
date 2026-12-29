import { CONFIG, SITES, saveSetting, siteInfo } from './config.js';
import { ECHO_MIN_DBZ, FIELDS, haversineKm, nearestSite, prepareSweep, rampCss } from './geo.js';
import { RadarOverlay } from './radarLayer.js';
import { demoFrame, fetchFrames, toLayer } from './radarSource.js';
import { cacheStats, clearCache, recentFrames } from './cache.js';
import { AlertWatcher, alertRank, describeAlert } from './alerts.js';
import { analyzeSweep, offsetFromRadar, valueAt } from './analysis.js';
import { LocationBeacon, describeBeaconStatus } from './beacon.js';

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
  readout: $('#readout'),
  controls: $('#controls'),
  site: $('#site'),
  mode: $('#mode'),
  settingsToggle: $('#settings-toggle'),
  sheet: $('#sheet'),
  backend: $('#backend'),
  refresh: $('#refresh'),
  alertsToggle: $('#alerts-toggle'),
  enableNotif: $('#enable-notif'),
  centerLoc: $('#center-loc'),
  announceTest: $('#announce-test'),
  clearCache: $('#clear-cache'),
  closeSheet: $('#close-sheet'),
  beaconChip: $('#beacon-chip'),
  beaconContacts: $('#beacon-contacts'),
  beaconContactLabel: $('#beacon-contact-label'),
  beaconContactEmail: $('#beacon-contact-email'),
  beaconAdd: $('#beacon-add'),
  beaconArm: $('#beacon-arm'),
  beaconSend: $('#beacon-send'),
  beaconStatus: $('#beacon-status'),
  locInfo: $('#loc-info'),
  cacheInfo: $('#cache-info'),
  toast: $('#toast'),
};

const state = {
  field: CONFIG.field,
  site: CONFIG.site,
  mode: CONFIG.mode,
  coords: null, // { lat, lon, accuracy } — the user's location, from GPS or the map
  frames: {},
  layers: [],
  lastSource: null,
  lastUpdate: null,
  loading: false,
  probe: null, // last tapped map point for the readout card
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
  els.legendBar.style.background = rampCss(state.field);
  els.legendMin.textContent = `${field.min}${field.unit ? ` ${field.unit}` : ''}`;
  els.legendMax.textContent = `${field.max}${field.unit ? ` ${field.unit}` : ''}`;
  els.legendName.textContent = field.name;
}

function ageLabel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'unknown age';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins <= 0) return 'just now';
  if (mins < 60) return `${mins}m old`;
  return `${Math.round(mins / 60)}h old`;
}

/* Prepared sweeps are expensive to rebuild, so cache one per frame+field. */
const sweepCache = new WeakMap();
function preparedSweep(frame, field) {
  if (!frame || !frame.fields || !frame.fields[field]) return null;
  let perFrame = sweepCache.get(frame);
  if (!perFrame) {
    perFrame = {};
    sweepCache.set(frame, perFrame);
  }
  if (!perFrame[field]) perFrame[field] = prepareSweep(frame.fields[field]);
  return perFrame[field];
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
  if (mode === 'mosaic' && shown.length > 1) bits.push(`Mosaic ${shown.length} · ${state.site}`);
  else bits.push(shown[0] || state.site);
  if (newest) bits.push(ageLabel(new Date(newest).toISOString()));
  // Location goes before the data source: on a narrow header it is the part
  // worth keeping when the line truncates.
  if (state.coords) {
    const near = nearestSite(state.coords.lat, state.coords.lon, SITES);
    if (near) bits.push(`you ${Math.round(near.km)} km`);
  }
  const srcLabel = { live: 'live', cache: 'cached', demo: 'demo' }[source] || source;
  bits.push(srcLabel);
  setStatus(bits.join(' · '));
  updateModeLabel();

  updateRangeRings();
  updateFeatureMarkers();
  if (state.probe) renderReadout(state.probe);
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

/* ---- map annotations: range rings, hazard markers, probe readout -------- */

function ringCoords(lat, lon, km) {
  const coords = [];
  for (let az = 0; az <= 360; az += 6) {
    const p = offsetFromRadar(lat, lon, az, km);
    coords.push([p.lon, p.lat]);
  }
  return coords;
}

function updateRangeRings() {
  if (!map.isStyleLoaded()) return;
  const info = siteInfo(state.site);
  if (!Number.isFinite(info.lat) || !Number.isFinite(info.lon)) return;
  const data = {
    type: 'FeatureCollection',
    features: [25, 50, 100, 150].map((km) => ({
      type: 'Feature',
      properties: { km },
      geometry: { type: 'LineString', coordinates: ringCoords(info.lat, info.lon, km) },
    })),
  };
  const src = map.getSource('rings');
  if (src) {
    src.setData(data);
    return;
  }
  map.addSource('rings', { type: 'geojson', data });
  map.addLayer({
    id: 'rings-line',
    type: 'line',
    source: 'rings',
    paint: { 'line-color': 'rgba(230,238,248,0.30)', 'line-width': 1, 'line-dasharray': [2, 3] },
  });
}

let featureMarkers = [];

function updateFeatureMarkers() {
  for (const marker of featureMarkers) marker.remove();
  featureMarkers = [];

  const frame = state.frames[state.site];
  if (!frame) return;
  const lat = frame.station_lat;
  const lon = frame.station_lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

  const features = analyzeSweep({
    lat,
    lon,
    dbz: preparedSweep(frame, 'DBZH'),
    vrad: preparedSweep(frame, 'VRADH'),
    rhohv: preparedSweep(frame, 'RHOHV'),
  });

  // Stack labels that would land on the same spot so none is hidden.
  const placed = [];
  for (const feat of features) {
    const el = document.createElement('div');
    el.className = `feature-marker ${feat.type}`;
    el.textContent = feat.label;
    const pt = map.project([feat.lon, feat.lat]);
    let stack = 0;
    while (placed.some((p) => Math.hypot(p.x - pt.x, p.y - pt.y - stack * 38) < 34)) stack++;
    placed.push({ x: pt.x, y: pt.y, stack });
    const marker = new maplibregl.Marker({ element: el, anchor: 'bottom', offset: [0, -stack * 38] })
      .setLngLat([feat.lon, feat.lat])
      .addTo(map);
    featureMarkers.push(marker);
  }
}

function renderReadout(latLon) {
  const { lat, lon } = latLon;
  const frame = state.frames[state.site];
  const info = siteInfo(state.site);
  const radarLat = frame?.station_lat ?? info.lat;
  const radarLon = frame?.station_lon ?? info.lon;

  const parts = [];
  let rel = null;
  if (frame && Number.isFinite(radarLat) && Number.isFinite(radarLon)) {
    const dbz = preparedSweep(frame, 'DBZH');
    const vrad = preparedSweep(frame, 'VRADH');
    const cc = preparedSweep(frame, 'RHOHV');
    const d = valueAt(dbz, radarLat, radarLon, lat, lon);
    const v = valueAt(vrad, radarLat, radarLon, lat, lon);
    const c = valueAt(cc, radarLat, radarLon, lat, lon);
    rel = d || v || c;
    // The doppler products only exist inside echo, so gate them on the same
    // reflectivity cut the renderer uses.
    const inEcho = !dbz || (d !== null && d.value >= ECHO_MIN_DBZ);
    if (inEcho) {
      if (d) parts.push(`${d.value.toFixed(0)} dBZ`);
      if (v) parts.push(`${v.value.toFixed(0)} m/s`);
      if (c) parts.push(`CC ${c.value.toFixed(2)}`);
    }
    if (rel) {
      parts.push(`${rel.rangeKm.toFixed(0)} km @ ${rel.azimuthDeg.toFixed(0)}° from ${state.site}`);
      if (!inEcho) parts.unshift('no echo');
    } else {
      parts.push(`no echo · ${state.site}`);
    }
  } else {
    parts.push('no sweep loaded');
  }

  els.readout.hidden = false;
  els.legend.hidden = true;
  els.readout.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'readout-head';
  head.textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  const body = document.createElement('div');
  body.className = 'readout-body';
  body.textContent = parts.join(' · ');
  const row = document.createElement('div');
  row.className = 'readout-row';

  const setBtn = document.createElement('button');
  setBtn.type = 'button';
  setBtn.className = 'pill';
  setBtn.textContent = 'Set as my location';
  setBtn.addEventListener('click', () => {
    setUserLocation(lat, lon, null, 'map');
    toast('Location set from the map');
    state.probe = null;
    els.readout.hidden = true;
    els.legend.hidden = false;
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'pill';
  closeBtn.textContent = 'Dismiss';
  closeBtn.addEventListener('click', () => {
    state.probe = null;
    els.readout.hidden = true;
    els.legend.hidden = false;
  });

  row.append(setBtn, closeBtn);
  els.readout.append(head, body, row);
}

map.on('click', (e) => {
  state.probe = { lat: e.lngLat.lat, lon: e.lngLat.lng };
  renderReadout(state.probe);
});

/* ---- user location (GPS locator) ---------------------------------------- */

const geoState = { watchId: null, marker: null, busy: false };

function setUserLocation(lat, lon, accuracy, source) {
  state.coords = { lat, lon, accuracy: accuracy || null };
  if (!geoState.marker) {
    const el = document.createElement('div');
    el.className = 'user-marker';
    el.innerHTML = '<span class="pulse"></span><span class="dot"></span>';
    geoState.marker = new maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([lon, lat])
      .addTo(map);
  } else {
    geoState.marker.setLngLat([lon, lat]);
  }

  if (map.isStyleLoaded()) {
    const data = accuracy
      ? {
          type: 'Feature',
          properties: {},
          geometry: { type: 'Polygon', coordinates: [ringCoords(lat, lon, Math.max(0.2, accuracy / 1000))] },
        }
      : { type: 'FeatureCollection', features: [] };
    const src = map.getSource('user-accuracy');
    if (src) {
      src.setData(data);
    } else {
      map.addSource('user-accuracy', { type: 'geojson', data });
      map.addLayer({
        id: 'user-accuracy-fill',
        type: 'fill',
        source: 'user-accuracy',
        paint: { 'fill-color': 'rgba(76,194,255,0.12)' },
      });
      map.addLayer({
        id: 'user-accuracy-line',
        type: 'line',
        source: 'user-accuracy',
        paint: { 'line-color': 'rgba(76,194,255,0.55)', 'line-width': 1 },
      });
    }
  }

  updateAlertsPosition();
  beacon.setPosition(lat, lon, accuracy, source);
  const near = nearestSite(lat, lon, SITES);
  if (els.locInfo) {
    els.locInfo.textContent = near
      ? `Your location: ${lat.toFixed(3)}, ${lon.toFixed(3)} (${source}) — ${near.km.toFixed(0)} km from ${near.site.id}.`
      : `Your location: ${lat.toFixed(3)}, ${lon.toFixed(3)} (${source}).`;
  }
  if (near && near.site.id !== state.site) {
    selectSite(near.site.id, { fly: false, fromGps: true });
  } else {
    const bits = [state.site];
    if (near) bits.push(`you ${Math.round(near.km)} km`);
    setStatus(bits.join(' · '));
  }
}

function locateUser() {
  if (!navigator.geolocation) {
    setStatus('no GPS · tap map');
    toast('No GPS here — tap the map and choose “Set as my location”', 4000);
    return;
  }
  if (geoState.busy) {
    toast('Still looking for a GPS fix…', 2000);
    return;
  }
  geoState.busy = true;
  els.gps.disabled = true;
  els.gps.textContent = 'Locating';
  setStatus('locating…');

  let settled = false;
  let guard = null;
  const finish = (message) => {
    if (settled) return;
    settled = true;
    if (guard) clearTimeout(guard);
    geoState.busy = false;
    els.gps.disabled = false;
    els.gps.textContent = 'Locate';
    if (message) {
      toast(message, 4500);
      setStatus('no GPS · tap map');
    }
  };

  guard = setTimeout(() => {
    finish('No GPS fix — tap the map and choose “Set as my location”');
  }, 10000);

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      finish();
      const { latitude: lat, longitude: lon, accuracy } = pos.coords;
      setUserLocation(lat, lon, accuracy, 'GPS');
      map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 8), duration: 900 });
      startWatch();
    },
    (err) => {
      const denied = err && err.code === 1;
      finish(denied
        ? 'Location permission denied — tap the map to set your location'
        : 'Location unavailable — tap the map to set your location');
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
  );
}

function startWatch() {
  if (geoState.watchId !== null || !navigator.geolocation) return;
  geoState.watchId = navigator.geolocation.watchPosition(
    (pos) => {
      setUserLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, 'GPS');
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 }
  );
}

function stopWatch() {
  if (geoState.watchId === null || !navigator.geolocation) return;
  navigator.geolocation.clearWatch(geoState.watchId);
  geoState.watchId = null;
}

function updateAlertsPosition() {
  const pos = state.coords || (() => {
    const info = siteInfo(state.site);
    return Number.isFinite(info.lat) ? { lat: info.lat, lon: info.lon } : null;
  })();
  if (pos) watcher.setPosition(pos.lat, pos.lon);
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

/* ---- alerts (National Weather Service) ---------------------------------- */

const watcher = new AlertWatcher({
  backendBase: CONFIG.backendBase,
  onAlerts: (features) => renderBanner(features),
  onSpeak: (text) => toast(`Speaking: ${text}`, 4000),
});
watcher.enabled = CONFIG.alerts;

function renderBanner(features) {
  const list = features.map(describeAlert);
  const top = list.reduce((acc, a) => Math.max(acc, alertRank(a.event)), 0);
  els.banner.classList.toggle('tor', top >= 5);
  els.banner.classList.toggle('svr', top === 4);
  if (!list.length) {
    els.banner.hidden = true;
    els.banner.innerHTML = '';
    return;
  }
  els.banner.hidden = false;
  els.banner.innerHTML = '';
  const sorted = list.sort((a, b) => alertRank(b.event) - alertRank(a.event));
  for (const alert of sorted.slice(0, 5)) {
    const row = document.createElement('div');
    row.className = 'alert-row';
    const title = document.createElement('strong');
    title.textContent = alert.event;
    const detail = document.createElement('span');
    const exp = alert.expires ? ` · until ${new Date(alert.expires).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
    detail.textContent = `${alert.areaDesc ? ` — ${alert.areaDesc}` : ''}${exp}`;
    row.append(title, detail);
    els.banner.appendChild(row);
  }
}

/* ---- safety beacon ------------------------------------------------------ */

const beacon = new LocationBeacon({ onStatus: () => renderBeaconStatus() });

function renderBeaconStatus() {
  const status = beacon.status();
  els.beaconChip.hidden = !status.enabled;
  els.beaconChip.title = describeBeaconStatus(status);
  if (els.beaconStatus) els.beaconStatus.textContent = describeBeaconStatus(status);
  if (els.beaconArm) els.beaconArm.checked = status.enabled;
}

function renderBeaconContacts() {
  if (!els.beaconContacts) return;
  els.beaconContacts.innerHTML = '';
  const contacts = beacon.contacts;
  if (!contacts.length) {
    const li = document.createElement('li');
    li.className = 'contact-empty';
    li.textContent = 'No contacts yet — add the email addresses that should get your location.';
    els.beaconContacts.appendChild(li);
    return;
  }
  for (const contact of contacts) {
    const li = document.createElement('li');
    if (contact.label) {
      const name = document.createElement('span');
      name.className = 'contact-name';
      name.textContent = contact.label;
      li.appendChild(name);
    }
    const email = document.createElement('span');
    email.className = 'contact-email';
    email.textContent = contact.email;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'contact-remove';
    remove.textContent = 'Remove';
    remove.addEventListener('click', () => {
      beacon.removeContact(contact.email);
      renderBeaconContacts();
      renderBeaconStatus();
    });
    li.append(email, remove);
    els.beaconContacts.appendChild(li);
  }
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
  els.beaconArm.checked = beacon.enabled;
  renderBeaconContacts();
  renderBeaconStatus();
  refreshCacheInfo();
}

function closeSheet() {
  els.sheet.hidden = true;
  els.controls.hidden = false;
  els.legend.hidden = false;
  els.readout.hidden = !state.probe;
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
els.gps.addEventListener('click', locateUser);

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

els.enableNotif.addEventListener('click', async () => {
  if (typeof Notification === 'undefined') {
    toast('Notifications are not supported in this browser');
    return;
  }
  try {
    const permission = await Notification.requestPermission();
    toast(permission === 'granted'
      ? 'Emergency notifications on'
      : 'Notifications blocked in browser settings');
  } catch {
    toast('Could not request notification permission');
  }
});

els.centerLoc.addEventListener('click', () => {
  const c = map.getCenter();
  setUserLocation(c.lat, c.lng, null, 'map');
  toast('Location set to map center');
});

els.announceTest.addEventListener('click', () => {
  watcher.announce('Test alert. Severe thunderstorm warning for Lansing, Michigan.');
});

els.beaconAdd.addEventListener('click', () => {
  const email = els.beaconContactEmail.value.trim();
  const label = els.beaconContactLabel.value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    toast('Enter a contact email address first');
    return;
  }
  const added = beacon.addContact(label, email);
  els.beaconContactEmail.value = '';
  els.beaconContactLabel.value = '';
  renderBeaconContacts();
  renderBeaconStatus();
  toast(added ? `Added ${label ? `${label} — ` : ''}${email} to the beacon contacts` : 'That contact is already on the beacon list');
});

els.beaconContactEmail.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    els.beaconAdd.click();
  }
});

els.beaconArm.addEventListener('change', async () => {
  await beacon.configure({ enabled: els.beaconArm.checked });
  const status = beacon.status();
  if (status.enabled && !status.contacts.length) {
    toast('Add at least one contact for the beacon first', 4500);
  } else if (status.enabled && !status.hasPosition) {
    toast('Getting a position fix for the beacon…', 3000);
    locateUser();
  } else if (status.enabled && status.lastError) {
    toast(status.lastError, 4500);
  } else if (status.enabled) {
    toast(status.lastSentAt ? 'Beacon armed — last known address sent' : 'Beacon armed', 3500);
  } else {
    toast('Beacon disarmed');
  }
  renderBeaconStatus();
});

els.beaconSend.addEventListener('click', async () => {
  els.beaconSend.disabled = true;
  const result = await beacon.sendNow('manual');
  els.beaconSend.disabled = false;
  const status = beacon.status();
  const who = status.lastTo.length === 1 ? status.lastTo[0] : `${status.lastTo.length} contacts`;
  if (!result) {
    toast(status.lastError || 'Could not send the beacon — tap Locate or the map first', 4500);
  } else if (result.mode === 'server') {
    toast(`Beacon sent to ${who}`, 4000);
  } else if (result.mode === 'mailto') {
    toast(`Beacon written and addressed to ${who} in your mail app — tap Send there`, 5000);
  } else if (result.mode === 'share') {
    toast('Beacon opened in the share sheet — pick Mail and send it', 5000);
  } else {
    toast('Beacon text copied — paste it into any message and send it', 5000);
  }
  renderBeaconStatus();
});

els.clearCache.addEventListener('click', async () => {
  await clearCache();
  toast('Offline cache cleared');
  refreshCacheInfo();
});

map.on('load', () => {
  overlay.schedule();
  updateRangeRings();
  if (state.coords) setUserLocation(state.coords.lat, state.coords.lon, state.coords.accuracy, 'saved');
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

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopWatch();
  else if (state.coords) startWatch();
});

/* ---- boot + timers ------------------------------------------------------ */

function scheduleRefresh() {
  if (scheduleRefresh.timer) clearInterval(scheduleRefresh.timer);
  scheduleRefresh.timer = setInterval(() => refresh(), CONFIG.refreshMs);
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    // Self-updating apparatus (Dec 29, 2026): check for a new
    // version every hour while the Almanac stands open, and
    // reload once, cleanly, when it takes over — the owner
    // never has to fetch an update by hand.
    let swReloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (swReloaded) return;
      swReloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      setInterval(() => { reg.update().catch(() => {}); }, 60 * 60 * 1000);
    }).catch((err) => console.warn('SW failed', err));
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
beacon.start();
renderBeaconStatus();
updateAlertsPosition();
scheduleRefresh();

window.addEventListener('online', () => {
  refresh({ force: true });
  watcher.poll();
});
window.addEventListener('offline', () => {
  toast('Offline — serving cached frames and tiles');
});
