/**
 * Trip Budget Calculator — CUSTOM tool (pure JavaScript, no external API).
 *
 * This is the tool to highlight in the demo Q&A: the LLM extracts
 * structured arguments from natural language ("4 days, 2 people, Bangkok,
 * mid-range") and this function does deterministic math the LLM cannot
 * be trusted to do reliably. Daily-rate table is a transparent heuristic
 * by destination tier — easy to explain and easy to defend.
 */

const { tool } = require("@langchain/core/tools");
const { z } = require("zod");

// Rough per-person daily rates in USD by cost tier of the destination.
const DAILY_RATES = {
  budget:   { hotel: 15, food: 8,  local_transport: 3, activities: 5 },
  midrange: { hotel: 45, food: 20, local_transport: 8, activities: 15 },
  luxury:   { hotel: 150, food: 60, local_transport: 25, activities: 40 },
};

const calculateTripBudget = tool(
  async ({ days, travelers, tier, intercity_transport_total_usd, budget_limit_usd }) => {
    if (days <= 0 || travelers <= 0) {
      return JSON.stringify({ error: "days and travelers must both be positive numbers." });
    }
    const rates = DAILY_RATES[tier] || DAILY_RATES.midrange;
    const transport = Math.max(intercity_transport_total_usd || 0, 0);

    // Hotel rooms are shared: assume 2 travellers per room.
    const rooms = Math.ceil(travelers / 2);
    const hotel = rates.hotel * rooms * days;
    const food = rates.food * travelers * days;
    const localTransport = rates.local_transport * travelers * days;
    const activities = rates.activities * travelers * days;

    const subtotal = hotel + food + localTransport + activities + transport;
    const contingency = Math.round(subtotal * 0.1); // 10% buffer
    const total = subtotal + contingency;

    const result = {
      inputs: { days, travelers, tier: tier || "midrange", rooms },
      breakdown_usd: {
        hotel,
        food,
        local_transport: localTransport,
        activities,
        intercity_transport: transport,
        contingency_10pct: contingency,
      },
      total_usd: total,
      per_person_usd: Math.round(total / travelers),
      per_day_usd: Math.round(total / days),
    };

    if (budget_limit_usd) {
      result.budget_limit_usd = budget_limit_usd;
      result.fits_budget = total <= budget_limit_usd;
      result.difference_usd = budget_limit_usd - total;
    }

    return JSON.stringify(result);
  },
  {
    name: "calculate_trip_budget",
    description:
      "Calculate an itemized trip budget (hotel, food, local transport, activities, intercity transport, " +
      "10% contingency) in USD. Use it whenever the user mentions budget, cost, or asks 'how much'. " +
      "Pick the tier from context: 'budget' for backpacker-style, 'midrange' by default, 'luxury' if asked. " +
      "If the user gave a budget limit, pass it so the tool reports whether the plan fits.",
    schema: z.object({
      days: z.number().describe("Trip length in days"),
      travelers: z.number().describe("Number of travellers"),
      tier: z.enum(["budget", "midrange", "luxury"]).optional().describe("Spending tier (default midrange)"),
      intercity_transport_total_usd: z
        .number()
        .optional()
        .describe("Total flights/buses/trains cost for the whole group in USD, if known or estimated"),
      budget_limit_usd: z.number().optional().describe("The user's stated budget cap in USD, if any"),
    }),
  }
);

module.exports = { calculateTripBudget };
