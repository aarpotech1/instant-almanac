/* Geometry helpers, colour ramps and polar sampling. */

const R_EARTH_KM = 6371.0088;
const DEG = Math.PI / 180;

export function haversineKm(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH_KM * Math.asin(Math.sqrt(a));
}

export function nearestSite(lat, lon, sites) {
  let best = null;
  let bestD = Infinity;
  for (const s of sites) {
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
    const d = haversineKm(lat, lon, s.lat, s.lon);
    if (d < bestD) { bestD = d; best = s; }
  }
  return best ? { site: best, km: bestD } : null;
}

/* ---- colour ramps ------------------------------------------------------- */

/** Stops are [value, r, g, b, alpha] in field units; the LUT indexes the
 * field's own [min, max] range so palettes line up with real gate values. */
function buildRamp(stops, min, max) {
  const lut = new Uint8ClampedArray(256 * 4);
  const span = (max - min) || 1;
  for (let i = 0; i < 256; i++) {
    const v = min + (i / 255) * span;
    let a = stops[0];
    let b = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (v >= stops[k][0] && v <= stops[k + 1][0]) { a = stops[k]; b = stops[k + 1]; break; }
    }
    const stopSpan = b[0] - a[0] || 1;
    const f = Math.min(1, Math.max(0, (v - a[0]) / stopSpan));
    lut[i * 4] = a[1] + (b[1] - a[1]) * f;
    lut[i * 4 + 1] = a[2] + (b[2] - a[2]) * f;
    lut[i * 4 + 2] = a[3] + (b[3] - a[3]) * f;
    lut[i * 4 + 3] = a[4] + (b[4] - a[4]) * f;
  }
  return lut;
}

/* NWS-style palettes: reflectivity in 5 dBZ bands, velocity cool-inbound /
 * warm-outbound, correlation near 1.0 for uniform hydrometeors and dropping
 * toward the debris/noise end below ~0.85. */
const REFLECTIVITY_STOPS = [
  [-30, 90, 90, 110, 0], [-20, 110, 120, 160, 90], [-10, 100, 170, 240, 140],
  [0, 60, 190, 230, 170], [10, 40, 210, 120, 190], [20, 240, 230, 60, 205],
  [30, 250, 170, 30, 220], [40, 240, 70, 40, 235], [50, 210, 30, 110, 240],
  [60, 240, 120, 220, 245], [70, 255, 235, 255, 250],
];

const VELOCITY_STOPS = [
  [-60, 60, 130, 255, 0], [-35, 40, 190, 235, 110], [-15, 80, 235, 210, 170],
  [-2, 150, 220, 220, 200], [0, 180, 180, 180, 120], [2, 220, 210, 150, 180],
  [15, 245, 160, 70, 190], [35, 235, 70, 60, 210], [60, 255, 150, 220, 225],
];

const CORRELATION_STOPS = [
  [0.3, 150, 20, 30, 0], [0.6, 250, 70, 40, 120], [0.75, 250, 170, 30, 200],
  [0.85, 250, 235, 60, 220], [0.93, 90, 210, 170, 225], [0.97, 50, 130, 230, 235],
  [1.02, 200, 220, 255, 240],
];

/** Below this reflectivity there is effectively no return (same cut the
 * renderer and the tap readout use, so the map and the numbers agree). */
export const ECHO_MIN_DBZ = 4;

export const FIELDS = {
  DBZH: { name: 'Reflectivity (dBZ)', min: -20, max: 70, unit: 'dBZ', stops: REFLECTIVITY_STOPS },
  VRADH: { name: 'Radial velocity (m/s)', min: -60, max: 60, unit: 'm/s', stops: VELOCITY_STOPS },
  RHOHV: { name: 'Correlation coefficient', min: 0.3, max: 1.0, unit: '', stops: CORRELATION_STOPS },
};

export function buildLut(field) {
  const f = FIELDS[field] || FIELDS.DBZH;
  return buildRamp(f.stops, f.min, f.max);
}

/** CSS equivalent of the same palette, for the legend bar. */
export function rampCss(field) {
  const f = FIELDS[field] || FIELDS.DBZH;
  const span = f.max - f.min || 1;
  const parts = f.stops.map(([v, r, g, b]) => {
    const pct = Math.min(100, Math.max(0, ((v - f.min) / span) * 100)).toFixed(1);
    return `rgb(${r},${g},${b}) ${pct}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

/* ---- polar sweep sampling ---------------------------------------------- */

export function prepareSweep(fieldData) {
  const az = Float32Array.from(fieldData.azimuth_deg || []);
  const range = Float32Array.from(fieldData.range_m || []);
  const nAz = az.length;
  const nRange = range.length;
  const flat = new Float32Array(nAz * nRange);
  const values = fieldData.values || [];
  for (let i = 0; i < nAz; i++) {
    const row = values[i] || [];
    const base = i * nRange;
    for (let j = 0; j < nRange; j++) {
      const v = row[j];
      flat[base + j] = v === undefined || v === null ? NaN : v;
    }
  }
  return {
    nAz, nRange, flat,
    az0: nAz ? az[0] : 0,
    azStep: nAz > 1 ? (az[nAz - 1] - az[0]) / (nAz - 1) : 1,
    r0: nRange ? range[0] : 0,
    rStep: nRange > 1 ? (range[nRange - 1] - range[0]) / (nRange - 1) : 250,
    maxRange: nRange ? range[nRange - 1] : 0,
  };
}

/** Sample the sweep at range (metres) and azimuth (degrees, 0 = north, clockwise). */
export function sampleSweep(sweep, azimuthDeg, rangeM) {
  if (rangeM < sweep.r0 || rangeM > sweep.maxRange) return NaN;
  let ai = Math.round((azimuthDeg - sweep.az0) / sweep.azStep);
  if (ai < 0) ai += sweep.nAz;
  if (ai < 0 || ai >= sweep.nAz) ai = ((ai % sweep.nAz) + sweep.nAz) % sweep.nAz;
  const ri = Math.round((rangeM - sweep.r0) / sweep.rStep);
  if (ri < 0 || ri >= sweep.nRange) return NaN;
  return sweep.flat[ai * sweep.nRange + ri];
}
