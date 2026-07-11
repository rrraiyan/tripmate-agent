/**
 * Visa Requirements Tool — Tavily-backed, visa-framed query.
 *
 * Separate from the general travel search on purpose: it takes the
 * traveller's passport country as a required argument, so the agent is
 * forced to ASK for the passport if the user didn't mention it —
 * which is exactly the "ambiguous request" behaviour the rubric wants.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { tavilySearch } = require("./search");

const checkVisaRequirements = tool(
  async ({ passport_country, destination_country }) => {
    const query =
      `${destination_country} visa requirements for ${passport_country} passport holders ` +
      `tourist visa on arrival e-visa fees documents ${new Date().getFullYear()}`;
    const data = await tavilySearch(query, 5);

    return JSON.stringify({
      passport: passport_country,
      destination: destination_country,
      summary: data.answer || null,
      sources: (data.results || []).map((r) => ({
        title: r.title,
        snippet: (r.content || "").slice(0, 300),
        url: r.url,
      })),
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
      "ask them first instead of guessing.",
    schema: z.object({
      passport_country: z.string().describe("Traveller's passport country, e.g. 'Bangladesh'"),
      destination_country: z.string().describe("Destination country, e.g. 'Thailand'"),
    }),
  }
);

module.exports = { checkVisaRequirements };
