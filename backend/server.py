"""Minimal HTTP API in front of the ingestion worker.

    python backend/server.py --sites KGRR,KDTX --port 8080

Endpoints (CORS-open for the PWA):
    GET /health
    GET /frames?site=KGRR            latest 0.5-deg sweep for one site
    GET /mosaic?sites=KGRR,KDTX,...  stitched payload: {generated_utc, frames: {site: frame}}
    GET /alerts?lat=..&lon=..        active NWS alert polygons for a point
    GET /                            static files from the project root (the PWA)
"""
from __future__ import annotations

import argparse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import time
import traceback
import urllib.parse

from radar_ingest import Poller, fetch_active_alerts, get_cached, refresh_site

ROOT = Path(__file__).resolve().parent.parent
ALERT_TTL_S = 55.0
_alert_cache: dict[tuple[float, float], tuple[float, dict]] = {}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):  # quieter logs
        print("[http]", fmt % args)

    def _json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802 - stdlib naming
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        path = parsed.path

        try:
            if path == "/health":
                return self._json({"ok": True, "cached": sorted(_sites_cached())})

            if path == "/frames":
                site = (query.get("site") or ["KGRR"])[0].upper()
                frame = get_cached(site) or refresh_site(site)
                if not frame:
                    return self._json({"error": f"no sweep ready for {site}"}, 503)
                return self._json(frame)

            if path == "/mosaic":
                sites = [
                    s.strip().upper()
                    for s in (query.get("sites") or ["KGRR,KDTX"])[0].split(",")
                    if s.strip()
                ]
                frames = {}
                for site in sites[:8]:
                    frame = get_cached(site) or refresh_site(site)
                    if frame:
                        frames[site] = frame
                if not frames:
                    return self._json({"error": "no sweeps ready"}, 503)
                return self._json(
                    {
                        "generated_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        "frames": frames,
                    }
                )

            if path == "/alerts":
                lat = float((query.get("lat") or ["42.7325"])[0])
                lon = float((query.get("lon") or ["-84.5555"])[0])
                key = (round(lat, 3), round(lon, 3))
                hit = _alert_cache.get(key)
                if hit and time.time() - hit[0] < ALERT_TTL_S:
                    return self._json(hit[1])
                payload = fetch_active_alerts(lat, lon)
                _alert_cache[key] = (time.time(), payload)
                return self._json(payload)

            return super().do_GET()
        except BrokenPipeError:
            return
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return self._json({"error": str(exc)}, 500)


def _sites_cached() -> list[str]:
    from radar_ingest import _cache  # local import: shared module-level cache

    return list(_cache.keys())


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sites", default="KGRR,KDTX")
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--interval", type=float, default=120.0)
    args = ap.parse_args()

    sites = [s.strip().upper() for s in args.sites.split(",") if s.strip()]
    poller = Poller(sites, interval_s=args.interval)
    poller.start()

    server = ThreadingHTTPServer(("0.0.0.0", args.port), Handler)
    print(f"[api] serving {ROOT} and API on :{args.port} for sites {sites}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        poller.stop()


if __name__ == "__main__":
    main()
