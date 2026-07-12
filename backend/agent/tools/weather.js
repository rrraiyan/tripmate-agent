/**
 * Weather Tool — Open-Meteo (100% free, no API key required)
 *
 * Two-step: geocode the city name -> fetch a daily forecast.
 * The agent uses this both for the weather report AND to reason
 * about outfit recommendations (that reasoning happens in the LLM,
 * not here — this tool only returns facts).
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { fetchWithRetry } = require("./_retry");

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
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`;
  const res = await fetchWithRetry(url);
  if (!res.ok) throw new Error(`Geocoding service returned HTTP ${res.status}`);
  const data = await res.json();
  if (!data.results || data.results.length === 0) return null;
  const r = data.results[0];
  return { name: r.name, country: r.country, lat: r.latitude, lon: r.longitude };
}

const getWeather = tool(
  async ({ city, days }) => {
    const numDays = Math.min(Math.max(days || 7, 1), 16);
    const place = await geocode(city);
    if (!place) {
      return JSON.stringify({
        error: `Could not find a city called "${city}". Ask the user to check the spelling or provide a nearby major city.`,
      });
    }

    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max` +
      `&forecast_days=${numDays}&timezone=auto`;
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`Weather service returned HTTP ${res.status}`);
    const data = await res.json();

    const forecast = data.daily.time.map((date, i) => ({
      date,
      condition: WEATHER_CODES[data.daily.weather_code[i]] || "unknown",
      max_c: data.daily.temperature_2m_max[i],
      min_c: data.daily.temperature_2m_min[i],
      rain_chance_pct: data.daily.precipitation_probability_max[i],
      max_wind_kmh: data.daily.wind_speed_10m_max[i],
    }));

    return JSON.stringify({
      location: `${place.name}, ${place.country}`,
      forecast_days: numDays,
      forecast,
    });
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
