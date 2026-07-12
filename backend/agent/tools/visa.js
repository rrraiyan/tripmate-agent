/**
 * Visa Requirements Tool.
 *
 * THREE-layer design (revised after a real gap found in testing: Cambodia's
 * general policy is "visa on arrival for any nationality" — true, and what
 * the dataset and most sources say — but a March 2026 notice specifically
 * restricted Bangladeshi nationals. Neither a periodically-snapshotted
 * dataset nor a generic search query reliably surfaces this class of
 * change: narrow, recent, nationality-targeted carve-outs get drowned out
 * by older, well-established generic pages that still describe the general
 * policy. So "trust the dataset confidently" alone isn't enough.):
 *
 *   1. BASELINE: deterministic lookup (visaDataset.js) — the general,
 *      default policy for this passport/destination pair. Correct far more
 *      often than not, but can be overridden by layer 2.
 *   2. RECENT EXCEPTIONS CHECK (the actual fix): a SEPARATE, dedicated
 *      search specifically hunting for suspensions/restrictions/notices
 *      targeting this exact nationality — phrased to surface narrow recent
 *      news/embassy notices, not generic "how to get a visa" pages. If this
 *      finds something, it OVERRIDES the baseline — a recent nationality-
 *      specific notice is more likely correct than a general default that
 *      hasn't accounted for it yet.
 *   3. SUPPLEMENTARY: general practical-detail search (fees, documents,
 *      process) — same as before, never authoritative on the category.
 *
 * If the dataset lookup can't resolve one of the countries, falls back to
 * search-only for the baseline too, same as before.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { tavilySearch } = require("./search");
const { lookupVisaCategory } = require("./visaDataset");
const { getRapidApiVisaData, toBaselineShape } = require("./visaRapidApi");

// Rough heuristic for "this looks like an official government/embassy site".
function looksOfficial(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.includes("embassy") ||
      host.includes("consulate") ||
      /\.gov(\.[a-z]{2,3})?$/.test(host) ||
      /\.go\.[a-z]{2,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

async function safeSearch(query, maxResults, options) {
  try {
    const data = await tavilySearch(query, maxResults, options);
    const sources = (data.results || []).map((r) => ({
      title: r.title,
      snippet: (r.content || "").slice(0, 350),
      url: r.url,
      isOfficial: looksOfficial(r.url),
      publishedDate: r.published_date || null,
    }));
    return { ok: true, sources };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Merge results from several parallel safeSearch() calls into one, deduping
// by URL. If every call failed, surface that as a single error string.
function mergeSearchResults(results) {
  const succeeded = results.filter((r) => r.ok);
  if (succeeded.length === 0) {
    return { ok: false, error: results.map((r) => r.error).join("; ") };
  }
  const seen = new Set();
  const merged = [];
  for (const r of succeeded) {
    for (const s of r.sources) {
      if (!seen.has(s.url)) {
        seen.add(s.url);
        merged.push(s);
      }
    }
  }
  return { ok: true, sources: merged };
}

const checkVisaRequirements = tool(
  async ({ passport_country, destination_country }) => {
    const year = new Date().getFullYear();
    const dataset = lookupVisaCategory(passport_country, destination_country);

    // Layer 1 (baseline) — try the live RapidAPI feed first; it's kicked
    // off in parallel with layers 2 and 3 below since it's an independent
    // network call. Falls back to the static dataset if RAPIDAPI_KEY isn't
    // set, the free-tier quota is exhausted, or the countries can't be
    // resolved to ISO codes — see visaRapidApi.js for details.
    const rapidApiPromise = getRapidApiVisaData(passport_country, destination_country);

    // Layer 2 — THE ACTUAL FIX: dedicated, narrowly-worded searches for
    // recent nationality-specific suspensions/restrictions/notices.
    // - topic: "news" biases Tavily toward dated, current-events coverage
    //   instead of evergreen "how to get a visa" pages.
    // - time_range: "year" is wide enough to catch a notice from several
    //   months ago (these don't always break as breaking news same-day)
    //   while still excluding stale, long-outdated coverage.
    // - Two differently-worded queries run in parallel: a single fixed
    //   phrasing can miss a narrowly-worded notice; varying the wording
    //   improves recall. Results are merged and de-duplicated by URL.
    const exceptionsQueries = [
      `${destination_country} visa suspended OR restricted OR banned for ${passport_country} nationals ${year}`,
      `${destination_country} immigration notice ${passport_country} citizens visa change`,
    ];
    const exceptionsOptions = { searchDepth: "advanced", topic: "news", timeRange: "year" };
    const exceptionsResults = await Promise.all(
      exceptionsQueries.map((q) => safeSearch(q, 5, exceptionsOptions))
    );
    const exceptionsResult = mergeSearchResults(exceptionsResults);

    // Layer 3 — general practical details (fees, documents, process).
    const detailsQuery =
      `${destination_country} visa requirements for ${passport_country} passport holders ` +
      `tourist visa fees documents application process ${year}`;
    const detailsResult = await safeSearch(detailsQuery, 6, { searchDepth: "advanced" });
    const rapidApiResult = await rapidApiPromise;

    const splitSources = (result) =>
      result.ok
        ? {
            official_sources: result.sources.filter((s) => s.isOfficial),
            other_sources: result.sources.filter((s) => !s.isOfficial),
          }
        : `Search failed: ${result.error}`;

    // Prefer the live RapidAPI feed for the baseline; fall back to the
    // static dataset; if neither resolved, baseline is null and the agent
    // is told (via `note` below) to lean more heavily on web search.
    let baseline = null;
    if (rapidApiResult.ok) {
      baseline = toBaselineShape(rapidApiResult.data);
    } else if (dataset.found) {
      baseline = {
        status: dataset.status,
        visa_free_days: dataset.days || null,
        source: "Deterministic lookup against a maintained visa-requirements dataset (fallback — RapidAPI unavailable: " +
          rapidApiResult.reason + ")",
        dataset_last_updated: dataset.datasetLastUpdated,
      };
    }

    // If RapidAPI supplied a link to the official embassy/eVisa page and
    // the Tavily-based practical_details search didn't already run (or
    // even if it did), surface it separately so the agent can always cite
    // a real official source, not just search snippets.
    const practicalDetails = splitSources(detailsResult);
    const officialLink =
      rapidApiResult.ok && rapidApiResult.data.destination && rapidApiResult.data.destination.embassy_url;

    return JSON.stringify({
      passport: dataset.passportResolved || passport_country,
      destination: dataset.destinationResolved || destination_country,
      baseline_general_policy: baseline,
      ...(baseline === null && {
        note: `Could not resolve "${passport_country}" and/or "${destination_country}" via RapidAPI or the local dataset — baseline relies on web search only for this pair.`,
      }),
      recent_exceptions_check: splitSources(exceptionsResult),
      practical_details: practicalDetails,
      ...(officialLink && { official_embassy_or_evisa_link: officialLink }),
      instructions_for_agent:
        "IMPORTANT — read recent_exceptions_check FIRST, before deciding what to tell the user. " +
        "baseline_general_policy is usually correct but reflects the DEFAULT/GENERAL policy, which can have " +
        "nationality-specific carve-outs that a general dataset or generic search won't catch (this has happened " +
        "in practice: a country's general 'visa on arrival for any nationality' policy had a recent restriction " +
        "specifically targeting one nationality, only visible in a narrowly-worded recent-notice search, not in " +
        "generic sources). " +
        "If recent_exceptions_check contains a credible, reasonably recent result indicating a suspension, " +
        "restriction, or special requirement specifically for this passport nationality, TRUST THAT over " +
        "baseline_general_policy, tell the user clearly that the general policy has a specific exception for their " +
        "nationality, and cite what you found. If recent_exceptions_check found nothing relevant, proceed with " +
        "baseline_general_policy confidently. Use practical_details only for fees/documents/process, never to " +
        "override the category. " +
        "Regardless of which case applies, always end with: nationality-specific exceptions to general visa " +
        "policies can change with very little notice, so confirm this specific passport-destination combination " +
        "directly with the destination's embassy/immigration site as close to the travel date as practical — not " +
        "weeks in advance.",
    });
  },
  {
    name: "check_visa_requirements",
    description:
      "Check tourist visa requirements for travelling to a destination country with a given passport " +
      "(visa-free / visa on arrival / eta / e-visa / embassy visa required, plus fees/documents, and any recent " +
      "nationality-specific exceptions or suspensions to the general policy). Requires the passport country — if " +
      "the user has not told you their nationality/passport, ask them first instead of guessing.",
    schema: z.object({
      passport_country: z.string().describe("Traveller's passport country, e.g. 'Bangladesh'"),
      destination_country: z.string().describe("Destination country, e.g. 'Thailand'"),
    }),
  }
);

module.exports = { checkVisaRequirements };
