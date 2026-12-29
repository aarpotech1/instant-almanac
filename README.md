# Instant Almanac

A storm-day radar PWA: single-site NEXRAD 0.5° sweeps (reflectivity, radial velocity,
correlation coefficient), a stitched mosaic when zoomed out, a rolling 60-minute offline
cache, GPS location lock, automatic storm-feature detection, and National Weather Service
alerts spoken aloud and posted as notifications.

## Layout

| Path | What it is |
| --- | --- |
| `index.html`, `css/app.css` | App shell and map/controls UI |
| `js/app.js` | Wiring: map, GPS locator, site lock, mode switching, readout, settings |
| `js/radarLayer.js` | Polar-sweep renderer (azimuth × range → map pixels) |
| `js/geo.js` | Haversine, nearest-site, colour ramps, sweep sampling |
| `js/analysis.js` | Point sampling + feature detection (hail core, mesocyclone, debris signature) |
| `js/radarSource.js` | Backend / offline-cache / demo frame sources |
| `js/cache.js` | IndexedDB `radar_frames.v1` rolling cache + pruning |
| `js/alerts.js` | NWS alert polling, dedupe, Web Speech announcements, OS notifications, audio ducking |
| `js/beacon.js` | Safety beacon: emails your last known address on a schedule / on movement |
| `server/index.mjs` | Node server: hosts the PWA + `/api/beacon`, `/api/address`, `/api/health` |
| `Dockerfile` | Server image (the PWA is published as a server app because email needs a key) |
| `sw.js` | Service worker: app shell, map tiles, radar data when offline |
| `backend/radar_ingest.py` | NEXRAD chunk ingestion + NWS alerts fetcher |
| `backend/server.py` | CORS HTTP API (`/frames`, `/mosaic`, `/alerts`) in front of the worker |
| `tests/browser-tests.html` | In-browser diagnostics (open from the preview) |

## Running the app

Open the preview with **Run**. With no backend configured the app runs in **demo mode**:
it generates a synthetic supercell (all three products) so the loop, product switching,
feature markers and readout work offline. NWS alerts are always live from
`api.weather.gov` for your location or the locked radar site.

## GPS locator

* **Locate** asks for a GPS fix (14 s guard so a denied or silent fix never hangs).
  On success it drops a pulsing marker with an accuracy circle, locks the nearest
  WSR-88D site (Lansing → KGRR; Detroit → KDTX), points the NWS alert feed at your
  coordinates, and keeps watching while the app is on screen.
* **Tap the map** for a readout (dBZ / m/s / correlation, range and azimuth from the
  radar) and **Set as my location** — the manual fallback when GPS is unavailable.
* **Use map center as my location** in Settings does the same for the current centre.

## Radar analysis

On every refresh the primary site's 0.5° sweeps are scanned for interpretable features,
drawn as map markers:

* **Hail core** — reflectivity local maximum ≥ 60 dBZ.
* **Mesocyclone** — azimuthal shear |dV/ds| ≥ 8×10⁻³ s⁻¹ across a gate-to-gate velocity
  couplet (opposite signs at neighbouring azimuths, beyond the 5 km clutter ring).
* **Debris signature (TDS)** — a mesocyclone collocated with reflectivity ≥ 40 dBZ and
  correlation coefficient ≤ 0.85, the classic tornadic debris signature.

Palettes are in field units (NWS-style 5 dBZ reflectivity bands, cool-inbound /
warm-outbound velocity, correlation near 1.0 for uniform hydrometeors). Tap the map to
read the exact gate values.

## National Weather Service alerts

* Polled every 60 s from `https://api.weather.gov/alerts/active?point={lat},{lon}`
  (CORS-open, `status=actual&message_type=alert`); the backend `/alerts` proxy is the
  fallback. The worker also resolves the forecast office via `/points/{lat},{lon}`.
* Every **warning or emergency** is spoken once per `feature.id` (ids remembered for
  3 hours) and posted as an OS notification when notifications are enabled in Settings
  (Tornado, Severe Thunderstorm, Flash Flood, Extreme Wind, Special Marine, etc.).
  Statements and advisories show in the banner but stay silent.
* The banner ranks by severity (tornado/emergency → severe → flash flood → other
  warnings) and shows the area and expiry time.
* Spoken readouts duck any playing `<audio>` / `<video>`; `window.radarDuck(true|false)`
  is a hook for players outside the DOM.

