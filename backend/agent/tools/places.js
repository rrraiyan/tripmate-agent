/**
 * Places Tool — Geoapify Places API (free tier: 3,000 requests/day, no
 * credit card required — https://myprojects.geoapify.com).
 *
 * WHY NOT A RAPIDAPI RESTAURANT LISTING: RapidAPI's restaurant/POI options
 * (Yelp scrapers, Google-Maps scrapers, etc.) are unofficial, usually cap
 * out at a few hundred requests/month on the free tier, and their ToS
 * standing is shakier than a vendor's own official free plan. Geoapify runs
 * its own Places API directly (built on OpenStreetMap data), gives 3,000
 * free requests/day — roughly 90,000/month, an order of magnitude more
 * headroom than the RapidAPI alternatives — and needs its own API key
 * (GEOAPIFY_API_KEY), not a RapidAPI subscription. It's the more reliable
 * choice for the thing this product actually needs every single day:
 * "what restaurants/attractions are near this city".
 *
 * Reuses weather.js's geocode() so city -> lat/lon resolution doesn't burn
 * a second lookup against a different provider.
 *
 * FALLBACK: if GEOAPIFY_API_KEY is missing or the call fails, returns
 * { ok: false, reason } — agent.js falls back to search_travel_info
 * ('attractions'/'food' categories via Tavily) same as every other tool
 * failure in this codebase.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { fetchWithRetry } = require("./_retry");
const { geocode } = require("./weather");
const { getCached, setCached } = require("../../store/cache");

const CATEGORY_MAP = {
  restaurants: "catering.restaurant,catering.fast_food",
  cafes: "catering.cafe",
  attractions: "tourism.attraction,tourism.sights,entertainment",
  nightlife: "catering.bar,catering.pub,entertainment.nightclub",
};

const PLACES_CACHE_TTL_HOURS = 24 * 7; // POI listings barely change week to week

async function geoapifyPlaces({ lat, lon, categories, radiusMeters, limit }) {
  const apiKey = process.env.GEOAPIFY_API_KEY;
  if (!apiKey) {
    return { ok: false, reason: "GEOAPIFY_API_KEY not configured" };
  }

  const key = `places:${categories}:${lat.toFixed(3)}:${lon.toFixed(3)}:${radiusMeters}`;
  const cached = getCached(key, PLACES_CACHE_TTL_HOURS);
  if (cached) return { ok: true, data: cached, fromCache: true };

  const url = new URL("https://api.geoapify.com/v2/places");
  url.searchParams.set("categories", categories);
  url.searchParams.set("filter", `circle:${lon},${lat},${radiusMeters}`);
  url.searchParams.set("bias", `proximity:${lon},${lat}`);
  url.searchParams.set("limit", String(limit || 15));
  url.searchParams.set("apiKey", apiKey);

  const res = await fetchWithRetry(url.toString());
  if (res.status === 401) {
    return { ok: false, reason: "Geoapify authentication failed — check GEOAPIFY_API_KEY" };
  }
  if (res.status === 429) {
    return { ok: false, reason: "Geoapify daily free-tier quota exhausted" };
  }
  if (!res.ok) {
    return { ok: false, reason: `Geoapify returned HTTP ${res.status}` };
  }
  const json = await res.json();
  const features = json.features || [];
  setCached(key, features);
  return { ok: true, data: features, fromCache: false };
}

function summarizePlace(f) {
  const p = f.properties || {};
  return {
    name: p.name || "Unnamed place",
    address: p.formatted || null,
    category: (p.categories || [])[0] || null,
    lat: p.lat,
    lon: p.lon,
    opening_hours: p.opening_hours || null,
    website: p.website || null,
    phone: p.contact ? p.contact.phone : null,
    distance_meters: p.distance || null,
  };
}

const findPlaces = tool(
  async ({ city, type, radius_km }) => {
    const categories = CATEGORY_MAP[type];
    if (!categories) {
      return JSON.stringify({ ok: false, reason: `Unknown type "${type}"` });
    }

    const place = await geocode(city);
    if (!place) {
      return JSON.stringify({
        ok: false,
        reason: `Could not find a city called "${city}". Ask the user to check the spelling.`,
      });
    }

    const result = await geoapifyPlaces({
      lat: place.lat,
      lon: place.lon,
      categories,
      radiusMeters: Math.round((radius_km || 8) * 1000),
      limit: 15,
    });
    if (!result.ok) {
      return JSON.stringify({
        ok: false,
        reason: result.reason,
        fallback_instruction: "Use search_travel_info instead for this category and tell the user this came from web search, not live place data.",
      });
    }

    const places = result.data.map(summarizePlace).filter((p) => p.name !== "Unnamed place");
    return JSON.stringify({
      ok: true,
      from_cache: result.fromCache,
      city: `${place.name}, ${place.country}`,
      type,
      count: places.length,
      places,
      note:
        "This is real point-of-interest data (name, address, coordinates, hours where available) from OpenStreetMap via " +
        "Geoapify — not curated 'best of' rankings or reviews. Pair with search_travel_info if the user wants opinionated " +
        "recommendations or review scores, and always cite this as map/directory data, not editorial reviews.",
    });
  },
  {
    name: "find_places",
    description:
      "Find real restaurants, cafes, attractions, or nightlife spots near a city with actual addresses and coordinates " +
      "(from OpenStreetMap map data) — use this for 'where can I eat' / 'what's nearby' / 'things to do near X' when the " +
      "user wants concrete, mappable options rather than editorial 'best restaurants' articles (use search_travel_info " +
      "for the latter, or combine both). Types: 'restaurants', 'cafes', 'attractions', 'nightlife'.",
    schema: z.object({
      city: z.string().describe("City name, e.g. 'Bangkok'"),
      type: z.enum(["restaurants", "cafes", "attractions", "nightlife"]),
      radius_km: z.number().optional().describe("Search radius in km from the city center (default 8)"),
    }),
  }
);

module.exports = { findPlaces };
