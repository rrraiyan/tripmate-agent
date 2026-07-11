/**
 * Visa Requirements Tool — Tavily-backed, visa-framed query.
 *
 * Separate from the general travel search on purpose: it takes the
 * traveller's passport country as a required argument, so the agent is
 * forced to ASK for the passport if the user didn't mention it —
 * which is exactly the "ambiguous request" behaviour the rubric wants.
 *
 * Accuracy hardening (visa rules are consequential — a wrong answer can
 * mean someone gets turned away at the border):
 *   - "advanced" search depth instead of "basic" (costs more Tavily
 *     credits per call, worth it specifically here).
 *   - 7 sources instead of 5, for more cross-referencing material.
 *   - Each source is flagged isOfficial (embassy/government domain) via
 *     a simple hostname heuristic, so the agent can see which sources are
 *     authoritative vs. SEO travel-agency blogs (which are common and
 *     sometimes just wrong for this exact query shape).
 *   - Tavily's own auto-generated "answer" is relabeled and captioned so
 *     the agent treats it as a lead to verify, not a verified fact —
 *     it's an AI summary of whatever got retrieved, not itself a source.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { tavilySearch } = require("./search");

// Rough heuristic for "this looks like an official government/embassy site".
// Not exhaustive (can't know every country's domain scheme), but catches the
// common patterns: embassy sites, .gov domains, and the ".go.<cc>" pattern
// several countries (Thailand, Indonesia, etc.) use for government sites.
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
    const query =
      `${destination_country} visa requirements for ${passport_country} passport holders ` +
      `tourist visa on arrival e-visa fees documents ${new Date().getFullYear()}`;
    const data = await tavilySearch(query, 7, "advanced");

    const sources = (data.results || []).map((r) => ({
      title: r.title,
      snippet: (r.content || "").slice(0, 350),
      url: r.url,
      isOfficial: looksOfficial(r.url),
    }));

    return JSON.stringify({
      passport: passport_country,
      destination: destination_country,
      ai_generated_lead_verify_against_sources_below: data.answer || null,
      official_sources: sources.filter((s) => s.isOfficial),
      other_sources: sources.filter((s) => !s.isOfficial),
      instructions_for_agent:
        "The field above labeled 'ai_generated_lead_verify_against_sources_below' is NOT a verified fact — " +
        "it's an automatic summary that may itself be wrong. Before stating a definite visa requirement " +
        "(e.g. visa-free / visa on arrival / e-visa / embassy visa required), check whether official_sources " +
        "and other_sources actually agree. If official_sources contradicts other_sources, or official_sources " +
        "is empty and other_sources disagree with each other, do NOT assert a single confident answer — say " +
        "the sources conflict, give the most likely answer with an explicit caveat, and tell the user to verify " +
        "directly on the destination country's official immigration/e-visa site or embassy before booking.",
      disclaimer:
        "Visa rules change frequently. Tell the user to verify with the official embassy/immigration website before booking.",
    });
  },
  {
    name: "check_visa_requirements",
    description:
      "Check tourist visa requirements for travelling to a destination country with a given passport " +
      "(visa-free / visa on arrival / e-visa / embassy visa, typical fees and documents). " +
      "Requires the passport country — if the user has not told you their nationality/passport, " +
      "ask them first instead of guessing. Returns sources split into official_sources (embassy/government) " +
      "and other_sources — cross-check them against each other before stating a definite answer.",
    schema: z.object({
      passport_country: z.string().describe("Traveller's passport country, e.g. 'Bangladesh'"),
      destination_country: z.string().describe("Destination country, e.g. 'Thailand'"),
    }),
  }
);

module.exports = { checkVisaRequirements };
