/**
 * Visa Requirements Tool.
 *
 * Two-layer design:
 *   1. AUTHORITATIVE: a deterministic lookup (visaDataset.js) against a
 *      maintained open dataset gives the actual visa CATEGORY (visa-free /
 *      visa on arrival / eta / e-visa / visa required) — this is the fact
 *      that must never be left to search-result luck or LLM confidence,
 *      since it's the one that gets someone turned away at the border if
 *      wrong. Covers 199 countries; found this way for the vast majority
 *      of real queries.
 *   2. SUPPLEMENTARY: a Tavily search (advanced depth) for practical detail
 *      the dataset doesn't capture — fees, specific documents, arrival-card
 *      requirements (e.g. Thailand's TDAC), processing times. This layer is
 *      explicitly NOT authoritative on the category itself.
 *
 * If the dataset lookup can't resolve one of the countries (rare — covers
 * 199 recognized countries, not every micro-territory/edge case), this
 * falls back to the search-only approach with official/other source
 * flagging, same as before, and is honest that it's search-based only.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { tavilySearch } = require("./search");
const { lookupVisaCategory } = require("./visaDataset");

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

const checkVisaRequirements = tool(
  async ({ passport_country, destination_country }) => {
    const dataset = lookupVisaCategory(passport_country, destination_country);

    // Supplementary search either way — for practical detail if the dataset
    // hit, or as the only source of info if it didn't.
    const query =
      `${destination_country} visa requirements for ${passport_country} passport holders ` +
      `tourist visa fees documents application process ${new Date().getFullYear()}`;
    let searchSources = { official_sources: [], other_sources: [] };
    let searchFailed = false;
    try {
      const data = await tavilySearch(query, 7, "advanced");
      const sources = (data.results || []).map((r) => ({
        title: r.title,
        snippet: (r.content || "").slice(0, 350),
        url: r.url,
        isOfficial: looksOfficial(r.url),
      }));
      searchSources = {
        official_sources: sources.filter((s) => s.isOfficial),
        other_sources: sources.filter((s) => !s.isOfficial),
      };
    } catch (err) {
      searchFailed = true;
    }

    if (dataset.found) {
      return JSON.stringify({
        passport: dataset.passportResolved,
        destination: dataset.destinationResolved,
        category_authoritative: {
          status: dataset.status, // "visa free" | "visa on arrival" | "eta" | "e-visa" | "visa required" | "no admission"
          visa_free_days: dataset.days || null,
          source: "Deterministic lookup against a maintained visa-requirements dataset",
          dataset_last_updated: dataset.datasetLastUpdated,
        },
        supplementary_details_from_web_search: searchFailed
          ? "Web search for practical details (fees/documents/process) failed — answer using category_authoritative only and tell the user to check the official site for fees/documents."
          : searchSources,
        instructions_for_agent:
          "category_authoritative.status is a VERIFIED, DETERMINISTIC fact from a maintained dataset — state it " +
          "confidently as the visa type, no hedging needed on the category itself. Use " +
          "supplementary_details_from_web_search only for extra practical detail (fees, specific documents, " +
          "arrival cards, processing time) — if that search content ever contradicts category_authoritative, " +
          "trust category_authoritative and just briefly note the search result seemed off, don't hedge on the " +
          "core answer. Still remind the user rules can change and to verify final details before booking.",
        disclaimer: `Dataset last updated ${dataset.datasetLastUpdated}. Visa rules can change — verify fees/documents on the official embassy/e-visa site before booking.`,
      });
    }

    // Dataset couldn't resolve one of the countries — fall back to
    // search-only, and be honest that it's not dataset-verified.
    return JSON.stringify({
      passport: passport_country,
      destination: destination_country,
      category_authoritative: null,
      note: `Could not match "${passport_country}" and/or "${destination_country}" against the verified dataset (covers 199 recognized countries) — falling back to web search only for this one.`,
      ...(searchFailed
        ? { supplementary_details_from_web_search: "Web search also failed — answer from general knowledge and clearly label it as unverified." }
        : { supplementary_details_from_web_search: searchSources }),
      instructions_for_agent:
        "No dataset match for this country pair, so this answer relies on web search only. Trust official_sources " +
        "over other_sources if they disagree. If official_sources is empty and other_sources disagree with each " +
        "other, say so honestly and tell the user to verify directly with the destination's embassy/immigration site " +
        "— don't confidently pick a side without any official backing.",
      disclaimer: "Visa rules change frequently. Verify with the official embassy/immigration website before booking.",
    });
  },
  {
    name: "check_visa_requirements",
    description:
      "Check tourist visa requirements for travelling to a destination country with a given passport " +
      "(visa-free / visa on arrival / eta / e-visa / embassy visa required, plus fees and documents where available). " +
      "Requires the passport country — if the user has not told you their nationality/passport, " +
      "ask them first instead of guessing. Returns category_authoritative (a verified, dataset-backed fact — trust " +
      "this for the visa TYPE) plus supplementary_details_from_web_search (extra practical detail only).",
    schema: z.object({
      passport_country: z.string().describe("Traveller's passport country, e.g. 'Bangladesh'"),
      destination_country: z.string().describe("Destination country, e.g. 'Thailand'"),
    }),
  }
);

module.exports = { checkVisaRequirements };
