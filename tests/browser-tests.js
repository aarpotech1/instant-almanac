/* Browser-runnable diagnostics for the radar PWA.
 * Open /tests/browser-tests.html from the preview (or Run). Every check is
 * listed in the page and the summary is mirrored to window.__diagnostics. */
import { ECHO_MIN_DBZ, haversineKm, nearestSite, FIELDS, buildLut, prepareSweep, sampleSweep, rampCss } from '../js/geo.js?v=5';
import { SITES } from '../js/config.js?v=5';
import { demoFrame, toLayer } from '../js/radarSource.js?v=5';
import { putFrame, recentFrames, latestCached, pruneFrames, cacheStats, clearCache } from '../js/cache.js?v=5';
import { AlertWatcher, alertRank, isSpokenEvent } from '../js/alerts.js?v=5';
import { BEACON_MIN_INTERVAL_S, LocationBeacon, beaconEndpoints, describeBeaconStatus } from '../js/beacon.js?v=5';
import { analyzeSweep, offsetFromRadar, polar, valueAt } from '../js/analysis.js?v=5';

const results = [];
const logEl = document.getElementById('log');
const summaryEl = document.getElementById('summary');

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const line = document.createElement('pre');
  line.className = ok ? 'pass' : 'fail';
  line.textContent = `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`;
  logEl.appendChild(line);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : '');
  } catch (err) {
    record(name, false, err && err.message ? err.message : String(err));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

/* ---- geometry ----------------------------------------------------------- */

await check('haversine: Lansing → KGRR is ~82 km', () => {
  const d = haversineKm(42.7325, -84.5555, 42.8939, -85.5449);
  assert(d > 75 && d < 90, `got ${d.toFixed(1)} km`);
  return `${d.toFixed(1)} km`;
});

await check('nearestSite locks Lansing onto KGRR', () => {
  const near = nearestSite(42.7325, -84.5555, SITES);
  assert(near && near.site.id === 'KGRR', `got ${near && near.site.id}`);
  return `${near.site.id}, ${near.km.toFixed(1)} km`;
});

await check('nearestSite from Detroit picks KDTX', () => {
  const near = nearestSite(42.3314, -83.0458, SITES);
  assert(near && near.site.id === 'KDTX', `got ${near && near.site.id}`);
  return `${near.site.id}, ${near.km.toFixed(1)} km`;
});

await check('offsetFromRadar / polar round-trip', () => {
  const p = offsetFromRadar(42.8939, -85.5449, 137, 64);
  const rel = polar(42.8939, -85.5449, p.lat, p.lon);
  assert(Math.abs(rel.rangeKm - 64) < 0.2, `range drift ${rel.rangeKm}`);
  assert(Math.abs(rel.azimuthDeg - 137) < 0.3, `azimuth drift ${rel.azimuthDeg}`);
  return `64 km @ 137° → ${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}`;
});

/* ---- colour ramps ------------------------------------------------------- */

for (const field of Object.keys(FIELDS)) {
  await check(`LUT builds for ${field}`, () => {
    const lut = buildLut(field);
    assert(lut instanceof Uint8ClampedArray && lut.length === 1024, 'bad LUT size');
    let visible = 0;
    for (let i = 3; i < lut.length; i += 4) if (lut[i] > 0) visible++;
    assert(visible > 40, `only ${visible} visible entries`);
    return `${FIELDS[field].name}: ${visible}/256 visible entries`;
  });
  await check(`gradient CSS builds for ${field}`, () => {
    const css = rampCss(field);
    assert(css.startsWith('linear-gradient('), 'bad css gradient');
    return `${css.length} chars`;
  });
}

await check('reflectivity palette maps 30 dBZ to warm colour, not the low end', () => {
  const lut = buildLut('DBZH');
  const idx = Math.round(((30 - FIELDS.DBZH.min) / (FIELDS.DBZH.max - FIELDS.DBZH.min)) * 255);
  const r = lut[idx * 4];
  const g = lut[idx * 4 + 1];
  const b = lut[idx * 4 + 2];
  assert(r > 200 && g > 120 && g < 220 && b < 90, `30 dBZ colour = rgb(${r},${g},${b})`);
  const lowIdx = Math.round(((0 - FIELDS.DBZH.min) / (FIELDS.DBZH.max - FIELDS.DBZH.min)) * 255);
  const low = [lut[lowIdx * 4], lut[lowIdx * 4 + 1], lut[lowIdx * 4 + 2]];
  assert(low[2] > low[0], `0 dBZ should be cool, got rgb(${low})`);
  return `30 dBZ rgb(${r},${g},${b}) · 0 dBZ rgb(${low.join(',')})`;
});

await check('correlation palette puts 0.98 near blue-white and 0.70 warm', () => {
  const lut = buildLut('RHOHV');
  const at = (v) => {
    const i = Math.round(((v - FIELDS.RHOHV.min) / (FIELDS.RHOHV.max - FIELDS.RHOHV.min)) * 255);
    return [lut[i * 4], lut[i * 4 + 1], lut[i * 4 + 2], lut[i * 4 + 3]];
  };
  const clean = at(0.98);
  const debris = at(0.7);
  assert(clean[2] > clean[0], `0.98 should be cool, got rgb(${clean})`);
  assert(debris[0] > debris[2], `0.70 should be warm, got rgb(${debris})`);
  return `0.98 rgb(${clean.slice(0, 3)}) · 0.70 rgb(${debris.slice(0, 3)})`;
});

/* ---- polar sampling round-trip ------------------------------------------ */

await check('prepareSweep + sampleSweep round-trip exact', () => {
  const az = [];
  const range = [];
  for (let a = 0; a < 360; a++) az.push(a);
  for (let r = 0; r < 100; r++) range.push(r * 250);
  const values = [];
  for (let a = 0; a < 360; a++) {
    const row = [];
    for (let r = 0; r < 100; r++) row.push(a * 1000 + r);
    values.push(row);
  }
  const sweep = prepareSweep({ azimuth_deg: az, range_m: range, values });
  assert(sweep.nAz === 360 && sweep.nRange === 100, 'shape wrong');
  const v = sampleSweep(sweep, 45, 5000);
  assert(v === 45000 + 20, `sample(45°, 5000 m) = ${v}`);
  const v0 = sampleSweep(sweep, 0, 0);
  assert(v0 === 0, `sample(0°, 0 m) = ${v0}`);
  const far = sampleSweep(sweep, 10, 999999);
  assert(Number.isNaN(far), `out-of-range sample should be NaN, got ${far}`);
  return 'raw field values survive encoding intact';
});

await check('sampleSweep wraps negative/overflow azimuths', () => {
  const az = [];
  for (let a = 0; a < 360; a++) az.push(a);
  const values = az.map((a) => [a]);
  const sweep = prepareSweep({ azimuth_deg: az, range_m: [0], values });
  assert(sampleSweep(sweep, 359.6, 0) === 0 || sampleSweep(sweep, 359.6, 0) === 359, 'wrap failed high');
  assert(sampleSweep(sweep, -0.4, 0) === 0 || sampleSweep(sweep, -0.4, 0) === 359, 'wrap failed low');
  return 'azimuth clamp ok';
});

/* ---- synthetic frame ---------------------------------------------------- */

await check('demoFrame generates a usable supercell for KGRR', () => {
  const frame = demoFrame('KGRR', 'DBZH', 0);
  assert(frame.station_lat === 42.8939 && frame.station_lon === -85.5449, 'station coords wrong');
  const sweep = frame.fields.DBZH;
  assert(sweep.azimuth_deg.length === 360, 'azimuth count');
  assert(sweep.range_m.length === 460, 'range count');
  assert(sweep.values.length === 360 && sweep.values[0].length === 460, 'values shape');
  let max = -Infinity;
  let finite = 0;
  for (const row of sweep.values) {
    for (const v of row) {
      if (Number.isFinite(v)) finite++;
      if (v > max) max = v;
    }
  }
  assert(finite === 360 * 460, `non-finite samples: ${360 * 460 - finite}`);
  assert(max > 50, `core only reaches ${max} dBZ`);
  return `max ${max} dBZ, all samples finite`;
});

await check('demoFrame carries all three products with physical ranges', () => {
  const frame = demoFrame('KGRR', 'DBZH', 3);
  assert(frame.fields.VRADH && frame.fields.RHOHV, 'velocity or correlation missing');
  let vmax = 0;
  for (const row of frame.fields.VRADH.values) {
    for (const v of row) if (Math.abs(v) > vmax) vmax = Math.abs(v);
  }
  let rmax = -Infinity;
  let rmin = Infinity;
  for (const row of frame.fields.RHOHV.values) {
    for (const v of row) {
      if (v > rmax) rmax = v;
      if (v < rmin) rmin = v;
    }
  }
  assert(vmax > 30, `velocity couplet too weak (${vmax})`);
  assert(vmax <= 60.5, `velocity outside physical range (${vmax})`);
  assert(rmax <= 1.01 && rmin < 0.85, `RHOHV out of range (${rmin}..${rmax})`);
  return `|v| up to ${vmax.toFixed(1)} m/s, RHOHV ${rmin.toFixed(2)}..${rmax.toFixed(2)}`;
});

await check('toLayer produces map-ready layer with station coordinates', () => {
  const frame = demoFrame('KDTX', 'DBZH', 1);
  const layer = toLayer(frame, 'DBZH');
  assert(layer && layer.site === 'KDTX', 'layer missing');
  assert(Number.isFinite(layer.lat) && Number.isFinite(layer.lon), 'station lat/lon not finite');
  assert(layer.sweep.maxRange === 229500, `maxRange ${layer.sweep.maxRange}`);
  return `KDTX @ ${layer.lat.toFixed(2)}, ${layer.lon.toFixed(2)}`;
});

/* ---- analysis ----------------------------------------------------------- */

await check('valueAt reads the storm core at its demo position', () => {
  const frame = demoFrame('KGRR', 'DBZH', 3);
  const sweep = prepareSweep(frame.fields.DBZH);
  const cellAz = 135 + Math.sin(3 / 4) * 8;
  const cellRange = 90 - ((3 * 7) % 60);
  const p = offsetFromRadar(frame.station_lat, frame.station_lon, cellAz, cellRange);
  const hit = valueAt(sweep, frame.station_lat, frame.station_lon, p.lat, p.lon);
  assert(hit && hit.value > 50, `core sample ${hit && hit.value}`);
  const outside = offsetFromRadar(frame.station_lat, frame.station_lon, 0, 220);
  const quiet = valueAt(sweep, frame.station_lat, frame.station_lon, outside.lat, outside.lon);
  assert(quiet === null || quiet.value < hit.value, 'outside sample hotter than core');
  return `core ${hit.value.toFixed(0)} dBZ at ${hit.rangeKm.toFixed(0)} km @ ${hit.azimuthDeg.toFixed(0)}°`;
});

await check('doppler products are empty outside echo, like real gates', () => {
  const frame = demoFrame('KGRR', 'DBZH', 3);
  const vrad = prepareSweep(frame.fields.VRADH);
  const quiet = offsetFromRadar(frame.station_lat, frame.station_lon, 315, 200);
  const rel = polar(frame.station_lat, frame.station_lon, quiet.lat, quiet.lon);
  const v = sampleSweep(vrad, rel.azimuthDeg, rel.rangeKm * 1000);
  assert(Number.isNaN(v), `expected no velocity outside echo, got ${v}`);
  const dbz = prepareSweep(frame.fields.DBZH);
  const d = valueAt(dbz, frame.station_lat, frame.station_lon, quiet.lat, quiet.lon);
  assert(d && d.value < ECHO_MIN_DBZ, `quiet reflectivity ${d && d.value} should be below the echo cut`);
  return `clear-air sample ${d.value.toFixed(1)} dBZ, velocity NaN`;
});

await check('analyzeSweep finds hail core, mesocyclone and debris signature', () => {
  const frame = demoFrame('KGRR', 'DBZH', 3);
  const features = analyzeSweep({
    lat: frame.station_lat,
    lon: frame.station_lon,
    dbz: prepareSweep(frame.fields.DBZH),
    vrad: prepareSweep(frame.fields.VRADH),
    rhohv: prepareSweep(frame.fields.RHOHV),
  });
  const types = features.map((f) => f.type);
  assert(types.includes('hail'), `no hail core in ${types.join(',')}`);
  assert(types.includes('meso'), `no mesocyclone in ${types.join(',')}`);
  assert(types.includes('tds'), `no debris signature in ${types.join(',')}`);
  for (const f of features) {
    assert(Number.isFinite(f.lat) && Number.isFinite(f.lon), 'feature without coordinates');
    assert(f.rangeKm > 0 && f.rangeKm < 231, `feature range ${f.rangeKm}`);
    assert(typeof f.label === 'string' && f.label.length > 3, 'feature label missing');
  }
  return `${features.length} markers: ${features.map((f) => f.label).join(' | ')}`;
});

await check('analyzeSweep tolerates missing fields', () => {
  const frame = demoFrame('KGRR', 'DBZH', 3);
  const onlyDbz = analyzeSweep({
    lat: frame.station_lat,
    lon: frame.station_lon,
    dbz: prepareSweep(frame.fields.DBZH),
    vrad: null,
    rhohv: null,
  });
  assert(onlyDbz.every((f) => f.type === 'hail'), 'non-hail feature without velocity/CC');
  const nothing = analyzeSweep({ lat: NaN, lon: NaN, dbz: null, vrad: null, rhohv: null });
  assert(Array.isArray(nothing) && nothing.length === 0, 'should return an empty list');
  return `${onlyDbz.length} hail marker(s) from reflectivity alone`;
});

/* ---- rolling cache ------------------------------------------------------ */

await check('IndexedDB cache stores, reads back and prunes frames', async () => {
  await clearCache();
  const frame = demoFrame('KGRR', 'DBZH', 2);
  await putFrame(frame, 'DBZH');
  const rows = await recentFrames(['KGRR'], 'DBZH', 60);
  assert(rows.length === 1, `expected 1 cached frame, got ${rows.length}`);
  assert(rows[0].site === 'KGRR', 'site mismatch');
  assert(rows[0].fields.DBZH.values.length === 360, 'cached sweep truncated');
  const latest = await latestCached(['KGRR'], 'DBZH');
  assert(latest && latest.site === 'KGRR', 'latestCached missed');
  const other = await recentFrames(['KDTX'], 'DBZH', 60);
  assert(other.length === 0, 'site filter failed');
  const otherField = await recentFrames(['KGRR'], 'VRADH', 60);
  assert(otherField.length === 0, 'field filter failed');

  const stats = await cacheStats();
  assert(stats.frames === 1, `cacheStats frames ${stats.frames}`);
  assert(stats.bytes > 1000, 'cacheStats bytes suspiciously small');

  // An old frame must fall outside the 60-minute window.
  const stale = demoFrame('KGRR', 'DBZH', 2);
  stale.generated_utc = new Date(Date.now() - 90 * 60000).toISOString();
  await putFrame(stale, 'DBZH');
  const within = await recentFrames(['KGRR'], 'DBZH', 60);
  assert(within.length === 1, `window filter failed (${within.length})`);
  await pruneFrames(60, 30);
  const afterPrune = await recentFrames(['KGRR'], 'DBZH', 24 * 60);
  assert(afterPrune.length === 1, `prune left ${afterPrune.length} rows`);

  await clearCache();
  const cleared = await cacheStats();
  assert(cleared.frames === 0, 'clearCache left rows');
  return 'put/get/window/prune/clear all behave';
});

/* ---- NWS alert watcher -------------------------------------------------- */

await check('NWS alert ranking and spoken-event filter', () => {
  assert(alertRank('Tornado Warning') === 5, 'tornado should rank 5');
  assert(alertRank('Severe Thunderstorm Warning') === 4, 'severe should rank 4');
  assert(alertRank('Flash Flood Warning') === 3, 'flash flood should rank 3');
  assert(alertRank('Flood Advisory') === 1, 'advisory should rank 1');
  assert(isSpokenEvent('Tornado Warning'), 'tornado warning should be spoken');
  assert(isSpokenEvent('Flash Flood Emergency'), 'emergency should be spoken');
  assert(isSpokenEvent('Special Marine Warning'), 'marine warning should be spoken');
  assert(!isSpokenEvent('Special Weather Statement'), 'statement should not be spoken');
  return 'warnings and emergencies spoken, advisories/statements silent';
});

await check('AlertWatcher dedupes by feature.id and only speaks warnings', async () => {
  const realFetch = globalThis.fetch;
  const realSpeak = window.speechSynthesis && window.speechSynthesis.speak;
  if (window.speechSynthesis) {
    window.speechSynthesis.speak = () => {};
    window.speechSynthesis.cancel = () => {};
  }
  localStorage.removeItem('radar.alerts.seen');

  const spoken = [];
  const payload = {
    features: [
      { id: 'urn:test:tor-1', properties: { event: 'Tornado Warning', areaDesc: 'Ingham, MI' } },
      { id: 'urn:test:svr-1', properties: { event: 'Severe Thunderstorm Warning', areaDesc: 'Eaton, MI' } },
      { id: 'urn:test:adv-1', properties: { event: 'Special Weather Statement', areaDesc: 'Clinton, MI' } },
    ],
  };
  globalThis.fetch = async () => ({ ok: true, json: async () => payload });

  let bannerCount = 0;
  const watcher = new AlertWatcher({
    onAlerts: (f) => { bannerCount = f.length; },
    onSpeak: (text, feature) => spoken.push(feature.id),
  });
  watcher.setPosition(42.7325, -84.5555);
  await watcher.poll();
  await watcher.poll();

  globalThis.fetch = realFetch;
  if (window.speechSynthesis) window.speechSynthesis.speak = realSpeak;

  assert(bannerCount === 3, `onAlerts got ${bannerCount} features`);
  assert(spoken.length === 2, `expected 2 spoken alerts, got ${spoken.length}`);
  assert(spoken[0] === 'urn:test:tor-1' && spoken[1] === 'urn:test:svr-1', `wrong ids ${spoken.join(',')}`);
  assert(!spoken.includes('urn:test:adv-1'), 'statement should not be spoken');
  localStorage.removeItem('radar.alerts.seen');
  return 'spoke the tornado and severe warnings once each';
});

await check('AlertWatcher survives an offline poll', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  const watcher = new AlertWatcher({ onAlerts: () => {} });
  watcher.setPosition(42.7325, -84.5555);
  await watcher.poll();
  globalThis.fetch = realFetch;
  return 'no throw when both the feed and the proxy are unreachable';
});

