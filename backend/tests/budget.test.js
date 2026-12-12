// Unit tests for the calculate_trip_budget tool (pure JavaScript, no network).
const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateTripBudget } = require("../agent/tools/budget");

async function run(args) {
  return JSON.parse(await calculateTripBudget.invoke(args));
}

test("midrange, 2 travellers, 4 days: itemized totals and budget fit", async () => {
  const r = await run({ days: 4, travelers: 2, tier: "midrange", budget_limit_usd: 600 });
  assert.equal(r.inputs.rooms, 1);
  assert.deepEqual(r.breakdown_usd, {
    hotel: 180, // 45 x 1 room x 4 days
    food: 160, // 20 x 2 x 4
    local_transport: 64, // 8 x 2 x 4
    activities: 120, // 15 x 2 x 4
    intercity_transport: 0,
    contingency_10pct: 52, // round(524 x 0.1)
  });
  assert.equal(r.total_usd, 576);
  assert.equal(r.per_person_usd, 288);
  assert.equal(r.per_day_usd, 144);
  assert.equal(r.fits_budget, true);
  assert.equal(r.difference_usd, 24);
});

test("odd group size rounds rooms up and reports an over-budget plan", async () => {
  const r = await run({
    days: 2,
    travelers: 3,
    tier: "budget",
    intercity_transport_total_usd: 100,
    budget_limit_usd: 250,
  });
  assert.equal(r.inputs.rooms, 2);
  assert.equal(r.breakdown_usd.hotel, 60); // 15 x 2 rooms x 2 days
  assert.equal(r.total_usd, 282); // 256 subtotal + 26 contingency
  assert.equal(r.fits_budget, false);
  assert.equal(r.difference_usd, -32);
});

test("tier defaults to midrange and no budget fields without a limit", async () => {
  const r = await run({ days: 1, travelers: 1 });
  assert.equal(r.inputs.tier, "midrange");
  assert.equal(r.breakdown_usd.hotel, 45);
  assert.equal("fits_budget" in r, false);
});

test("non-positive days or travellers return an error instead of numbers", async () => {
  const r = await run({ days: 0, travelers: 2 });
  assert.match(r.error, /must both be positive/);
});
