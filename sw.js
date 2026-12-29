/* Service worker: app shell cache, map tile cache, radar frame cache. */
const SHELL = 'radar-shell-v5';
const TILES = 'radar-tiles-v5';
const DATA = 'radar-data-v5';

const SHELL_ASSETS = [
  './',
  './index.html',
  './css/app.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/config.js',
  './js/geo.js',
  './js/analysis.js',
  './js/radarLayer.js',
  './js/cache.js',
  './js/radarSource.js',
  './js/alerts.js',
  './js/beacon.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL).then((c) => c.addAll(SHELL_ASSETS)).catch(() => {}).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => ![SHELL, TILES, DATA].includes(k)).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function isTile(url) {
  return /(tile\.openstreetmap\.org|\/tiles?\/|\.png$|\.pbf$)/.test(url);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // App shell: cache-first, network fallback, then offline index.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(SHELL).then((c) => c.put('./index.html', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  const shellPaths = SHELL_ASSETS.filter((a) => a !== './').map((a) => new URL(a, self.location.href).pathname);
  // A ?v= query asks for a guaranteed-fresh copy (used by the diagnostics
  // page), so let those go straight to the network.
  if (url.searchParams.has('v')) return;
  if (shellPaths.includes(url.pathname)) {
    // Self-updating apparatus (Dec 29, 2026): serve the cache at
    // once, refresh it in the background — a new version lands
    // by itself on the next open, no hand on it required.
    event.respondWith(
      caches.open(SHELL).then(async (cache) => {
        const hit = await cache.match(req);
        const refresh = fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => null);
        return hit || (await refresh) || Response.error();
      })
    );
    return;
  }

  // Map tiles: cache-first with a background refresh, capped count.
  if (isTile(req.url) && !url.pathname.startsWith('/frames') && !url.pathname.startsWith('/mosaic')) {
    event.respondWith(
      caches.open(TILES).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          if (res && (res.ok || res.type === 'opaque')) {
            cache.put(req, res.clone());
            trimCache(TILES, 1200);
          }
          return res;
        } catch (err) {
          return hit || Response.error();
        }
      })
    );
    return;
  }

  // Radar data: network-first so the loop stays current, cache when offline.
  if (url.pathname.startsWith('/frames') || url.pathname.startsWith('/mosaic') || url.pathname.startsWith('/alerts')) {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(DATA).then((c) => c.put(req, copy)).catch(() => {});
        return res;
      }).catch(() => caches.match(req))
    );
  }
});

async function trimCache(name, maxEntries) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  for (const key of keys.slice(0, keys.length - maxEntries)) {
    await cache.delete(key);
  }
}
