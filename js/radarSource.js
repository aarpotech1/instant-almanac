/* Frame sources: backend worker (real NEXRAD chunks), offline IndexedDB
 * cache, and a synthetic supercell used when no backend is configured. */
import { CONFIG, SITE_BY_ID, siteInfo } from './config.js';
import { prepareSweep } from './geo.js';
import { latestCached, pruneFrames, putFrame, recentFrames } from './cache.js';

const DEMO_AZ = 360;
const DEMO_RANGE = 460; // 0.5 km gates out to 230 km

/** Build a plausible supercell field for a site (demo mode / offline seed). */
function demoField(site, field, phase) {
  const lat = siteInfo(site).lat || 42.89;
  const lon = siteInfo(site).lon || -85.54;
  const azimuth_deg = [];
  const range_m = [];
  for (let a = 0; a < DEMO_AZ; a++) azimuth_deg.push(a);
  for (let r = 0; r < DEMO_RANGE; r++) range_m.push(r * 500);

  const values = [];
  // Storm cell offset drifts with phase so the loop animates.
  const cellAz = 135 + Math.sin(phase / 4) * 8;
  const cellRange = 90 - ((phase * 7) % 60);
  const cellAzRad = (cellAz * Math.PI) / 180;

  for (let a = 0; a < DEMO_AZ; a++) {
    const row = new Array(DEMO_RANGE);
    const aRad = (a * Math.PI) / 180;
    for (let r = 0; r < DEMO_RANGE; r++) {
      const rangeKm = r * 0.5;
      const dAz = (aRad - cellAzRad) * rangeKm * 0.12;
      const dR = (rangeKm - cellRange) * 0.35;
      const core = Math.exp(-(dAz * dAz + dR * dR) / 14);
      const anvil = Math.exp(-(((rangeKm - cellRange - 25) ** 2) / 900 + (dAz * dAz) / 60));
      let dbz = -5 + core * 68 + anvil * 26 + Math.sin(a / 7 + r / 9 + phase) * 1.5;
      if (rangeKm > 225) dbz -= 12;
      // Echo mask: Doppler products only exist where there is return, as in
      // real Level II data (no signal -> no velocity / correlation gate).
      const hasEcho = dbz >= 4;

      let v;
      if (field === 'DBZH') {
        v = dbz;
      } else if (!hasEcho) {
        v = NaN;
      } else if (field === 'VRADH') {
        // A Rankine-like vortex couplet plus broad inbound/outbound flow, so
        // the shear detector sees a real gate-to-gate velocity couplet.
        const dAzDeg = a - cellAz;
        const vortex = 52 * Math.tanh(dAzDeg / 4) * Math.exp(-((rangeKm - cellRange - 8) ** 2) / 45);
        v = vortex + 14 * Math.sin(aRad - cellAzRad) * core + anvil * 6
          + 1.5 * Math.sin(a / 5 + r / 11 + phase);
      } else {
        // RHOHV: near 1.0 in rain, a debris notch down near 0.80 in the core.
        v = 0.985 - core * 0.32 * Math.exp(-((dAz * dAz) / 30 + ((rangeKm - cellRange - 8) ** 2) / 5));
        if (rangeKm > 200) v -= 0.05;
      }
      row[r] = Number.isFinite(v) ? Math.round(v * 10) / 10 : NaN;
    }
    values.push(row);
  }
  return { sweep: 'synthetic', azimuth_deg, range_m, values };
}

export function demoFrame(site, field, phase = 0) {
  const info = siteInfo(site);
  // All three products are generated so the analysis markers and the tap
  // readout work in demo mode too; the overlay only paints `field`.
  return {
    site,
    volume: `demo-${phase}`,
    station_lat: info.lat || 42.8939,
    station_lon: info.lon || -85.5449,
    generated_utc: new Date().toISOString(),
    fields: {
      DBZH: demoField(site, 'DBZH', phase),
      VRADH: demoField(site, 'VRADH', phase),
      RHOHV: demoField(site, 'RHOHV', phase),
    },
    demo: true,
  };
}

async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch the latest sweeps for `sites` -> { frames: {SITE: frame}, source }. */
export async function fetchFrames(sites, field) {
  if (!CONFIG.backendBase) {
    const phase = Math.floor(Date.now() / 30000) % 12;
    const frames = {};
    for (const site of sites) frames[site] = demoFrame(site, field, phase);
    return { frames, source: 'demo' };
  }
  try {
    const url = `${CONFIG.backendBase}/mosaic?sites=${encodeURIComponent(sites.join(','))}`;
    const payload = await fetchJson(url);
    const frames = payload.frames || {};
    for (const frame of Object.values(frames)) {
      putFrame(frame, field).catch(() => {});
    }
    pruneFrames(CONFIG.cacheMinutes, CONFIG.maxFrames).catch(() => {});
    return { frames, source: 'live' };
  } catch (err) {
    // Offline or backend down: fall back to the rolling IndexedDB cache, and
    // to the demo storm when the cache is empty (a 404 from a host that only
    // runs the beacon API is not an error worth shouting about).
    const fallback = {};
    for (const site of sites) {
      const cached = await latestCached([site], field).catch(() => null);
      if (cached) fallback[site] = cached;
    }
    if (Object.keys(fallback).length) return { frames: fallback, source: 'cache' };
    const phase = Math.floor(Date.now() / 30000) % 12;
    const demo = {};
    for (const site of sites) demo[site] = demoFrame(site, field, phase);
    return { frames: demo, source: 'demo' };
  }
}

/** History for the loop replay (up to 60 minutes from cache). */
export async function fetchHistory(sites, field) {
  return recentFrames(sites, field, CONFIG.cacheMinutes).catch(() => []);
}

export function toLayer(frame, field) {
  const fd = frame.fields && frame.fields[field];
  if (!fd) return null;
  return {
    site: frame.site,
    lat: frame.station_lat ?? (SITE_BY_ID[frame.site]?.lat ?? NaN),
    lon: frame.station_lon ?? (SITE_BY_ID[frame.site]?.lon ?? NaN),
    frame,
    sweep: prepareSweep(fd),
  };
}
