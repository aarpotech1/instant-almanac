/* Radar analysis: polar coordinate helpers, point sampling and automatic
 * feature detection on the 0.5 degree sweep.
 *
 * Algorithms follow the usual WSR-88D interpretation rules:
 *  - hail core: reflectivity local maximum >= 60 dBZ
 *  - mesocyclone: azimuthal shear |dV/ds| >= 8e-3 s^-1 across a velocity
 *    couplet (adjacent azimuths of opposite sign)
 *  - debris signature (TDS): a mesocyclone collocated with reflectivity
 *    >= 40 dBZ and correlation coefficient <= 0.85 (lofted, tumbling
 *    non-meteorological scatterers)
 */
import { sampleSweep } from './geo.js';

const KM_PER_DEG_LAT = 110.57;
const KM_PER_DEG_LON_EQ = 111.32;

function lonScale(lat) {
  return KM_PER_DEG_LON_EQ * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
}

/** Lat/lon at `rangeKm` along `azimuthDeg` (0 = north, clockwise). */
export function offsetFromRadar(lat0, lon0, azimuthDeg, rangeKm) {
  const az = (azimuthDeg * Math.PI) / 180;
  const dy = rangeKm * Math.cos(az);
  const dx = rangeKm * Math.sin(az);
  return {
    lat: lat0 + dy / KM_PER_DEG_LAT,
    lon: lon0 + dx / lonScale(lat0),
  };
}

/** Range/azimuth of a point relative to the radar. */
export function polar(lat0, lon0, lat, lon) {
  const dy = (lat - lat0) * KM_PER_DEG_LAT;
  const dx = (lon - lon0) * lonScale(lat0);
  const rangeKm = Math.hypot(dx, dy);
  let azimuthDeg = (Math.atan2(dx, dy) * 180) / Math.PI;
  if (azimuthDeg < 0) azimuthDeg += 360;
  return { rangeKm, azimuthDeg };
}

/** Sample one field of one sweep at a geographic point. */
export function valueAt(sweep, radarLat, radarLon, lat, lon) {
  const { rangeKm, azimuthDeg } = polar(radarLat, radarLon, lat, lon);
  const value = sampleSweep(sweep, azimuthDeg, rangeKm * 1000);
  if (!Number.isFinite(value) || value <= -900) return null;
  return { value, rangeKm, azimuthDeg };
}

function wrapAz(i, n) {
  return ((i % n) + n) % n;
}

function sweepGateLatLon(radarLat, radarLon, az0, azStep, r0, rStep, i, j) {
  const azDeg = az0 + i * azStep;
  const rangeKm = (r0 + j * rStep) / 1000;
  const { lat, lon } = offsetFromRadar(radarLat, radarLon, azDeg, rangeKm);
  return { lat, lon, azDeg, rangeKm };
}

function cluster(candidates, minSepKm, maxCount) {
  candidates.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const cand of candidates) {
    if (kept.length >= maxCount) break;
    const tooClose = kept.some(
      (k) =>
        Math.abs(k.lat - cand.lat) * KM_PER_DEG_LAT < minSepKm &&
        Math.abs(k.lon - cand.lon) * lonScale(k.lat) < minSepKm
    );
    if (!tooClose) kept.push(cand);
  }
  return kept;
}

function findHailCores(dbz, radarLat, radarLon) {
  const out = [];
  const { nAz, nRange, flat } = dbz;
  for (let i = 0; i < nAz; i++) {
    const iPrev = wrapAz(i - 1, nAz);
    const iNext = wrapAz(i + 1, nAz);
    for (let j = 0; j < nRange; j++) {
      const v = flat[i * nRange + j];
      if (!(v >= 60)) continue;
      // 3x3 local maximum in the polar grid.
      let isMax = true;
      for (const ii of [iPrev, i, iNext]) {
        for (let jj = Math.max(0, j - 1); jj <= Math.min(nRange - 1, j + 1); jj++) {
          if (ii === i && jj === j) continue;
          if (flat[ii * nRange + jj] > v) { isMax = false; break; }
        }
        if (!isMax) break;
      }
      if (!isMax) continue;
      const gate = sweepGateLatLon(radarLat, radarLon, dbz.az0, dbz.azStep, dbz.r0, dbz.rStep, i, j);
      out.push({ ...gate, score: v, value: v });
    }
  }
  return cluster(out, 18, 3).map((c) => ({
    type: 'hail',
    lat: c.lat,
    lon: c.lon,
    rangeKm: c.rangeKm,
    azimuthDeg: c.azDeg,
    value: c.value,
    label: `Hail core ${c.value.toFixed(0)} dBZ`,
  }));
}

