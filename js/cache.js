/* IndexedDB rolling cache: radar_frames.v1 (last 60 minutes of frames). */

const DB_NAME = 'radar_frames.v1';
const STORE = 'frames';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex('byTime', 'ts');
        store.createIndex('bySite', 'site');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(db, mode) {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function putFrame(frame, field) {
  const db = await openDb();
  const ts = Date.parse(frame.generated_utc) || Date.now();
  // Only the requested field is kept, so 30 cached frames stay small.
  const slim = {
    key: `${frame.site}:${field}:${ts}`,
    site: frame.site,
    field,
    ts,
    frame: {
      site: frame.site,
      volume: frame.volume,
      station_lat: frame.station_lat,
      station_lon: frame.station_lon,
      generated_utc: frame.generated_utc,
      fields: { [field]: frame.fields[field] },
    },
  };
  await wrap(tx(db, 'readwrite').put(slim));
  db.close();
}

export async function recentFrames(sites, field, minutes) {
  const db = await openDb();
  const cutoff = Date.now() - minutes * 60000;
  const index = tx(db, 'readonly').index('byTime');
  const all = await wrap(index.getAll(IDBKeyRange.lowerBound(cutoff)));
  db.close();
  const wanted = new Set(sites);
  return all
    .filter((row) => wanted.has(row.site) && row.field === field)
    .sort((a, b) => a.ts - b.ts)
    .map((row) => row.frame);
}

export async function latestCached(sites, field) {
  const rows = await recentFrames(sites, field, 24 * 60);
  return rows.length ? rows[rows.length - 1] : null;
}

export async function pruneFrames(minutes, maxFrames) {
  const db = await openDb();
  const cutoff = Date.now() - minutes * 60000;
  const status = tx(db, 'readwrite');
  await new Promise((resolve, reject) => {
    const req = status.index('byTime').openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve();
      if (cursor.value.ts < cutoff) cursor.delete();
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  if (maxFrames) {
    const rows = await wrap(tx(db, 'readonly').index('byTime').getAll());
    const excess = rows.length - maxFrames;
    if (excess > 0) {
      const store = tx(db, 'readwrite');
      rows.sort((a, b) => a.ts - b.ts).slice(0, excess).forEach((row) => store.delete(row.key));
    }
  }
  db.close();
}

export async function cacheStats() {
  try {
    const db = await openDb();
    const rows = await wrap(tx(db, 'readonly').getAll());
    db.close();
    if (!rows.length) return { frames: 0, oldest: null, bytes: 0 };
    const oldest = Math.min(...rows.map((r) => r.ts));
    const bytes = rows.reduce((acc, r) => acc + (JSON.stringify(r).length || 0), 0);
    return { frames: rows.length, oldest, bytes };
  } catch {
    return { frames: 0, oldest: null, bytes: 0 };
  }
}

export async function clearCache() {
  const db = await openDb();
  await wrap(tx(db, 'readwrite').clear());
  db.close();
}
