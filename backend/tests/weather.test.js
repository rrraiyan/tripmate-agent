// Offline tests for the weather tool: fetch is replaced with canned
// responses, and the disk cache with an in-memory one, so no network
// access or API key is needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

// Swap the disk-backed cache for an in-memory Map before weather.js loads it.
const memory = new Map();
const cachePath = require.resolve(path.join(__dirname, "..", "store", "cache"));
const fakeCache = new Module(cachePath);
fakeCache.filename = cachePath;
fakeCache.loaded = true;
fakeCache.exports = {
  getCached: (key) => (memory.has(key) ? memory.get(key) : null),
  setCached: (key, value) => memory.set(key, value),
};
require.cache[cachePath] = fakeCache;

const { getWeather } = require("../agent/tools/weather");

const GEOCODE = {
  results: [{ name: "Bangkok", country: "Thailand", latitude: 13.75, longitude: 100.5 }],
};
const OPEN_METEO = {
  daily: {
    time: ["2026-12-24", "2026-12-25"],
    weather_code: [1, 61],
    temperature_2m_max: [32.1, 31.4],
    temperature_2m_min: [24.0, 23.5],
    precipitation_probability_max: [10, 60],
    wind_speed_10m_max: [12.3, 15.8],
  },
};
const hour = (time, rain, wind, desc) => ({
  time,
  chanceofrain: String(rain),
  windspeedKmph: String(wind),
  weatherDesc: [{ value: desc }],
});
const WTTR = {
  nearest_area: [{ areaName: [{ value: "Bangkok" }], country: [{ value: "Thailand" }] }],
  weather: [
    {
      date: "2026-12-24",
      maxtempC: "33",
      mintempC: "25",
      hourly: [hour("0", 0, 8, "Clear "), hour("1200", 20, 14, "Partly Cloudy "), hour("2100", 5, 10, "Clear ")],
    },
    {
      date: "2026-12-25",
      maxtempC: "32",
      mintempC: "24",
      hourly: [hour("0", 10, 9, "Cloudy "), hour("1200", 70, 18, "Patchy rain nearby "), hour("2100", 40, 11, "Cloudy ")],
    },
    {
      date: "2026-12-26",
      maxtempC: "31",
      mintempC: "24",
      hourly: [hour("0", 0, 7, "Clear "), hour("1200", 0, 12, "Sunny "), hour("2100", 0, 9, "Clear ")],
    },
  ],
};

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
let calls = [];
function mockFetch(routes) {
  calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    for (const [prefix, reply] of routes) {
      if (String(url).startsWith(prefix)) return typeof reply === "function" ? reply() : reply;
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}
const realFetch = global.fetch;
const realWarn = console.warn;
test.beforeEach(() => {
  memory.clear();
  console.warn = () => {};
});
test.afterEach(() => {
  global.fetch = realFetch;
  console.warn = realWarn;
});

test("returns the Open-Meteo forecast in the documented shape", async () => {
  mockFetch([
    ["https://geocoding-api.open-meteo.com/", json(200, GEOCODE)],
    ["https://api.open-meteo.com/", json(200, OPEN_METEO)],
  ]);
  const out = JSON.parse(await getWeather.invoke({ city: "Bangkok", days: 2 }));
  assert.equal(out.location, "Bangkok, Thailand");
  assert.equal(out.forecast_days, 2);
  assert.equal(out.source, undefined);
  assert.deepEqual(out.forecast[1], {
    date: "2026-12-25",
    condition: "light rain",
    max_c: 31.4,
    min_c: 23.5,
    rain_chance_pct: 60,
    max_wind_kmh: 15.8,
  });
});

test("a repeat question within the hour is answered from the cache", async () => {
  mockFetch([
    ["https://geocoding-api.open-meteo.com/", json(200, GEOCODE)],
    ["https://api.open-meteo.com/", json(200, OPEN_METEO)],
  ]);
  const first = await getWeather.invoke({ city: "Bangkok", days: 2 });
  const before = calls.length;
  const second = await getWeather.invoke({ city: " bangkok ", days: 2 });
  assert.equal(second, first);
  assert.equal(calls.length, before);
});

test("falls back to wttr.in when Open-Meteo refuses", async () => {
  mockFetch([
    ["https://geocoding-api.open-meteo.com/", json(200, GEOCODE)],
    ["https://api.open-meteo.com/", json(429, { error: true, reason: "Daily API request limit exceeded." })],
    ["https://wttr.in/", json(200, WTTR)],
  ]);
  const out = JSON.parse(await getWeather.invoke({ city: "Bangkok", days: 5 }));
  assert.equal(out.source, "wttr.in");
  assert.equal(out.location, "Bangkok, Thailand");
  assert.equal(out.forecast_days, 3);
  assert.match(out.note, /next 3 days/);
  assert.deepEqual(out.forecast[1], {
    date: "2026-12-25",
    condition: "patchy rain nearby",
    max_c: 32,
    min_c: 24,
    rain_chance_pct: 70,
    max_wind_kmh: 18,
  });
  // The city was already found, so the backup is asked for the same coordinates.
  assert.ok(calls.some((u) => u.startsWith(`https://wttr.in/${encodeURIComponent("13.75,100.5")}?format=j1`)));
});

test("a backup answer is cached for 15 minutes, not the full hour", async () => {
  mockFetch([
    ["https://geocoding-api.open-meteo.com/", json(200, GEOCODE)],
    ["https://api.open-meteo.com/", json(429, {})],
    ["https://wttr.in/", json(200, WTTR)],
  ]);
  await getWeather.invoke({ city: "Bangkok", days: 2 });
  const [key, value] = [...memory.entries()].find(([k]) => k.startsWith("weather:forecast-backup:"));
  assert.equal(key, "weather:forecast-backup:bangkok:2");
  assert.equal(JSON.parse(value).source, "wttr.in");
  assert.ok(![...memory.keys()].includes("weather:forecast:bangkok:2"));
});

test("the backup is trimmed to the days asked for", async () => {
  mockFetch([
    ["https://geocoding-api.open-meteo.com/", json(503, {})],
    ["https://wttr.in/", json(200, WTTR)],
  ]);
  const out = JSON.parse(await getWeather.invoke({ city: "Bangkok", days: 2 }));
  assert.equal(out.forecast_days, 2);
  assert.equal(out.forecast.length, 2);
  assert.equal(out.note, undefined);
  // Without a geocode result the backup is asked by city name.
  assert.ok(calls.some((u) => u.startsWith("https://wttr.in/Bangkok?format=j1")));
});

test("an unknown city still gets the spelling hint, with no backup call", async () => {
  mockFetch([["https://geocoding-api.open-meteo.com/", json(200, { results: [] })]]);
  const out = JSON.parse(await getWeather.invoke({ city: "Xqzzv", days: 2 }));
  assert.match(out.error, /Could not find a city called "Xqzzv"/);
  assert.equal(calls.length, 1);
});

test("when both services fail, the original error is raised", async () => {
  mockFetch([
    ["https://geocoding-api.open-meteo.com/", json(200, GEOCODE)],
    ["https://api.open-meteo.com/", json(400, {})],
    ["https://wttr.in/", json(503, {})],
  ]);
  await assert.rejects(getWeather.invoke({ city: "Bangkok", days: 2 }), /Weather service returned HTTP 400/);
});
