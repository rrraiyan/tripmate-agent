/**
 * visaRapidApi.js — baseline visa-rule lookup via the Travel Buddy "Visa
 * Requirement" API on RapidAPI (https://rapidapi.com/TravelBuddyAI/api/visa-requirement).
 *
 * WHY THIS EXISTS: visa.js's baseline layer previously came only from
 * visaDataset.js, a JSON file snapshotted from a GitHub dataset and
 * refreshed by hand. This module replaces that snapshot with a live,
 * daily-updated feed, and — unlike the flat "status + days" the old
 * dataset gave us — returns richer structured data the frontend can use
 * directly: primary/secondary visa category, stay duration, mandatory
 * pre-arrival registration (e-Arrival etc.), passport-validity rules, and
 * real embassy/eVisa links.
 *
 * THIS DOES NOT REPLACE THE RECENT-EXCEPTIONS SEARCH IN visa.js. Travel
 * Buddy's data is a curated, daily-refreshed dataset — much better than a
 * static file, but still not the same thing as scanning breaking news for
 * a narrow, nationality-specific restriction announced last week (the
 * exact Cambodia/Bangladesh case documented in visa.js and the README).
 * Its own `exception_rule` field is for CONDITIONAL exceptions (e.g. "waived
 * if you hold a US visa"), not recency-driven ones. So the three-layer
 * design in visa.js stays: this module now powers layer 1 (baseline) and
 * enriches layer 3 (practical details/links); the Tavily news search in
 * visa.js remains layer 2 and is still checked first by the agent.
 *
 * FREE TIER: ~120-200 requests/month. To stretch that, results are cached
 * to disk (see cache.js) for CACHE_TTL_HOURS — visa category rules don't
 * change day to day, so a 48h cache turns "1 API call per question" into
 * roughly "1 call per unique passport/destination pair per 2 days".
 *
 * Requires RAPIDAPI_KEY in .env. If it's not set, or the call fails/quota
 * is exhausted, getRapidApiVisaData() returns { ok: false, ... } and
 * visa.js falls back to the old dataset — this integration is additive,
 * never a hard dependency.
 */

const { fetchWithRetry } = require("./_retry");
const { resolveCountryCode } = require("./visaDataset");
const { getCached, setCached } = require("../../store/cache");

const RAPIDAPI_HOST = "visa-requirement.p.rapidapi.com";
const CACHE_TTL_HOURS = 48;

function cacheKey(passportCode, destCode) {
  return `visa:${passportCode}:${destCode}`;
}

async function getRapidApiVisaData(passportCountry, destinationCountry) {
  const apiKey = process.env.RAPIDAPI_KEY;
  if (!apiKey) {
    return { ok: false, reason: "RAPIDAPI_KEY not configured" };
  }

  const passportCode = resolveCountryCode(passportCountry);
  const destCode = resolveCountryCode(destinationCountry);
  if (!passportCode || !destCode) {
    return { ok: false, reason: "Could not resolve one or both countries to an ISO code" };
  }

  const key = cacheKey(passportCode, destCode);
  const cached = getCached(key, CACHE_TTL_HOURS);
  if (cached) {
    return { ok: true, data: cached, fromCache: true };
  }

  try {
    const res = await fetchWithRetry(
      `https://${RAPIDAPI_HOST}/v2/visa/check`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-RapidAPI-Key": apiKey,
          "X-RapidAPI-Host": RAPIDAPI_HOST,
        },
        body: JSON.stringify({ passport: passportCode, destination: destCode }),
      },
      { retries: 1 } // this is a paid-quota API — don't burn requests retrying hard
    );

    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: "RapidAPI authentication failed — check RAPIDAPI_KEY" };
    }
    if (res.status === 429) {
      return { ok: false, reason: "RapidAPI monthly free-tier quota likely exhausted" };
    }
    if (!res.ok) {
      return { ok: false, reason: `RapidAPI returned HTTP ${res.status}` };
    }

    const json = await res.json();
    const data = json && json.data;
    if (!data) {
      return { ok: false, reason: "RapidAPI response missing 'data'" };
    }

    setCached(key, data);
    return { ok: true, data, fromCache: false };
  } catch (err) {
    return { ok: false, reason: `RapidAPI request failed: ${err.message}` };
  }
}

// Reshapes the raw RapidAPI response into the same flat shape visa.js's
// baseline_general_policy already used (status/visa_free_days/source), so
// swapping the data source doesn't ripple through the rest of the tool —
// plus a few extra fields (links, registration) the old dataset never had.
function toBaselineShape(data) {
  const primary = data.visa_rules && data.visa_rules.primary_rule;
  const secondary = data.visa_rules && data.visa_rules.secondary_rule;
  const durationDays = (primary && primary.duration) || (secondary && secondary.duration) || null;

  return {
    status: primary ? primary.name : "unknown",
    secondary_option: secondary ? secondary.name : null,
    visa_free_days: durationDays,
    conditional_exception: (data.visa_rules && data.visa_rules.exception_rule) || null,
    mandatory_pre_arrival_registration: data.mandatory_registration || null,
    passport_validity_required: data.destination ? data.destination.passport_validity : null,
    embassy_url: data.destination ? data.destination.embassy_url : null,
    source: "Travel Buddy Visa Requirements API (RapidAPI), updated daily",
  };
}

module.exports = { getRapidApiVisaData, toBaselineShape };