/* ---- safety beacon ------------------------------------------------------ */

await check('beacon endpoint resolution prefers the configured backend', () => {
  const withBackend = beaconEndpoints('https://worker.example.com');
  assert(withBackend[0] === 'https://worker.example.com/api/beacon', `first ${withBackend[0]}`);
  assert(withBackend[withBackend.length - 1] === '/api/beacon', `fallback ${withBackend[withBackend.length - 1]}`);
  const sameOriginOnly = beaconEndpoints('');
  assert(sameOriginOnly.length === 1 && sameOriginOnly[0] === '/api/beacon', 'same-origin only expected');
  return withBackend.join(' → ');
});

await check('beacon posts position to the whole contact list', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    if (String(url).includes('/api/beacon')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          sentTo: ['me@example.com', 'family@example.com'],
          recipientCount: 2,
          address: '123 Main St, Lansing, MI',
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const beacon = new LocationBeacon();
  beacon.enabled = false;
  beacon.contacts = [{ label: 'Me', email: 'me@example.com' }, { label: 'Family', email: 'family@example.com' }];
  beacon.intervalS = 300;
  beacon.setPosition(42.7325, -84.5555, 12);
  beacon.enabled = true; // arm after the fix so only the explicit send runs
  const result = await beacon.sendNow('manual');
  globalThis.fetch = realFetch;
  assert(calls.length === 1, `expected 1 request, got ${calls.length}`);
  assert(calls[0].body.lat === 42.7325 && calls[0].body.lon === -84.5555, 'coordinates not posted');
  assert(Array.isArray(calls[0].body.to) && calls[0].body.to.length === 2, `recipients not posted: ${JSON.stringify(calls[0].body.to)}`);
  assert(calls[0].body.to[0] === 'me@example.com' && calls[0].body.to[1] === 'family@example.com', 'recipient list wrong');
  assert(calls[0].body.accuracy === 12, 'accuracy not posted');
  assert(result && result.address === '123 Main St, Lansing, MI', `address not captured: ${JSON.stringify(result)}`);
  assert(result.mode === 'server' && result.recipientCount === 2, 'mode/recipient count wrong');
  const status = beacon.status();
  assert(status.lastAddress === '123 Main St, Lansing, MI', 'status missing last address');
  assert(status.lastTo.length === 2, 'status missing recipients');
  assert(status.lastError === null, 'unexpected error recorded');
  return `posted to ${calls[0].url} for 2 contacts — ${result.address}`;
});