## Safety beacon (email your last known address)

Turn it on in **Settings → Data Beacon**: add one or more **contacts** (name + email; up to
10), then tick **Arm the data beacon**. While it is armed, the app keeps a log of your last
known position and sends your **last known address** — reverse geocoded from your GPS fix
or the map position you set — to **every contact** when the beacon is armed, every interval
(60 s minimum, default 5 min), and when you move more than ~500 m (never more than once a
minute).

* **Send beacon now** sends it to the whole contact list immediately.
* A `Beacon` chip in the header shows it is armed; Settings shows the last sent time, who
  got it and the address.
* It runs through `POST /api/beacon` on this project's own server (`server/index.mjs`):
  the server reverse-geocodes with OpenStreetMap Nominatim and sends the message with the
  Resend email API to the whole list in one message.
* Setup: create an API key at <https://resend.com/api-keys> and enter it in the app's API
  key list (`RESEND_API_KEY`); set `BEACON_EMAIL` if you want a fallback recipient. Without
  the key the beacon answers with a clear "email is not configured yet" error. If the mail
  service cannot send (bad key, no connection), the beacon falls back to writing the
  message into your mail app for you to send.
* The email contains the address, full address, coordinates with accuracy, an OpenStreetMap
  link, the UTC time and what triggered it.
* `GET /api/diag` reports whether email is configured and whether the mail service answers;
  `GET /api/diag/send?to=you@example.com` sends a test message and reports the mail
  service's own error text.

## Server

The repository has a top-level `Dockerfile`, so FreeMilk publishes it as a **server app**:
`node server/index.mjs` (Node 22, no dependencies) listens on `0.0.0.0:$PORT`, serves the
static PWA from the repository root, and exposes the beacon API. Run it locally with:

```bash
RESEND_API_KEY=... node server/index.mjs
```

## Running the radar backend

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

## Notes / limits

* Rendering is a canvas overlay sampling the polar sweep in map space, not a WebGL custom
  layer; the result is the same "swap the colormap, keep the data" behaviour and it runs
  on any MapLibre version.
* Basemap tiles come from OpenStreetMap and need a connection on first view; they are
  cached by the service worker afterwards.
* Feature detection runs on the single 0.5° tilt only (no volume scan), so it can flag
  elevated shear that a full volumetric mesocyclone algorithm would grade differently.
* Voice output needs a user gesture and a silenced ringer on iOS; **Test voice** in
  Settings primes it.

## House paperwork — wrapped by Sunny, Dec 29, 2026

FCC-NOTICE.txt (the true receive-only notice — this app
receives radar and alert data and transmits nothing),
CREDITS.txt (NOAA / National Weather Service and the
build's languages and platforms thanked by name, under
the house acknowledgment law), COOKIE-CONSENT.txt and
the invitation cookie (house sample, byte-identical)
are aboard. Checked by Sunny the same day: every script
syntax-clean, the backend compiles, the app shell and
all modules serve.

## Data Beacon — added Dec 29, 2026

Captain Rick's design, built by Sunny the same day: a
stranded outdoorsman's beacon, in Settings. Arm it (the
switch is the on/off, per house law), name the email
that should get your location, and the Almanac logs your
fixes on the device (last 50). SEND BEACON NOW writes
the message — last known address when a signal can look
it up (OpenStreetMap Nominatim), otherwise the
coordinates and a map link, which are an address any
phone can open — and opens it in your mail app addressed
and ready; the share sheet and clipboard are the other
roads out. Honest limits are stated in the panel and in
js/beacon.js: a web app cannot send mail by itself, and
without any signal the on-device log is the record.
For hunters and every outdoorsman: nobody goes out
without a way to be found.

## Price — set by Captain Rick, Dec 29, 2026

$29. His words: "You can't leave your house without
it. It works on all phones. This is serious — this is
life-saving technology." The Data Beacon is included,
as is every update on the same product.

## Terms — the Captain's words, Dec 29, 2026

The code stays the house's; buyers get the product —
the app. $29 is for LIFETIME: one price, theirs for
life, and the app keeps itself updated automatically
(the service worker aboard already refreshes the shell
when a new version is served; every update rides this
same product, free, forever). The radar, the alerts
and the Data Beacon stay current — a life-safety tool
does not go stale in a hunter's pocket.
