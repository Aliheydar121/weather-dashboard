(function () {
  "use strict";

  const RADAR_OPACITY = 0.75;
  const RADAR_MAX_NATIVE_ZOOM = 7;
  // RainViewer's free tier ignores the color-scheme ID (all IDs return identical
  // tiles), so we always request 2 (Universal Blue).
  const RADAR_COLOR = "2";
  const TILE_ERROR_REFRESH_COOLDOWN_MS = 20000;
  const PLAY_INTERVAL_MS = 550;
  const WEATHER_REFRESH_MS = 5 * 60 * 1000;
  const RADAR_REFRESH_MS = 2 * 60 * 1000;
  const RETRY_MS = 30 * 1000;
  const DEFAULT_CITY = {
    name: "Berlin",
    admin1: "State of Berlin",
    country: "Germany",
    latitude: 52.52437,
    longitude: 13.41053,
    timezone: "Europe/Berlin",
  };

  const WMO = {
    0: ["Clear sky", "☀️"],
    1: ["Mainly clear", "🌤️"],
    2: ["Partly cloudy", "⛅"],
    3: ["Overcast", "☁️"],
    45: ["Fog", "🌫️"],
    48: ["Depositing rime fog", "🌫️"],
    51: ["Light drizzle", "🌦️"],
    53: ["Moderate drizzle", "🌦️"],
    55: ["Dense drizzle", "🌧️"],
    56: ["Light freezing drizzle", "🌧️"],
    57: ["Dense freezing drizzle", "🌧️"],
    61: ["Slight rain", "🌦️"],
    63: ["Moderate rain", "🌧️"],
    65: ["Heavy rain", "🌧️"],
    66: ["Light freezing rain", "🌧️"],
    67: ["Heavy freezing rain", "🌧️"],
    71: ["Slight snowfall", "🌨️"],
    73: ["Moderate snowfall", "🌨️"],
    75: ["Heavy snowfall", "❄️"],
    77: ["Snow grains", "❄️"],
    80: ["Slight rain showers", "🌦️"],
    81: ["Moderate rain showers", "🌧️"],
    82: ["Violent rain showers", "⛈️"],
    85: ["Slight snow showers", "🌨️"],
    86: ["Heavy snow showers", "❄️"],
    95: ["Thunderstorm", "⛈️"],
    96: ["Thunderstorm with slight hail", "⛈️"],
    99: ["Thunderstorm with heavy hail", "⛈️"],
  };

  const $ = (id) => document.getElementById(id);

  const state = {
    city: null,
    weatherAbort: null,
    weatherRetryTimer: null,
    geocodeAbort: null,
    geocodeTimer: null,
    geocodeResults: [],
    geocodeActive: -1,
    radar: {
      host: null,
      frames: [],
      layers: [],
      generated: null,
      index: 0,
      smooth: true,
      snow: false,
      loading: false,
      playing: false,
      playTimer: null,
      retryTimer: null,
    },
  };

  let lastTileErrorRefresh = 0;

  // ---------- Map ----------

  const map = L.map("map", {
    minZoom: 2,
    maxZoom: 11,
    worldCopyJump: true,
    zoomControl: true,
  }).setView([DEFAULT_CITY.latitude, DEFAULT_CITY.longitude], 6);

  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · Radar © <a href="https://www.rainviewer.com/">RainViewer</a>',
  }).addTo(map);

  map.createPane("radarPane");
  map.getPane("radarPane").style.zIndex = 350;
  map.getPane("radarPane").style.pointerEvents = "none";

  let marker = null;

  function placeMarker(city, { fly }) {
    const latlng = [city.latitude, city.longitude];
    const label = cityLabel(city);
    if (!marker) {
      marker = L.marker(latlng, { keyboard: false }).addTo(map);
    } else {
      marker.setLatLng(latlng);
    }
    marker.bindTooltip(label, { direction: "top", offset: [0, -10] });
    if (fly) {
      map.flyTo(latlng, 8, { duration: 0.8 });
    }
  }

  function cityLabel(city) {
    return [city.name, city.admin1, city.country].filter(Boolean).join(", ");
  }

  // ---------- Radar ----------

  function radarPane() {
    return map.getPane("radarPane");
  }

  function radarOptions() {
    const r = state.radar;
    return `${r.smooth ? 1 : 0}_${r.snow ? 1 : 0}`;
  }

  function handleRadarTileError(layer) {
    // Only errors on the frame currently shown matter; hidden frames are preloaded.
    if (state.radar.layers[state.radar.index] !== layer) return;
    const now = Date.now();
    if (now - lastTileErrorRefresh < TILE_ERROR_REFRESH_COOLDOWN_MS) return;
    lastTileErrorRefresh = now;
    // Frame paths may have been purged upstream (or new ones not ready yet):
    // force a metadata refresh that bypasses the server cache.
    loadRadar(true);
  }

  function buildRadarLayers() {
    const r = state.radar;
    removeRadarLayers();
    if (!r.host) return;
    const options = radarOptions();
    r.layers = r.frames.map((frame) => {
      const layer = L.tileLayer(
        `${r.host}${frame.path}/256/{z}/{x}/{y}/${RADAR_COLOR}/${options}.png`,
        {
          tileSize: 256,
          opacity: 0,
          pane: "radarPane",
          maxNativeZoom: RADAR_MAX_NATIVE_ZOOM,
          maxZoom: 11,
          updateWhenIdle: false,
          keepBuffer: 2,
        }
      );
      layer.on("tileerror", () => handleRadarTileError(layer));
      layer.on("tileload", () => {
        if (state.radar.layers[state.radar.index] === layer) {
          const el = $("radar-error");
          if (!el.hidden) showRadarError("");
          if (state.radar.retryTimer) {
            clearTimeout(state.radar.retryTimer);
            state.radar.retryTimer = null;
          }
        }
      });
      layer.addTo(map);
      return layer;
    });
  }

  function removeRadarLayers() {
    const r = state.radar;
    r.layers.forEach((layer) => map.removeLayer(layer));
    r.layers = [];
  }

  function setFrame(index) {
    const r = state.radar;
    if (!r.frames.length) return;
    const clamped = Math.max(0, Math.min(r.frames.length - 1, index));
    r.index = clamped;
    r.layers.forEach((layer, i) => layer.setOpacity(i === clamped ? RADAR_OPACITY : 0));
    $("frame-slider").value = String(clamped);
    renderFrameTime();
  }

  function renderFrameTime() {
    const r = state.radar;
    const frame = r.frames[r.index];
    const el = $("frame-time");
    if (!frame) {
      el.textContent = "Loading radar…";
      return;
    }
    el.textContent = formatTime(frame.time, {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function formatTime(unixSeconds, options) {
    const date = new Date(unixSeconds * 1000);
    const tz = state.city && state.city.timezone;
    if (tz) {
      try {
        return new Intl.DateTimeFormat(undefined, Object.assign({ timeZone: tz }, options)).format(date);
      } catch (_err) {
        /* fall through to local time */
      }
    }
    return new Intl.DateTimeFormat(undefined, options).format(date);
  }

  function stopPlayback() {
    const r = state.radar;
    r.playing = false;
    if (r.playTimer) {
      clearInterval(r.playTimer);
      r.playTimer = null;
    }
    const btn = $("play-btn");
    btn.textContent = "▶";
    btn.setAttribute("aria-label", "Play radar animation");
  }

  function startPlayback() {
    const r = state.radar;
    if (r.frames.length < 2) return;
    r.playing = true;
    const btn = $("play-btn");
    btn.textContent = "⏸";
    btn.setAttribute("aria-label", "Pause radar animation");
    if (r.index >= r.frames.length - 1) setFrame(0);
    else setFrame(r.index + 1);
    r.playTimer = setInterval(() => {
      const next = (r.index + 1) % r.frames.length;
      setFrame(next);
    }, PLAY_INTERVAL_MS);
  }

  function updateRadarControls() {
    const r = state.radar;
    const slider = $("frame-slider");
    const btn = $("play-btn");
    const hasFrames = r.frames.length > 0;
    slider.max = String(Math.max(0, r.frames.length - 1));
    if (!hasFrames) slider.value = "0";
    slider.disabled = !hasFrames;
    btn.disabled = r.frames.length < 2;
  }

  function showRadarError(message) {
    const el = $("radar-error");
    if (message) {
      el.textContent = message;
      el.hidden = false;
    } else {
      el.hidden = true;
      el.textContent = "";
    }
  }

  function scheduleRadarRetry() {
    const r = state.radar;
    if (r.retryTimer) return;
    r.retryTimer = setTimeout(() => {
      r.retryTimer = null;
      loadRadar(true);
    }, RETRY_MS);
  }

  async function loadRadar(force = false) {
    const r = state.radar;
    if (r.loading) {
      if (force) r.pendingForce = true;
      return;
    }
    r.loading = true;
    try {
      const res = await fetch(force ? "/api/radar?refresh=1" : "/api/radar");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Radar request failed (HTTP ${res.status})`);

      const frames = Array.isArray(data.frames) ? data.frames : [];
      if (!data.host || !frames.length) throw new Error("RainViewer returned no radar frames");

      const unchanged =
        r.host === data.host &&
        r.generated === data.generated &&
        r.frames.length === frames.length &&
        r.frames.every((f, i) => f.path === frames[i].path);
      if (unchanged && r.layers.length === frames.length) {
        // Tiles are failing but upstream has not published new frames yet; try again shortly.
        if (force) {
          showRadarError("Radar tiles are unavailable — retrying in 30 s.");
          scheduleRadarRetry();
        }
        return;
      }

      showRadarError("");
      if (r.retryTimer) {
        clearTimeout(r.retryTimer);
        r.retryTimer = null;
      }

      const wasPlaying = r.playing;
      const wasAtLatest = r.index >= r.frames.length - 1;
      const prevIndex = r.index;

      r.host = data.host;
      r.generated = data.generated;
      r.frames = frames;
      buildRadarLayers();
      updateRadarControls();
      setFrame(wasPlaying || wasAtLatest || r.frames.length === 1 ? frames.length - 1 : Math.min(prevIndex, frames.length - 1));
    } catch (err) {
      showRadarError(`${err.message} — retrying in 30 s.`);
      if (!r.frames.length) $("frame-time").textContent = "Radar unavailable";
      scheduleRadarRetry();
    } finally {
      r.loading = false;
      if (r.pendingForce) {
        r.pendingForce = false;
        loadRadar(true);
      }
    }
  }

  function rebuildRadarWithCurrentFrame() {
    const r = state.radar;
    if (!r.host || !r.frames.length) return;
    const prevIndex = r.index;
    buildRadarLayers();
    setFrame(prevIndex);
  }

  // ---------- Weather ----------

  function showWeatherError(message) {
    const el = $("weather-error");
    if (message) {
      el.textContent = message;
      el.hidden = false;
    } else {
      el.hidden = true;
      el.textContent = "";
    }
  }

  function fmt(value, unit) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "–";
    const unitText = unit ? (unit === "%" || unit === "°" ? unit : ` ${unit}`) : "";
    return `${value}${unitText}`;
  }

  function compass(deg) {
    const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
  }

  function renderWeather(payload) {
    const cur = payload.current || {};
    const u = payload.units || {};
    const code = Number(cur.weather_code);
    const [desc, icon] = WMO[code] || ["—", "🌡️"];

    $("condition-icon").textContent = icon;
    $("temp-value").textContent = fmt(cur.temperature_2m, u.temperature_2m);
    $("condition-text").textContent = desc;

    $("stat-feels").textContent = fmt(cur.apparent_temperature, u.apparent_temperature);
    $("stat-humidity").textContent = fmt(cur.relative_humidity_2m, u.relative_humidity_2m);
    $("stat-dew").textContent = fmt(cur.dew_point_2m, u.dew_point_2m);
    $("stat-precip").textContent = fmt(cur.precipitation, u.precipitation);
    $("stat-precip-sub").textContent =
      `Rain ${fmt(cur.rain, u.rain)} · Snow ${fmt(cur.snowfall, u.snowfall)}`;

    $("stat-wind").textContent = fmt(cur.wind_speed_10m, u.wind_speed_10m);
    const dirText = cur.wind_direction_10m === null || cur.wind_direction_10m === undefined
      ? ""
      : `${compass(Number(cur.wind_direction_10m))} (${Math.round(Number(cur.wind_direction_10m))}°)`;
    $("stat-wind-sub").textContent = dirText ? `From ${dirText}` : "";
    const arrow = $("wind-arrow");
    if (dirText) {
      // Meteorological direction is where the wind comes FROM; arrow points where it blows TO.
      arrow.style.transform = `rotate(${(Number(cur.wind_direction_10m) + 180) % 360}deg)`;
      arrow.hidden = false;
    } else {
      arrow.hidden = true;
    }

    $("stat-pressure").textContent = fmt(cur.surface_pressure, u.surface_pressure);
    $("stat-cloud").textContent = fmt(cur.cloud_cover, u.cloud_cover);

    const updatedBits = [];
    if (cur.time) {
      updatedBits.push(`Updated ${String(cur.time).replace("T", " ")}`);
    }
    if (payload.timezone) updatedBits.push(payload.timezone);
    $("updated").textContent = updatedBits.join(" · ");
  }

  async function loadWeather(city) {
    if (state.weatherAbort) state.weatherAbort.abort();
    if (state.weatherRetryTimer) {
      clearTimeout(state.weatherRetryTimer);
      state.weatherRetryTimer = null;
    }
    const controller = new AbortController();
    state.weatherAbort = controller;
    const panel = $("panel");
    panel.classList.add("is-loading");

    try {
      const url = `/api/weather?lat=${encodeURIComponent(city.latitude)}&lon=${encodeURIComponent(city.longitude)}`;
      const res = await fetch(url, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Weather request failed (HTTP ${res.status})`);
      if (state.weatherAbort !== controller) return; // superseded by a newer city
      showWeatherError("");
      renderWeather(data);
    } catch (err) {
      if (err.name === "AbortError") return;
      if (state.weatherAbort !== controller) return;
      showWeatherError(`${err.message} — retrying in 30 s.`);
      state.weatherRetryTimer = setTimeout(() => {
        state.weatherRetryTimer = null;
        if (state.city) loadWeather(state.city);
      }, RETRY_MS);
    } finally {
      if (state.weatherAbort === controller) panel.classList.remove("is-loading");
    }
  }

  // ---------- City selection ----------

  function selectCity(city, { fly = true, persist = true } = {}) {
    state.city = {
      name: city.name,
      admin1: city.admin1 || "",
      country: city.country || "",
      latitude: Number(city.latitude),
      longitude: Number(city.longitude),
      timezone: city.timezone || null,
    };
    $("place-name").textContent = state.city.name || "Unknown place";
    const region = [state.city.admin1, state.city.country].filter(Boolean).join(", ");
    $("place-region").textContent = region;

    if (persist) {
      try {
        localStorage.setItem("weather.lastCity", JSON.stringify(state.city));
      } catch (_err) {
        /* storage may be unavailable */
      }
    }

    placeMarker(state.city, { fly });
    renderFrameTime();

    const c = state.city;
    if (!Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) return;
    loadWeather(c);
  }

  function loadSavedCity() {
    try {
      const raw = localStorage.getItem("weather.lastCity");
      if (!raw) return null;
      const city = JSON.parse(raw);
      if (
        city &&
        typeof city.name === "string" &&
        Number.isFinite(Number(city.latitude)) &&
        Number.isFinite(Number(city.longitude))
      ) {
        return city;
      }
    } catch (_err) {
      /* ignore corrupt storage */
    }
    return null;
  }

  // ---------- Search ----------

  const searchInput = $("city-search");
  const resultsList = $("search-results");

  function closeResults() {
    resultsList.hidden = true;
    resultsList.textContent = "";
    state.geocodeResults = [];
    state.geocodeActive = -1;
    searchInput.setAttribute("aria-expanded", "false");
  }

  function highlightResult(index) {
    const items = resultsList.querySelectorAll(".search-item");
    items.forEach((el, i) => {
      const active = i === index;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-selected", active ? "true" : "false");
      if (active) el.scrollIntoView({ block: "nearest" });
    });
    state.geocodeActive = index;
  }

  function renderResults(results) {
    resultsList.textContent = "";
    state.geocodeResults = results;
    state.geocodeActive = -1;
    if (!results.length) {
      const li = document.createElement("li");
      li.className = "search-empty";
      li.textContent = "No cities found";
      resultsList.appendChild(li);
      resultsList.hidden = false;
      searchInput.setAttribute("aria-expanded", "true");
      return;
    }
    results.forEach((city, i) => {
      const li = document.createElement("li");
      li.className = "search-item";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      const name = document.createElement("span");
      name.className = "search-name";
      name.textContent = city.name || "";
      const region = document.createElement("span");
      region.className = "search-region";
      region.textContent = [city.admin1, city.country].filter(Boolean).join(", ");
      li.appendChild(name);
      li.appendChild(region);
      // pointerdown fires before input blur so the selection is not lost
      li.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        chooseResult(i);
      });
      resultsList.appendChild(li);
    });
    resultsList.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
  }

  function chooseResult(index) {
    const city = state.geocodeResults[index];
    if (!city) return;
    searchInput.value = cityLabel(city);
    closeResults();
    searchInput.blur();
    selectCity(city, { fly: true });
  }

  async function runGeocode(query) {
    if (state.geocodeAbort) state.geocodeAbort.abort();
    const controller = new AbortController();
    state.geocodeAbort = controller;
    try {
      const res = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Search failed");
      if (state.geocodeAbort !== controller) return;
      if (searchInput.value.trim() !== query) return; // input changed meanwhile
      renderResults(Array.isArray(data.results) ? data.results : []);
    } catch (err) {
      if (err.name === "AbortError") return;
      if (state.geocodeAbort !== controller) return;
      renderResults([]);
      const li = resultsList.querySelector(".search-empty");
      if (li) li.textContent = `${err.message}`;
    }
  }

  searchInput.addEventListener("input", () => {
    const query = searchInput.value.trim();
    if (state.geocodeTimer) clearTimeout(state.geocodeTimer);
    if (query.length < 2) {
      if (state.geocodeAbort) state.geocodeAbort.abort();
      closeResults();
      return;
    }
    state.geocodeTimer = setTimeout(() => runGeocode(query), 300);
  });

  searchInput.addEventListener("keydown", (ev) => {
    const count = state.geocodeResults.length;
    if (ev.key === "ArrowDown" && count) {
      ev.preventDefault();
      highlightResult((state.geocodeActive + 1) % count);
    } else if (ev.key === "ArrowUp" && count) {
      ev.preventDefault();
      highlightResult((state.geocodeActive - 1 + count) % count);
    } else if (ev.key === "Enter") {
      if (state.geocodeActive >= 0 && count) {
        ev.preventDefault();
        chooseResult(state.geocodeActive);
      }
    } else if (ev.key === "Escape") {
      closeResults();
    }
  });

  searchInput.addEventListener("focus", () => {
    if (state.geocodeResults.length && resultsList.hidden) {
      resultsList.hidden = false;
      searchInput.setAttribute("aria-expanded", "true");
    }
  });

  document.addEventListener("click", (ev) => {
    if (!ev.target.closest("#search")) closeResults();
  });

  // ---------- Controls ----------

  $("play-btn").addEventListener("click", () => {
    if (state.radar.playing) stopPlayback();
    else startPlayback();
  });

  $("frame-slider").addEventListener("input", (ev) => {
    stopPlayback();
    setFrame(Number(ev.target.value));
  });

  $("smooth-toggle").addEventListener("change", (ev) => {
    state.radar.smooth = ev.target.checked;
    rebuildRadarWithCurrentFrame();
  });

  $("snow-toggle").addEventListener("change", (ev) => {
    state.radar.snow = ev.target.checked;
    rebuildRadarWithCurrentFrame();
  });

  // Catch up immediately after the tab was suspended/asleep.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    loadRadar(true);
    if (state.city) loadWeather(state.city);
  });

  // ---------- Start ----------

  const saved = loadSavedCity() || DEFAULT_CITY;
  selectCity(saved, { fly: false, persist: false });

  loadRadar();
  setInterval(() => loadRadar(), RADAR_REFRESH_MS);
  setInterval(() => {
    if (state.city) loadWeather(state.city);
  }, WEATHER_REFRESH_MS);
})();
