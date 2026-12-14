# Weather Dashboard

A small local web app that combines live weather conditions with an animated precipitation radar map, built with Flask, Leaflet, and free public weather APIs. No API keys required.

## Features

- **Interactive radar map** — past 2 hours of RainViewer precipitation frames with play/pause, frame slider, smoothing and snow-color toggles.
- **Current conditions** — temperature, feels-like, humidity, dew point, precipitation, wind (with direction arrow), pressure, and cloud cover from Open-Meteo.
- **City search** — autocomplete powered by Open-Meteo geocoding; the selected city is remembered in `localStorage`.
- **Auto-refresh** — radar refreshes every 2 minutes, weather every 5 minutes, and both refresh when the tab becomes visible again. Failed requests retry automatically.

## Requirements

- Python 3.9+
- Dependencies: `flask>=3.1`, `requests>=2.32` (see `requirements.txt`)

## Running locally

```bash
python -m venv .venv
# Windows:
.venv/Scripts/python.exe -m pip install -r requirements.txt
.venv/Scripts/python.exe app.py
# macOS / Linux:
# .venv/bin/pip install -r requirements.txt && .venv/bin/python app.py
```

Then open <http://127.0.0.1:5000>. The host and port can be overridden with the `HOST` and `PORT` environment variables.

## API endpoints

The Flask backend proxies upstream APIs and caches responses briefly in memory:

| Endpoint | Upstream | Cache TTL |
|---|---|---|
| `GET /api/radar` (`?refresh=1` bypasses cache) | RainViewer `weather-maps.json` | 60 s |
| `GET /api/weather?lat=&lon=` | Open-Meteo forecast | 300 s |
| `GET /api/geocode?q=` | Open-Meteo geocoding | 86400 s |

## Project structure

```
app.py               Flask backend and API proxy
templates/index.html Page markup
static/js/app.js     Map, radar, weather, and search logic
static/css/style.css Styles
```

## Data and map credits

- Radar imagery: [RainViewer](https://www.rainviewer.com/)
- Weather and geocoding data: [Open-Meteo](https://open-meteo.com/) (CC BY 4.0)
- Base map tiles: [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors
- Map library: [Leaflet](https://leafletjs.com/)