await check('beacon contact list adds, dedupes, validates and removes', () => {
  const beacon = new LocationBeacon();
  beacon.contacts = [];
  assert(beacon.addContact('Me', 'me@example.com') === true, 'first add should succeed');
  assert(beacon.addContact('Again', 'ME@example.com') === false, 'duplicate should be ignored');
  assert(beacon.addContact('Bad', 'not-an-email') === false, 'invalid email should be ignored');
  assert(beacon.addContact('', 'family@example.com') === true, 'second add should succeed');
  assert(beacon.contacts.length === 2, `expected 2 contacts, got ${beacon.contacts.length}`);
  assert(beacon.emails.join(',') === 'me@example.com,family@example.com', `emails ${beacon.emails}`);
  beacon.removeContact('me@example.com');
  assert(beacon.contacts.length === 1 && beacon.contacts[0].email === 'family@example.com', 'remove failed');
  return `${beacon.contacts.length} contact kept after add/dedupe/remove`;
});

await check('beacon rates itself: interval, movement and configuration errors', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { ok: true, status: 200, json: async () => ({ ok: true, sentTo: ['me@example.com'], address: 'Somewhere' }) };
  };
  const beacon = new LocationBeacon();
  beacon.enabled = false;
  beacon.contacts = [{ label: '', email: 'me@example.com' }];
  beacon.intervalS = 300;

  const noPosition = await beacon.sendNow('manual');
  assert(noPosition === null && /no location/i.test(beacon.status().lastError), 'should refuse without a position');

  beacon.position = { lat: 42.7325, lon: -84.5555, accuracy: null };
  beacon.enabled = true;
  const noContacts = new LocationBeacon();
  noContacts.enabled = true;
  noContacts.contacts = [];
  noContacts.position = beacon.position;
  const refused = await noContacts.sendNow('manual');
  assert(refused === null && /contact/i.test(noContacts.status().lastError), 'should refuse without a contact');

  beacon.setPosition(42.7325, -84.5555, 10);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert(calls === 1, `initial position should send once (got ${calls})`);
  assert(beacon.shouldSend(false) === false, 'should not resend inside the interval');
  beacon.lastSentAt = Date.now() - 301 * 1000;
  assert(beacon.shouldSend(false) === true, 'should send again after the interval');
  beacon.lastSentAt = Date.now() - 10 * 1000;
  assert(beacon.shouldSend(true) === false, `should respect the ${BEACON_MIN_INTERVAL_S}s floor on movement`);
  globalThis.fetch = realFetch;
  return 'first fix sends, interval and 500 m movement rules hold';
});

