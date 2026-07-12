/**
 * Flight Search Tool — Sky Scrapper API (RapidAPI), an unofficial but
 * actively-maintained Skyscanner data feed (host: sky-scrapper.p.rapidapi.com).
 *
 * WHY THIS ONE: Skyscanner's own partner API is closed to approved travel
 * agencies only — there is no self-serve free key. Sky Scrapper is the
 * practical free alternative: same live fare data, no partner agreement,
 * free BASIC tier (~100 requests/month at the time of writing — RapidAPI
 * plan limits can change, so treat this as approximate and check your
 * dashboard). Because that quota is small, this module leans hard on
 * caching (see cache.js) and always resolves airports with searchAirport
 * before calling searchFlights, since Skyscanner's internal "sky IDs"
 * (e.g. "LOND") are NOT IATA codes and guessing them wrong wastes a call.
 *
 * HONEST CAVEAT (surfaced to the user in chat, not hidden): this is an
 * unofficial, third-party-maintained feed scraping Skyscanner's own public
 * search results, not an official Skyscanner/airline partnership. Treat
 * prices as indicative, always tell the user to verify on the airline's or
 * an OTA's site before paying, and never present a price as guaranteed.
 *
 * FALLBACK: if RAPIDAPI_KEY is missing, the free quota is exhausted, or the
 * call fails for any reason, this returns { ok: false, reason } and
 * agent.js is instructed to say so honestly and fall back to general
 * knowledge / a plain Skyscanner search link — never to invent a price.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { fetchWithRetry } = require("./_retry");
const { getCached, setCached } = require("../../store/cache");

const HOST = "sky-scrapper.p.rapidapi.com";
const AIRPORT_CACHE_TTL_HOURS = 24 * 30; // airport IDs are effectively static
const FLIGHT_CACHE_TTL_HOURS = 6; // fares move; keep this short relative to the airport cache

function headers() {
  return {
    "X-RapidAPI-Key": process.env.RAPIDAPI_KEY,
    "X-RapidAPI-Host": HOST,
  };
}

async function resolveAirport(query) {
  const key = `flights:airport:${query.toLowerCase().trim()}`;
  const cached = getCached(key, AIRPORT_CACHE_TTL_HOURS);
  if (cached) return { ok: true, data: cached, fromCache: true };

  const url = new URL(`https://${HOST}/api/v1/flights/searchAirport`);
  url.searchParams.set("query", query);
  url.searchParams.set("locale", "en-US");

  const res = await fetchWithRetry(url.toString(), { headers: headers() }, { retries: 1 });
  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "RapidAPI authentication failed — check RAPIDAPI_KEY" };
  }
  if (res.status === 429) {
    return { ok: false, reason: "Sky Scrapper free-tier quota likely exhausted for this month" };
  }
  if (!res.ok) {
    return { ok: false, reason: `Sky Scrapper searchAirport returned HTTP ${res.status}` };
  }
  const json = await res.json();
  const first = json && json.data && json.data[0];
  if (!first) {
    return { ok: false, reason: `No airport/city match found for "${query}"` };
  }
  const resolved = {
    skyId: first.skyId || (first.navigation && first.navigation.relevantFlightParams && first.navigation.relevantFlightParams.skyId),
    entityId: first.entityId || (first.navigation && first.navigation.entityId),
    name: first.presentation ? first.presentation.title : first.name,
  };
  if (!resolved.skyId || !resolved.entityId) {
    return { ok: false, reason: `Sky Scrapper returned an unexpected shape for "${query}" — see console for raw response`, raw: first };
  }
  setCached(key, resolved);
  return { ok: true, data: resolved, fromCache: false };
}

async function searchFlights({ originSkyId, originEntityId, destinationSkyId, destinationEntityId, date, returnDate, adults, currency }) {
  const key = `flights:search:${originSkyId}:${destinationSkyId}:${date}:${returnDate || "oneway"}:${adults}`;
  const cached = getCached(key, FLIGHT_CACHE_TTL_HOURS);
  if (cached) return { ok: true, data: cached, fromCache: true };

  const url = new URL(`https://${HOST}/api/v1/flights/searchFlights`);
  url.searchParams.set("originSkyId", originSkyId);
  url.searchParams.set("destinationSkyId", destinationSkyId);
  url.searchParams.set("originEntityId", originEntityId);
  url.searchParams.set("destinationEntityId", destinationEntityId);
  url.searchParams.set("date", date);
  if (returnDate) url.searchParams.set("returnDate", returnDate);
  url.searchParams.set("adults", String(adults || 1));
  url.searchParams.set("currency", currency || "USD");
  url.searchParams.set("market", "en-US");
  url.searchParams.set("countryCode", "US");

  const res = await fetchWithRetry(url.toString(), { headers: headers() }, { retries: 1 });
  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "RapidAPI authentication failed — check RAPIDAPI_KEY" };
  }
  if (res.status === 429) {
    return { ok: false, reason: "Sky Scrapper free-tier quota likely exhausted for this month" };
  }
  if (!res.ok) {
    return { ok: false, reason: `Sky Scrapper searchFlights returned HTTP ${res.status}` };
  }
  const json = await res.json();
  const itineraries = (json && json.data && json.data.itineraries) || [];
  setCached(key, itineraries);
  return { ok: true, data: itineraries, fromCache: false };
}

function summarizeItinerary(it) {
  const leg = it.legs && it.legs[0];
  return {
    price: it.price ? it.price.formatted : null,
    price_raw: it.price ? it.price.raw : null,
    stops: leg ? leg.stopCount : null,
    duration_minutes: leg ? leg.durationInMinutes : null,
    departure: leg ? leg.departure : null,
    arrival: leg ? leg.arrival : null,
    origin: leg && leg.origin ? leg.origin.name : null,
    destination: leg && leg.destination ? leg.destination.name : null,
    airline: leg && leg.carriers && leg.carriers.marketing && leg.carriers.marketing[0]
      ? leg.carriers.marketing[0].name
      : null,
  };
}

const findFlights = tool(
  async ({ origin_city, destination_city, departure_date, return_date, adults, currency }) => {
    if (!process.env.RAPIDAPI_KEY) {
      return JSON.stringify({
        ok: false,
        reason: "RAPIDAPI_KEY not configured — flight search is unavailable. Tell the user you can't fetch live fares right now.",
      });
    }

    const [originRes, destRes] = await Promise.all([
      resolveAirport(origin_city),
      resolveAirport(destination_city),
    ]);
    if (!originRes.ok || !destRes.ok) {
      return JSON.stringify({
        ok: false,
        reason: !originRes.ok
          ? `Could not resolve origin "${origin_city}": ${originRes.reason}`
          : `Could not resolve destination "${destination_city}": ${destRes.reason}`,
      });
    }

    const flightsRes = await searchFlights({
      originSkyId: originRes.data.skyId,
      originEntityId: originRes.data.entityId,
      destinationSkyId: destRes.data.skyId,
      destinationEntityId: destRes.data.entityId,
      date: departure_date,
      returnDate: return_date,
      adults: adults || 1,
      currency: currency || "USD",
    });
    if (!flightsRes.ok) {
      return JSON.stringify({ ok: false, reason: flightsRes.reason });
    }

    const top = flightsRes.data.slice(0, 5).map(summarizeItinerary);
    return JSON.stringify({
      ok: true,
      from_cache: flightsRes.fromCache,
      origin: originRes.data.name,
      destination: destRes.data.name,
      departure_date,
      return_date: return_date || null,
      currency: currency || "USD",
      top_options: top,
      note:
        "Prices come from an unofficial Skyscanner data feed (Sky Scrapper on RapidAPI) — indicative, not guaranteed. " +
        "Tell the user to confirm the exact fare on the airline's site or an OTA (e.g. Skyscanner, Google Flights) before booking, since fares and availability change constantly.",
      booking_link: `https://www.skyscanner.net/transport/flights/${originRes.data.skyId}/${destRes.data.skyId}/${(departure_date || "").replace(/-/g, "")}${return_date ? "/" + return_date.replace(/-/g, "") : ""}/`,
    });
  },
  {
    name: "find_flights",
    description:
      "Search live (indicative) flight fares and schedules between two cities via an unofficial Skyscanner data feed. " +
      "Requires origin city, destination city, and a departure date (YYYY-MM-DD). Use for 'how much are flights' or " +
      "'find me flights' questions. Free-tier quota is small (~100/month) — only call this once per unique route/date " +
      "the user actually asks about, don't speculatively re-run it. If it returns ok:false, tell the user honestly and " +
      "suggest checking Skyscanner or Google Flights directly instead of guessing a price.",
    schema: z.object({
      origin_city: z.string().describe("Departure city, e.g. 'Dhaka' or 'London'"),
      destination_city: z.string().describe("Arrival city, e.g. 'Bangkok'"),
      departure_date: z.string().describe("Departure date, format YYYY-MM-DD"),
      return_date: z.string().optional().describe("Return date, format YYYY-MM-DD, omit for one-way"),
      adults: z.number().optional().describe("Number of adult passengers (default 1)"),
      currency: z.string().optional().describe("3-letter currency code, e.g. 'USD', 'BDT' (default USD)"),
    }),
  }
);

module.exports = { findFlights };
