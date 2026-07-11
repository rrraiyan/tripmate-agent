/**
 * Travel Search Tool — Tavily (free tier: 1,000 searches/month)
 *
 * One tool, three focused categories. The agent picks the category and
 * the tool shapes the query so results stay relevant. Returns compact
 * JSON (title / snippet / url) that the LLM turns into recommendations.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");
const { fetchWithRetry } = require("./_retry");

const QUERY_TEMPLATES = {
  attractions: (city) => `top tourist attractions and best places to visit in ${city}`,
  food: (city) => `most popular restaurants and famous local food places in ${city}`,
  hotels: (city) => `best recommended hotels in ${city} for tourists (budget to mid-range)`,
};

async function tavilySearch(query, maxResults = 5, options = {}) {
  // Backward-compatible: a plain string third arg is treated as searchDepth
  // (how visa.js's older calls and any future simple calls can still work).
  const opts = typeof options === "string" ? { searchDepth: options } : options;
  const { searchDepth = "basic", topic = "general", timeRange = null } = opts;

  const body = {
    api_key: process.env.TAVILY_API_KEY,
    query,
    search_depth: searchDepth,
    include_answer: true,
    max_results: maxResults,
    topic, // "general" | "news" — news mode weights toward recent, dated coverage
  };
  if (timeRange) body.time_range = timeRange; // "day" | "week" | "month" | "year"

  const res = await fetchWithRetry("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const respBody = await res.text().catch(() => "");
    throw new Error(`Tavily returned HTTP ${res.status}: ${respBody.slice(0, 200)}`);
  }
  return res.json();
}

const searchTravelInfo = tool(
  async ({ city, category }) => {
    const buildQuery = QUERY_TEMPLATES[category];
    const query = buildQuery ? buildQuery(city) : `${category} in ${city}`;
    const data = await tavilySearch(query);

    return JSON.stringify({
      city,
      category,
      summary: data.answer || null,
      results: (data.results || []).map((r) => ({
        title: r.title,
        snippet: (r.content || "").slice(0, 300),
        url: r.url,
      })),
    });
  },
  {
    name: "search_travel_info",
    description:
      "Search the web for travel information about a city. Categories: 'attractions' (top spots to visit), " +
      "'food' (popular restaurants and local food places), 'hotels' (hotel recommendations). " +
      "Call it once per category the user needs. Always cite the source URLs in your final answer.",
    schema: z.object({
      city: z.string().describe("Destination city, e.g. 'Bangkok'"),
      category: z
        .enum(["attractions", "food", "hotels"])
        .describe("Which kind of travel info to search for"),
    }),
  }
);

module.exports = { searchTravelInfo, tavilySearch };