await check('beacon status text reports what was sent and to whom', () => {
  const base = {
    enabled: true, contacts: [{ label: '', email: 'me@example.com' }], emails: ['me@example.com'],
    intervalS: 300, sending: false, lastSentAt: Date.now(),
    lastAddress: '123 Main St, Lansing, MI', lastTo: ['me@example.com'], lastMode: 'server',
    lastError: null, hasPosition: true,
  };
  const sent = describeBeaconStatus(base);
  assert(/last sent just now to me@example\.com/.test(sent), sent);
  assert(/123 Main St/.test(sent), sent);
  const many = describeBeaconStatus({ ...base, emails: ['a@x.com', 'b@y.com'], lastTo: ['a@x.com', 'b@y.com'] });
  assert(/2 contacts/.test(many), many);
  const off = describeBeaconStatus({ ...base, enabled: false });
  assert(/off/i.test(off), off);
  const err = describeBeaconStatus({ ...base, lastSentAt: null, lastError: 'Email is not configured yet' });
  assert(/not configured/.test(err), err);
  return sent;
});

/* ---- summary ------------------------------------------------------------ */

const failed = results.filter((r) => !r.ok);
summaryEl.textContent = `${results.length - failed.length}/${results.length} checks passed${failed.length ? ` — FAILING: ${failed.map((f) => f.name).join('; ')}` : ''}`;
summaryEl.className = failed.length ? 'fail' : 'pass';
window.__diagnostics = { total: results.length, failed: failed.length, results };
