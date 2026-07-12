/**
 * Hotel Search Tool — "Booking.com" API on RapidAPI (host:
 * booking-com15.p.rapidapi.com, listed under DataCrawler).
 *
 * WHY THIS ONE: Booking.com's own API is partner-gated (weeks-long business
 * review). This RapidAPI listing is the practical free alternative — same
 * two-step pattern as most travel APIs: searchDestination to resolve a
 * dest_id, then searchHotels for live availability/pricing. Free tier is
 * small (reported anywhere from ~100 to 500 requests/month depending on
 * when you read the docs — RapidAPI listings change their limits without
 * much notice, so check your own dashboard after subscribing rather than
 * trusting any single blog post, including this comment).
 *
 * HONEST CAVEAT (surfaced to the user, not hidden): this is an unofficial,
 * third-party-maintained feed, not a direct Booking.com partnership. Prices
 * and availability are indicative snapshots, not a live booking guarantee —
 * always send the user to the actual Booking.com link to confirm and pay.
 *
 * FALLBACK: same contract as visaRapidApi.js and flights.js — if the key is
 * missing, the quota's exhausted, or the call fails, this returns
 * { ok: false, reason } and the agent is told to say so honestly.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { fetchWithRetry } = require("./_retry");
const { getCached, setCached } = require("../../store/cache");

const HOST = "booking-com15.p.rapidapi.com";
const DEST_CACHE_TTL_HOURS = 24 * 30; // destination IDs are effectively static
const HOTEL_CACHE_TTL_HOURS = 24; // room prices move day to day but not hour to hour

function headers() {
  return {
    "X-RapidAPI-Key": process.env.RAPIDAPI_KEY,
    "X-RapidAPI-Host": HOST,
  };
}

async function resolveDestination(city) {
  const key = `hotels:dest:${city.toLowerCase().trim()}`;
  const cached = getCached(key, DEST_CACHE_TTL_HOURS);
  if (cached) return { ok: true, data: cached, fromCache: true };

  const url = new URL(`https://${HOST}/api/v1/hotels/searchDestination`);
  url.searchParams.set("query", city);

  const res = await fetchWithRetry(url.toString(), { headers: headers() }, { retries: 1 });
  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "RapidAPI authentication failed — check RAPIDAPI_KEY" };
  }
  if (res.status === 429) {
    return { ok: false, reason: "Booking.com API free-tier quota likely exhausted for this month" };
  }
  if (!res.ok) {
    return { ok: false, reason: `searchDestination returned HTTP ${res.status}` };
  }
  const json = await res.json();
  const first = json && json.data && json.data[0];
  if (!first || !first.dest_id) {
    return { ok: false, reason: `No destination match found for "${city}"` };
  }
  const resolved = { dest_id: first.dest_id, search_type: first.search_type || "city", label: first.label || first.name };
  setCached(key, resolved);
  return { ok: true, data: resolved, fromCache: false };
}

async function searchHotels({ dest_id, search_type, checkin, checkout, adults, roomQty, currency }) {
  const key = `hotels:search:${dest_id}:${checkin}:${checkout}:${adults}:${roomQty}:${currency}`;
  const cached = getCached(key, HOTEL_CACHE_TTL_HOURS);
  if (cached) return { ok: true, data: cached, fromCache: true };

  const url = new URL(`https://${HOST}/api/v1/hotels/searchHotels`);
  url.searchParams.set("dest_id", dest_id);
  url.searchParams.set("search_type", search_type || "city");
  url.searchParams.set("arrival_date", checkin);
  url.searchParams.set("departure_date", checkout);
  url.searchParams.set("adults", String(adults || 2));
  url.searchParams.set("room_qty", String(roomQty || 1));
  url.searchParams.set("currency_code", currency || "USD");
  url.searchParams.set("languagecode", "en-us");

  const res = await fetchWithRetry(url.toString(), { headers: headers() }, { retries: 1 });
  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "RapidAPI authentication failed — check RAPIDAPI_KEY" };
  }
  if (res.status === 429) {
    return { ok: false, reason: "Booking.com API free-tier quota likely exhausted for this month" };
  }
  if (!res.ok) {
    return { ok: false, reason: `searchHotels returned HTTP ${res.status}` };
  }
  const json = await res.json();
  const hotels = (json && json.data && json.data.hotels) || [];
  setCached(key, hotels);
  return { ok: true, data: hotels, fromCache: false };
}

function summarizeHotel(h) {
  const p = h.property || {};
  const price = h.priceBreakdown && h.priceBreakdown.grossPrice;
  return {
    name: p.name || null,
    stars: p.propertyClass || null,
    review_score: p.reviewScore || null,
    review_word: p.reviewScoreWord || null,
    review_count: p.reviewCount || null,
    total_price: price ? `${price.value} ${price.currency}` : null,
    hotel_id: h.hotel_id || null,
  };
}

const findHotels = tool(
  async ({ city, checkin_date, checkout_date, adults, room_qty, currency }) => {
    if (!process.env.RAPIDAPI_KEY) {
      return JSON.stringify({
        ok: false,
        reason: "RAPIDAPI_KEY not configured — live hotel search is unavailable. Fall back to search_travel_info's 'hotels' category instead.",
      });
    }

    const destRes = await resolveDestination(city);
    if (!destRes.ok) {
      return JSON.stringify({ ok: false, reason: `Could not resolve "${city}": ${destRes.reason}` });
    }

    const hotelsRes = await searchHotels({
      dest_id: destRes.data.dest_id,
      search_type: destRes.data.search_type,
      checkin: checkin_date,
      checkout: checkout_date,
      adults: adults || 2,
      roomQty: room_qty || 1,
      currency: currency || "USD",
    });
    if (!hotelsRes.ok) {
      return JSON.stringify({ ok: false, reason: hotelsRes.reason });
    }

    // Sort by review score (desc) so the top of the list is genuinely
    // "recommendable", not just whatever order the API returned.
    const sorted = [...hotelsRes.data].sort((a, b) => {
      const scoreA = (a.property && a.property.reviewScore) || 0;
      const scoreB = (b.property && b.property.reviewScore) || 0;
      return scoreB - scoreA;
    });
    const top = sorted.slice(0, 6).map(summarizeHotel);

    return JSON.stringify({
      ok: true,
      from_cache: hotelsRes.fromCache,
      destination: destRes.data.label,
      checkin_date,
      checkout_date,
      currency: currency || "USD",
      top_options: top,
      note:
        "Prices/availability come from an unofficial Booking.com data feed (RapidAPI) — treat as an indicative snapshot, " +
        "not a live guarantee. Tell the user to confirm the exact price and book directly on Booking.com.",
      booking_link: `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(city)}&checkin=${checkin_date}&checkout=${checkout_date}&group_adults=${adults || 2}&no_rooms=${room_qty || 1}`,
    });
  },
  {
    name: "find_hotels",
    description:
      "Search live (indicative) hotel availability, prices, and review scores for a city via an unofficial Booking.com " +
      "data feed. Requires city, check-in date, and check-out date (YYYY-MM-DD). Use for 'find me a hotel' / 'where should " +
      "I stay' questions. Free-tier quota is small — only call once per unique city/date-range the user actually asks " +
      "about. If it returns ok:false, fall back to search_travel_info's 'hotels' category and tell the user honestly.",
    schema: z.object({
      city: z.string().describe("Destination city, e.g. 'Bangkok'"),
      checkin_date: z.string().describe("Check-in date, format YYYY-MM-DD"),
      checkout_date: z.string().describe("Check-out date, format YYYY-MM-DD"),
      adults: z.number().optional().describe("Number of adult guests (default 2)"),
      room_qty: z.number().optional().describe("Number of rooms (default 1)"),
      currency: z.string().optional().describe("3-letter currency code, e.g. 'USD', 'BDT' (default USD)"),
    }),
  }
);

module.exports = { findHotels };