function findMesocyclones(vrad, radarLat, radarLon) {
  const out = [];
  const { nAz, nRange, flat } = vrad;
  const dAzRad = (vrad.azStep * Math.PI) / 180;
  if (!(dAzRad > 0)) return out;

  for (let i = 0; i < nAz; i++) {
    const iPrev = wrapAz(i - 1, nAz);
    const iNext = wrapAz(i + 1, nAz);
    for (let j = 0; j < nRange; j++) {
      const rangeM = vrad.r0 + j * vrad.rStep;
      if (rangeM < 5000) continue; // skip the cone of silence / ground clutter
      const left = flat[iPrev * nRange + j];
      const centre = flat[i * nRange + j];
      const right = flat[iNext * nRange + j];
      if (!Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(centre)) continue;
      if (left <= -900 || right <= -900 || centre <= -900) continue;

      const delta = right - left;
      // A mesocyclone shows as a gate-to-gate velocity couplet: opposite
      // signs (one inbound, one outbound) within a couple of azimuths.
      if (!(left * right < 0)) continue;
      if (Math.abs(delta) < 8) continue;

      const shear = Math.abs(delta) / (2 * dAzRad * rangeM); // s^-1
      if (shear < 0.008) continue;

      const gate = sweepGateLatLon(radarLat, radarLon, vrad.az0, vrad.azStep, vrad.r0, vrad.rStep, i, j);
      out.push({ ...gate, score: shear, shear, delta });
    }
  }

  return cluster(out, 15, 3).map((c) => ({
    type: 'meso',
    lat: c.lat,
    lon: c.lon,
    rangeKm: c.rangeKm,
    azimuthDeg: c.azDeg,
    value: c.shear,
    label: `Rotation ${(c.shear * 1000).toFixed(1)}e-3 s^-1`,
  }));
}

function findDebrisSignatures(mesos, dbz, rhohv, radarLat, radarLon) {
  if (!dbz || !rhohv) return [];
  const out = [];
  for (const meso of mesos) {
    let hits = 0;
    let minCc = Infinity;
    let maxDbz = -Infinity;
    let sumLat = 0;
    let sumLon = 0;
    for (let i = 0; i < rhohv.nAz; i++) {
      for (let j = 0; j < rhohv.nRange; j++) {
        const gate = sweepGateLatLon(radarLat, radarLon, rhohv.az0, rhohv.azStep, rhohv.r0, rhohv.rStep, i, j);
        const dLat = (gate.lat - meso.lat) * KM_PER_DEG_LAT;
        const dLon = (gate.lon - meso.lon) * lonScale(meso.lat);
        if (Math.hypot(dLat, dLon) > 12) continue;
        const cc = rhohv.flat[i * rhohv.nRange + j];
        if (!Number.isFinite(cc) || cc <= 0.05 || cc > 0.85) continue;
        const z = sampleSweep(dbz, gate.azDeg, (gate.rangeKm) * 1000);
        if (!Number.isFinite(z) || z < 40) continue;
        hits++;
        if (cc < minCc) minCc = cc;
        if (z > maxDbz) maxDbz = z;
        sumLat += gate.lat;
        sumLon += gate.lon;
      }
    }
    if (hits >= 6) {
      out.push({
        type: 'tds',
        lat: sumLat / hits,
        lon: sumLon / hits,
        rangeKm: meso.rangeKm,
        azimuthDeg: meso.azimuthDeg,
        value: minCc,
        label: `Debris signature · CC ${minCc.toFixed(2)}`,
      });
    }
  }
  return out;
}

/**
 * Detect interpretable storm features on one volume's 0.5 degree sweeps.
 * Any field may be null (the sweep was not in the payload). Returns markers.
 */
export function analyzeSweep({ lat, lon, dbz, vrad, rhohv }) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return [];
  const features = [];

  let mesos = [];
  if (vrad) {
    mesos = findMesocyclones(vrad, lat, lon);
    features.push(...mesos);
  }
  if (dbz) {
    features.push(...findHailCores(dbz, lat, lon));
  }
  if (dbz && rhohv && mesos.length) {
    features.push(...findDebrisSignatures(mesos, dbz, rhohv, lat, lon));
  }
  return features;
}
