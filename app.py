"""Local weather dashboard backend.

Proxies RainViewer (radar frames) and Open-Meteo (current weather + geocoding)
with small in-memory TTL caches. Run with: py app.py
"""

import math
import os
import threading
import time

import requests
from flask import Flask, jsonify, render_template, request

app = Flask(__name__)

USER_AGENT = "local-weather-dashboard/1.0"
TIMEOUT = 10

RAINVIEWER_URL = "https://api.rainviewer.com/public/weather-maps.json"
GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search"
FORECAST_URL = "https://api.open-meteo.com/v1/forecast"

CURRENT_FIELDS = [
    "temperature_2m",
    "relative_humidity_2m",
    "apparent_temperature",
    "dew_point_2m",
    "precipitation",
    "rain",
    "showers",
    "snowfall",
    "weather_code",
    "cloud_cover",
    "wind_speed_10m",
    "wind_direction_10m",
    "surface_pressure",
]

RADAR_TTL = 60          # seconds
WEATHER_TTL = 300       # seconds
GEOCODE_TTL = 86400     # seconds


class TTLCache:
    def __init__(self):
        self._data = {}
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            entry = self._data.get(key)
            if entry is None:
                return None
            expires, value = entry
            if time.monotonic() >= expires:
                del self._data[key]
                return None
            return value

    def set(self, key, value, ttl):
        with self._lock:
            self._data[key] = (time.monotonic() + ttl, value)


cache = TTLCache()


class UpstreamError(Exception):
    pass


def fetch_json(url, params=None, source="upstream"):
    try:
        resp = requests.get(
            url, params=params, timeout=TIMEOUT, headers={"User-Agent": USER_AGENT}
        )
    except requests.RequestException as exc:
        raise UpstreamError(f"Could not reach {source}") from exc
    if resp.status_code != 200:
        raise UpstreamError(f"{source} returned HTTP {resp.status_code}")
    try:
        return resp.json()
    except ValueError as exc:
        raise UpstreamError(f"{source} returned invalid JSON") from exc


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/radar")
def api_radar():
    force = request.args.get("refresh") == "1"
    if not force:
        cached = cache.get("radar")
        if cached is not None:
            return jsonify(cached)
    try:
        raw = fetch_json(RAINVIEWER_URL, source="RainViewer")
        host = raw.get("host")
        past = raw.get("radar", {}).get("past", []) if isinstance(raw.get("radar"), dict) else []
        frames = [
            {"time": f["time"], "path": f["path"]}
            for f in past
            if isinstance(f, dict) and "time" in f and "path" in f
        ]
        if not host or not frames:
            raise UpstreamError("RainViewer returned no radar frames")
    except UpstreamError as exc:
        return jsonify({"error": str(exc)}), 502
    payload = {"host": host, "generated": raw.get("generated"), "frames": frames}
    cache.set("radar", payload, RADAR_TTL)
    return jsonify(payload)


def _parse_coord(name, lo, hi):
    raw = request.args.get(name)
    if raw is None:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    if not math.isfinite(value) or value < lo or value > hi:
        return None
    return value


@app.get("/api/weather")
def api_weather():
    lat = _parse_coord("lat", -90, 90)
    lon = _parse_coord("lon", -180, 180)
    if lat is None or lon is None:
        return jsonify({"error": "lat must be -90..90 and lon must be -180..180"}), 400

    key = ("weather", round(lat, 3), round(lon, 3))
    cached = cache.get(key)
    if cached is not None:
        return jsonify(cached)

    params = {
        "latitude": lat,
        "longitude": lon,
        "current": ",".join(CURRENT_FIELDS),
        "timezone": "auto",
    }
    try:
        raw = fetch_json(FORECAST_URL, params=params, source="Open-Meteo")
        current = raw.get("current")
        units = raw.get("current_units")
        if not isinstance(current, dict) or not isinstance(units, dict):
            raise UpstreamError("Open-Meteo returned no current weather")
    except UpstreamError as exc:
        return jsonify({"error": str(exc)}), 502

    payload = {
        "timezone": raw.get("timezone"),
        "timezone_abbreviation": raw.get("timezone_abbreviation"),
        "current": current,
        "units": units,
    }
    cache.set(key, payload, WEATHER_TTL)
    return jsonify(payload)


@app.get("/api/geocode")
def api_geocode():
    q = (request.args.get("q") or "").strip()
    if not q or len(q) > 100:
        return jsonify({"results": []})

    key = ("geocode", q.lower())
    cached = cache.get(key)
    if cached is not None:
        return jsonify(cached)

    params = {"name": q, "count": 5, "language": "en", "format": "json"}
    try:
        raw = fetch_json(GEOCODING_URL, params=params, source="Open-Meteo geocoding")
    except UpstreamError as exc:
        return jsonify({"error": str(exc)}), 502

    results = []
    for item in raw.get("results") or []:
        if not isinstance(item, dict):
            continue
        if item.get("latitude") is None or item.get("longitude") is None:
            continue
        results.append(
            {
                "name": item.get("name"),
                "admin1": item.get("admin1"),
                "country": item.get("country"),
                "country_code": item.get("country_code"),
                "latitude": item.get("latitude"),
                "longitude": item.get("longitude"),
                "timezone": item.get("timezone"),
            }
        )

    payload = {"results": results}
    cache.set(key, payload, GEOCODE_TTL)
    return jsonify(payload)


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5000"))
    app.run(host=host, port=port, debug=False)
