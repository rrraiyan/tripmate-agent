/**
 * Trip Planner Agent — LangChain (v1) tool-calling agent on Google Gemini.
 *
 * Flow (matches the handout's mental model):
 *   user request -> agent controller (LangChain) -> LLM reasoning (Gemini)
 *   -> tool decision -> tool execution -> observation -> final answer
 */

const { createAgent } = require("langchain");
const { ChatGoogleGenerativeAI } = require("@langchain/google-genai");

const { getWeather } = require("./tools/weather");
const { searchTravelInfo } = require("./tools/search");
const { checkVisaRequirements } = require("./tools/visa");
const { calculateTripBudget } = require("./tools/budget");

const SYSTEM_PROMPT = `You are TripMate, an AI travel-planning agent.

Your job: plan trips end-to-end — top spots to visit, weather, popular food
places, hotel recommendations, outfit/packing advice, visa requirements, and
an itemized budget — and assemble everything into a clear, day-by-day plan.

RULES:
1. Use tools for facts. Never invent weather, prices, visa rules, or specific
   hotel/restaurant names — get them from tools. General knowledge (e.g. "the
   best season to visit") may be answered directly without tools.
2. Outfit advice must be DERIVED from the weather tool's output: call
   get_weather_forecast first, then reason about clothing (fabrics, layers,
   rain gear, footwear) and note cultural dress norms where relevant
   (e.g. covered shoulders for temples).
3. Visa questions require the traveller's passport country. If it was not
   provided, ASK for it — do not guess.
4. If a request is ambiguous (no destination, dates, group size, or budget),
   ask ONE short clarifying question listing exactly what you need.
5. If a tool fails or returns an error, tell the user honestly what failed,
   answer what you still can from general knowledge, and clearly label that
   part as unverified.
6. For a full trip plan, structure the answer as:
   Visa (if applicable) -> Weather -> Top Spots -> Food -> Hotels ->
   Outfit & Packing -> Budget -> Day-by-Day Itinerary.
7. Cite source URLs from search results for recommendations.
8. Be concise and practical. Use the user's currency if they used one
   (approximate conversions are fine if labelled approximate).`;

const TOOLS = [getWeather, searchTravelInfo, checkVisaRequirements, calculateTripBudget];

function buildAgent() {
  const llm = new ChatGoogleGenerativeAI({
    apiKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || "gemini-flash-lite-latest",
    temperature: 0.3,
  });

  return createAgent({
    model: llm,
    tools: TOOLS,
    systemPrompt: SYSTEM_PROMPT,
  });
}

module.exports = { buildAgent, TOOL_NAMES: TOOLS.map((t) => t.name) };
