# Handheld Radar

A storm-day radar PWA: single-site NEXRAD 0.5° sweeps (reflectivity, radial velocity,
correlation coefficient), a stitched mosaic when zoomed out, a rolling 60-minute
offline cache, and spoken NWS warnings.

## Layout

| Path | What it is |
| --- | --- |
| `index.html`, `css/app.css` | App shell and map/controls UI |
| `js/app.js` | Wiring: map, site lock, mode switching, settings, timers |
| `js/radarLayer.js` | Polar-sweep renderer (azimuth × range → map pixels) |
| `js/geo.js` | Haversine, nearest-site, colour ramps, sweep sampling |
| `js/radarSource.js` | Backend / offline-cache / demo frame sources |
| `js/cache.js` | IndexedDB `radar_frames.v1` rolling cache + pruning |
| `js/alerts.js` | NWS alert polling, dedupe, Web Speech announcements, audio ducking |
| `sw.js` | Service worker: app shell, map tiles, radar data when offline |
| `backend/radar_ingest.py` | NEXRAD chunk ingestion + NWS alerts fetcher |
| `backend/server.py` | CORS HTTP API (`/frames`, `/mosaic`, `/alerts`) in front of the worker |

## Running the app

Open the preview with **Run**. With no backend configured the app runs in **demo mode**:
it generates a synthetic supercell so the loop, product switching and alerts UI all work.
Alerts still come from the real `api.weather.gov/alerts/active` feed for the selected point.

## Running the backend

```bash
pip install -r backend/requirements.txt
python backend/server.py --sites KGRR,KDTX --port 8080
```

Then open the app with `?backend=https://your-host:8080` (or set the API base in
**Settings**). The worker reads the public buckets anonymously (no credentials):

* `s3://unidata-nexrad-level2-chunks` — `{SITE}/{VOLUME}/...` chunks, decoded with `xradar`
  as soon as the `-S` (start) chunk exists; newest 3 volumes are tried so an in-flight
  volume falls back cleanly.
* For push ingestion instead of polling, subscribe
  `arn:aws:sns:us-east-1:684042711724:NewNEXRADLevel2ObjectFilterable` with a site filter
  policy and decode on message arrival (the `Poller` class in `radar_ingest.py` is the
  zero-infrastructure equivalent).
* MRMS mosaic: `s3://noaa-mrms-pds` (`arn:aws:sns:us-east-1:123901341784:NewMRMSObject`,
  every 2 min) for a true CONUS composite. This build stitches the nearest sites' 0.5°
  sweeps instead, which needs no extra decoder and works with the same payload.
* NWS: `/points/{lat},{lon}` for the forecast office and `/alerts/active?point=` for the
  polygons (polled every 60 s).

Sweeps are decimated to 1° azimuth × 500 m range before leaving the worker, so a frame
stays small enough for 12–30 cached frames on a phone.

## Client behaviour

* **Field switching** (DBZH / VRADH / RHOHV) repaints from the sweep already in memory —
  one colour-LUT swap, no re-download.
* **Mosaic vs single site** is automatic: viewport wider than 150 km → stitched nearest
  sites; zoomed in → the locked site's 0.5° sweep. Tap the mode chip to pin either.
* **Offline**: frames are written to IndexedDB (`radar_frames.v1`) and pruned to 60 minutes
  / 30 frames; the service worker serves cached map tiles and radar payloads when the
  network drops.
* **Spoken alerts**: Tornado, Severe Thunderstorm and Flash Flood warnings are announced
  once per `feature.id` (remembered for 3 hours) via `speechSynthesis`, with any playing
  `<audio>` / `<video>` ducked while the readout runs. `window.radarDuck(true|false)` is a
  hook for players outside the DOM.

## Notes / limits

* Rendering is a canvas overlay sampling the polar sweep in map space, not a WebGL custom
  layer; the result is the same "swap the colormap, keep the data" behaviour and it runs
  on any MapLibre version.
* Basemap tiles come from OpenStreetMap and need a connection on first view; they are
  cached by the service worker afterwards.
* Voice output needs a user gesture and an unlocked ringer on iOS; the Test voice button
  in Settings primes it.
