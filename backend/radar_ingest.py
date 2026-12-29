"""Radar + NWS ingestion worker.

Pulls the newest NEXRAD Level II chunks for a WSR-88D site from the public
(unidata-nexrad-level2-chunks) bucket, decodes the lowest 0.5 degree sweep for
reflectivity (DBZH), radial velocity (VRADH) and correlation coefficient
(RHOHV) as soon as the start/intermediate chunks are present, and fetches the
active NWS alert polygons for a point.

All S3 reads are anonymous (--no-sign-request), so upstream data costs are zero.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import threading
import time
import urllib.parse
import urllib.request

import boto3
from botocore import UNSIGNED
from botocore.config import Config
import numpy as np
import xradar as xd

S3 = boto3.client("s3", region_name="us-east-1", config=Config(signature_version=UNSIGNED))
CHUNKS_BUCKET = "unidata-nexrad-level2-chunks"
NWS_UA = "ArpotechHandheldRadar/1.0 (contact@example.com)"
FIELDS = ("DBZH", "VRADH", "RHOHV")

# Target resolutions for the wire format: 1 deg azimuth x ~0.5 km range.
# Keeps a single sweep under ~150k floats per field so a phone can hold
# 12-30 frames in IndexedDB without blowing the storage quota.
AZIMUTH_DECIMATION = 1
RANGE_DECIMATION_M = 500.0

_cache: dict[str, dict] = {}
_lock = threading.Lock()


def _s3_keys(bucket: str, prefix: str) -> list[str]:
    keys: list[str] = []
    token = None
    while True:
        kwargs = {"Bucket": bucket, "Prefix": prefix}
        if token:
            kwargs["ContinuationToken"] = token
        resp = S3.list_objects_v2(**kwargs)
        keys.extend(o["Key"] for o in resp.get("Contents", []))
        if not resp.get("IsTruncated"):
            break
        token = resp.get("NextContinuationToken")
    return sorted(keys)


def _decimate(azimuth: np.ndarray, rng: np.ndarray, values: np.ndarray):
    """Return (azimuth, range, values) decimated onto a regular grid."""
    step_az = max(1, AZIMUTH_DECIMATION)
    d_az = float(azimuth[1] - azimuth[0]) if len(azimuth) > 1 else 1.0
    d_r = float(rng[1] - rng[0]) if len(rng) > 1 else RANGE_DECIMATION_M
    step_r = max(1, int(round(RANGE_DECIMATION_M / max(d_r, 1e-6))))

    az = azimuth[::step_az]
    rr = rng[::step_r]
    vv = values[::step_az, ::step_r] if values.ndim == 2 else values[::step_az]
    return az, rr, np.asarray(vv, dtype=np.float32)


def fetch_latest_low_tilt(site: str = "KGRR") -> dict:
    """Decode the newest complete 0.5 degree sweep for `site`."""
    prefix = f"{site}/"
    resp = S3.list_objects_v2(Bucket=CHUNKS_BUCKET, Prefix=prefix, Delimiter="/")
    vol_prefixes = sorted(p["Prefix"] for p in resp.get("CommonPrefixes", []))
    if not vol_prefixes:
        raise RuntimeError(f"No volumes listed for {site}")

    # Walk newest-to-oldest so an in-flight (incomplete) volume falls back cleanly.
    for vol in reversed(vol_prefixes[-3:]):
        keys = [k for k in _s3_keys(CHUNKS_BUCKET, vol) if not k.endswith("_MDM")]
        # A volume is only decodable once its start chunk has landed.
        if not any("-S" in k for k in keys):
            continue

        raw_chunks = [
            S3.get_object(Bucket=CHUNKS_BUCKET, Key=k)["Body"].read() for k in keys
        ]
        try:
            dt = xd.io.open_nexradlevel2_datatree(raw_chunks)
        except (ValueError, OSError):
            continue
        if not list(dt.children):
            continue

        sweeps: dict[str, dict] = {}
        for name in dt.children:
            ds = dt[name].ds
            if "sweep_fixed_angle" not in ds.coords and "sweep_fixed_angle" not in ds:
                continue
            if abs(float(ds["sweep_fixed_angle"]) - 0.5) > 0.25:
                continue
            for field in FIELDS:
                if field in ds or field in getattr(ds, "data_vars", {}):
                    if field in sweeps:
                        continue
                    az = np.asarray(ds["azimuth"].values, dtype=np.float64)
                    rng = np.asarray(ds["range"].values, dtype=np.float64)
                    vals = np.asarray(ds[field].values, dtype=np.float64)
                    if vals.ndim != 2 or vals.shape != (len(az), len(rng)):
                        continue
                    az, rng, vals = _decimate(az, rng, vals)
                    vals = np.round(np.nan_to_num(vals, nan=-999.0), 1)
                    sweeps[field] = {
                        "sweep": str(name),
                        "azimuth_deg": np.round(az, 2).tolist(),
                        "range_m": np.round(rng, 0).tolist(),
                        "values": vals.tolist(),
                    }
        if not sweeps:
            continue

        frame = {
            "site": site,
            "volume": vol.rstrip("/").split("/")[-1],
            "station_lat": float(dt.ds["latitude"]),
            "station_lon": float(dt.ds["longitude"]),
            "generated_utc": datetime.now(timezone.utc).isoformat(),
            "fields": sweeps,
        }
        return frame

    raise RuntimeError(f"No complete 0.5-deg sweep ready for {site}")


def fetch_active_alerts(lat: float, lon: float) -> dict:
    """Active NWS polygons for a point. /points gives the forecast office,
    /alerts/active?point= gives the warning polygons themselves."""
    headers = {"User-Agent": NWS_UA, "Accept": "application/geo+json"}
    point_url = f"https://api.weather.gov/points/{lat:.4f},{lon:.4f}"
    office = None
    try:
        req = urllib.request.Request(point_url, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as res:
            office = json.loads(res.read().decode("utf-8")).get("properties", {}).get("gridId")
    except Exception:
        office = None  # point may be outside a forecast office grid; alerts still work

    query = {"point": f"{lat:.4f},{lon:.4f}", "status": "actual", "message_type": "alert"}
    alerts_url = "https://api.weather.gov/alerts/active?" + urllib.parse.urlencode(query)
    req = urllib.request.Request(alerts_url, headers=headers)
    with urllib.request.urlopen(req, timeout=10) as res:
        payload = json.loads(res.read().decode("utf-8"))

    return {
        "forecast_office": office,
        "generated_utc": datetime.now(timezone.utc).isoformat(),
        "features": payload.get("features", []),
    }


def refresh_site(site: str) -> dict | None:
    """Fetch and cache one site's latest sweep. Returns the frame or None."""
    try:
        frame = fetch_latest_low_tilt(site)
    except Exception as exc:  # noqa: BLE001 - keep the worker alive across noisy feeds
        print(f"[ingest] {site}: {exc}")
        return None
    with _lock:
        _cache[site] = frame
    return frame


def get_cached(site: str) -> dict | None:
    with _lock:
        return _cache.get(site)


class Poller(threading.Thread):
    """Background poller. With SNS/SQS in front of the bucket you would
    subscribe to arn:aws:sns:us-east-1:684042711724:NewNEXRADLevel2ObjectFilterable
    (filter policy on the site id) and decode on message arrival; polling the
    prefix is the zero-infrastructure equivalent."""

    def __init__(self, sites: list[str], interval_s: float = 120.0, daemon: bool = True):
        super().__init__(daemon=daemon)
        self.sites = sites
        self.interval_s = interval_s
        self._stop = threading.Event()

    def stop(self) -> None:
        self._stop.set()

    def run(self) -> None:
        while not self._stop.is_set():
            for site in self.sites:
                refresh_site(site)
            self._stop.wait(self.interval_s)


if __name__ == "__main__":
    site = "KGRR"
    print(json.dumps(refresh_site(site) or {}, indent=2)[:400])
    print(json.dumps(fetch_active_alerts(42.7325, -84.5555), indent=2)[:400])
