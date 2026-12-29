/* Polar-sweep renderer: maps (azimuth, range) sweeps onto the map canvas.
 *
 * Each 0.5 degree sweep is prepared once (float array + geometry) and then
 * painted per pixel in map space. Switching DBZH / VRADH / RHOHV only swaps
 * the colour LUT and repaints from the already-loaded sweep: zero re-download.
 */
import { buildLut, ECHO_MIN_DBZ, FIELDS, sampleSweep } from './geo.js';

const DRAW_MIN = { DBZH: ECHO_MIN_DBZ, VRADH: -Infinity, RHOHV: 0 };

export class RadarOverlay {
  constructor(map, canvas) {
    this.map = map;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.layers = [];
    this.field = 'DBZH';
    this.lut = buildLut('DBZH');
    this.scheduled = false;
    this.opacity = 0.8;

    map.on('move', () => this.schedule());
    map.on('resize', () => this.schedule());
    map.on('rotate', () => this.schedule());
    map.on('pitch', () => this.schedule());
  }

  setField(field) {
    if (!FIELDS[field]) return;
    this.field = field;
    this.lut = buildLut(field);
    this.schedule();
  }

  /** layers: [{ site, lat, lon, sweep }] where sweep = prepareSweep(fieldData) */
  setLayers(layers) {
    this.layers = layers || [];
    this.schedule();
  }

  schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      try {
        this.draw();
      } catch (err) {
        console.warn('radar draw failed', err);
      }
    });
  }

  draw() {
    const map = this.map;
    const canvas = this.canvas;
    const ctx = this.ctx;
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width));
    const cssH = Math.max(1, Math.round(rect.height));

    // Render at up to 1.5x CSS resolution so the sweep is sharp on a phone.
    // A single-site sweep keeps full resolution; a 6-site mosaic trades a
    // little sharpness for a smooth pan.
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    const target = this.layers.length > 1 ? 900 : 1600;
    const step = Math.max(1, (Math.max(cssW, cssH) * dpr) / target);
    const cssStep = step / dpr;
    const w = Math.max(1, Math.round(cssW / cssStep));
    const h = Math.max(1, Math.round(cssH / cssStep));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    if (!this.layers.length || !this.lut) {
      ctx.clearRect(0, 0, w, h);
      return;
    }

    // Mercator is separable: one unproject per column / per row is enough.
    const lngs = new Float64Array(w);
    const lats = new Float64Array(h);
    for (let x = 0; x < w; x++) lngs[x] = map.unproject([x * cssStep, 0]).lng;
    for (let y = 0; y < h; y++) lats[y] = map.unproject([0, y * cssStep]).lat;

    const img = ctx.createImageData(w, h);
    const data = img.data;
    for (const layer of this.layers) {
      this.paintLayer(layer, data, w, h, cssStep, lngs, lats);
    }
    // Global opacity for the whole overlay, keeping per-pixel values intact.
    if (this.opacity < 1) {
      for (let i = 3; i < data.length; i += 4) data[i] = data[i] * this.opacity;
    }
    ctx.putImageData(img, 0, 0);
  }

  paintLayer(layer, data, w, h, step, lngs, lats) {
    const sweep = layer.sweep;
    if (!sweep || !sweep.nAz || !sweep.maxRange) return;
    const map = this.map;
    const maxKm = sweep.maxRange / 1000;
    const lat0 = layer.lat;
    const lon0 = layer.lon;
    if (!Number.isFinite(lat0) || !Number.isFinite(lon0)) return;

    // Screen bounding box of the radar's range circle.
    const cosLat = Math.max(0.05, Math.cos((lat0 * Math.PI) / 180));
    const dLat = maxKm / 110.57;
    const dLon = maxKm / (111.32 * cosLat);
    const corners = [
      map.project([lon0 - dLon, lat0 + dLat]),
      map.project([lon0 + dLon, lat0 - dLat]),
    ];
    let x0 = Math.floor(Math.min(corners[0].x, corners[1].x) / step);
    let x1 = Math.ceil(Math.max(corners[0].x, corners[1].x) / step);
    let y0 = Math.floor(Math.min(corners[0].y, corners[1].y) / step);
    let y1 = Math.ceil(Math.max(corners[0].y, corners[1].y) / step);
    x0 = Math.max(0, x0); y0 = Math.max(0, y0);
    x1 = Math.min(w - 1, x1); y1 = Math.min(h - 1, y1);
    if (x1 < x0 || y1 < y0) return;

    const field = FIELDS[this.field];
    const min = field.min;
    const span = field.max - field.min;
    const lut = this.lut;
    const drawMin = DRAW_MIN[this.field] ?? -Infinity;
    const kmPerDegLat = 110.57;
    const kmPerDegLon = 111.32 * cosLat;

    for (let y = y0; y <= y1; y++) {
      const lat = lats[y];
      const dyKm = (lat - lat0) * kmPerDegLat;
      for (let x = x0; x <= x1; x++) {
        const dxKm = (lngs[x] - lon0) * kmPerDegLon;
        const rKm = Math.sqrt(dxKm * dxKm + dyKm * dyKm);
        if (rKm > maxKm) continue;
        let az = Math.atan2(dxKm, dyKm) * (180 / Math.PI);
        if (az < 0) az += 360;
        const v = sampleSweep(sweep, az, rKm * 1000);
        if (!Number.isFinite(v) || v < drawMin || v <= -900) continue;

        let idx = ((v - min) / span) * 255;
        if (idx < 0) idx = 0;
        if (idx > 255) idx = 255;
        idx = idx | 0;
        const l = idx * 4;
        const sa = lut[l + 3] / 255;
        if (sa <= 0) continue;

        const p = (y * w + x) * 4;
        const da = data[p + 3] / 255;
        if (da === 0) {
          data[p] = lut[l];
          data[p + 1] = lut[l + 1];
          data[p + 2] = lut[l + 2];
          data[p + 3] = lut[l + 3];
        } else {
          const outA = sa + da * (1 - sa);
          data[p] = (lut[l] * sa + data[p] * da * (1 - sa)) / outA;
          data[p + 1] = (lut[l + 1] * sa + data[p + 1] * da * (1 - sa)) / outA;
          data[p + 2] = (lut[l + 2] * sa + data[p + 2] * da * (1 - sa)) / outA;
          data[p + 3] = outA * 255;
        }
      }
    }
  }
}
