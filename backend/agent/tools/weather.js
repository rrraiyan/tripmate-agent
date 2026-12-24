/**
 * Weather Tool — Open-Meteo (100% free, no API key required)
 *
 * Two-step: geocode the city name -> fetch a daily forecast.
 * The agent uses this both for the weather report AND to reason
 * about outfit recommendations (that reasoning happens in the LLM,
 * not here — this tool only returns facts).
 *
 * Forecasts are cached for an hour and city lookups for 30 days, so
 * repeated questions about the same city don't call the API again.
 * If Open-Meteo can't answer (for example when it rate-limits a request),
 * the tool falls back to wttr.in, a second free
 * forecast service with no key, which covers the next 3 days.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { fetchWithRetry } = require("./_retry");
const { getCached, setCached } = require("../../store/cache");

const FORECAST_CACHE_TTL_HOURS = 1;
const GEOCODE_CACHE_TTL_HOURS = 24 * 30; // a city's coordinates don't change
const BACKUP_CACHE_TTL_HOURS = 0.25; // recheck Open-Meteo sooner after a backup answer
const BACKUP_TIMEOUT_MS = 8000;

const WEATHER_CODES = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "depositing rime fog",
  51: "light drizzle", 53: "drizzle", 55: "dense drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain",
  66: "freezing rain", 67: "heavy freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains",
  80: "light showers", 81: "showers", 82: "violent showers",
  85: "snow showers", 86: "heavy snow showers",
  95: "thunderstorm", 96: "thunderstorm with hail", 99: "severe thunderstorm with hail",
};

async function geocode(city) {
  const cacheKey = `weather:geocode:${String(city).trim().toLowerCase()}`;
  const cached = getCached(cacheKey, GEOCODE_CACHE_TTL_HOURS);
  if (cached) return cached;

  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`;
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`Geocoding service returned HTTP ${res.status}`);
  const data = await res.json();
  if (!data.results || data.results.length === 0) return null;
  const r = data.results[0];
  const place = { name: r.name, country: r.country, lat: r.latitude, lon: r.longitude };
  setCached(cacheKey, place);
  return place;
}

async function openMeteoForecast(place, numDays) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max` +
    `&forecast_days=${numDays}&timezone=auto`;
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`Weather service returned HTTP ${res.status}`);
  const data = await res.json();

  return data.daily.time.map((date, i) => ({
    date,
    condition: WEATHER_CODES[data.daily.weather_code[i]] || "unknown",
    max_c: data.daily.temperature_2m_max[i],
    min_c: data.daily.temperature_2m_min[i],
    rain_chance_pct: data.daily.precipitation_probability_max[i],
    max_wind_kmh: data.daily.wind_speed_10m_max[i],
  }));
}

// Backup source: wttr.in's JSON format ("j1"), looked up by coordinates when
// the city was already found, otherwise by name. Returns the same daily shape
// as openMeteoForecast().
async function wttrForecast(query, numDays) {
  const url = `https://wttr.in/${encodeURIComponent(query)}?format=j1`;
  const res = await fetchWithRetry(
    url,
    { headers: { "User-Agent": "TripMate/1.0" }, signal: AbortSignal.timeout(BACKUP_TIMEOUT_MS) },
    { retries: 1 }
  );
  if (!res.ok) throw new Error(`Backup weather service returned HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data.weather) || data.weather.length === 0) {
    throw new Error("Backup weather service returned no forecast");
  }

  const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
  const maxOf = (hours, field) => {
    const values = hours.map((h) => num(h[field])).filter((v) => Number.isFinite(v));
    return values.length ? Math.max(...values) : null;
  };

  const area = (data.nearest_area || [])[0] || {};
  const areaName = ((area.areaName || [])[0] || {}).value || query;
  const country = ((area.country || [])[0] || {}).value;

  const forecast = data.weather.slice(0, numDays).map((day) => {
    const hours = Array.isArray(day.hourly) ? day.hourly : [];
    const midday = hours.find((h) => String(h.time) === "1200") || hours[Math.floor(hours.length / 2)] || {};
    const desc = ((midday.weatherDesc || [])[0] || {}).value;
    return {
      date: day.date,
      condition: desc ? desc.trim().toLowerCase() : "unknown",
      max_c: num(day.maxtempC),
      min_c: num(day.mintempC),
      rain_chance_pct: maxOf(hours, "chanceofrain"),
      max_wind_kmh: maxOf(hours, "windspeedKmph"),
    };
  });

  return { location: country ? `${areaName}, ${country}` : areaName, forecast };
}

const getWeather = tool(
  async ({ city, days }) => {
    const numDays = Math.min(Math.max(days || 7, 1), 16);
    const cacheKey = `weather:forecast:${String(city).trim().toLowerCase()}:${numDays}`;
    const backupKey = `weather:forecast-backup:${String(city).trim().toLowerCase()}:${numDays}`;
    const cached = getCached(cacheKey, FORECAST_CACHE_TTL_HOURS) || getCached(backupKey, BACKUP_CACHE_TTL_HOURS);
    if (cached) return cached;

    let result;
    let place;
    try {
      place = await geocode(city);
      if (!place) {
        return JSON.stringify({
          error: `Could not find a city called "${city}". Ask the user to check the spelling or provide a nearby major city.`,
        });
      }
      const forecast = await openMeteoForecast(place, numDays);
      result = {
        location: `${place.name}, ${place.country}`,
        forecast_days: numDays,
        forecast,
      };
    } catch (primaryErr) {
      console.warn(`[weather] Open-Meteo unavailable (${primaryErr.message}), using wttr.in`);
      let backup;
      try {
        backup = await wttrForecast(place ? `${place.lat},${place.lon}` : city, numDays);
      } catch (backupErr) {
        console.warn(`[weather] wttr.in unavailable too (${backupErr.message})`);
        throw primaryErr;
      }
      result = {
        location: place ? `${place.name}, ${place.country}` : backup.location,
        forecast_days: backup.forecast.length,
        forecast: backup.forecast,
        source: "wttr.in",
      };
      if (backup.forecast.length < numDays) {
        result.note = `The backup weather source covers only the next ${backup.forecast.length} days.`;
      }
    }

    const json = JSON.stringify(result);
    setCached(result.source ? backupKey : cacheKey, json);
    return json;
  },
  {
    name: "get_weather_forecast",
    description:
      "Get the daily weather forecast (up to 16 days) for a city: conditions, min/max temperature (°C), " +
      "rain probability and wind. Use it whenever the user asks about weather, and ALWAYS before giving " +
      "outfit/packing advice so the advice is based on real forecast data.",
    schema: z.object({
      city: z.string().describe("City name, e.g. 'Bangkok' or 'Cox's Bazar'"),
      days: z.number().optional().describe("Number of forecast days (1-16, default 7)"),
    }),
  }
);

module.exports = { getWeather, geocode };
