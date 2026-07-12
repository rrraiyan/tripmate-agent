/**
 * cache.js — a tiny persistent TTL cache, currently used to stretch the
 * RapidAPI visa integration's free-tier monthly quota (see
 * agent/tools/visaRapidApi.js). Generic enough to reuse for any other
 * external call worth caching later.
 */

const { JsonStore } = require("./jsonStore");

const store = new JsonStore("api-cache");

function getCached(key, ttlHours) {
  const entry = store.get(key);
  if (!entry) return null;
  const ageMs = Date.now() - entry.cachedAt;
  if (ageMs > ttlHours * 60 * 60 * 1000) return null;
  return entry.value;
}

function setCached(key, value) {
  store.set(key, { value, cachedAt: Date.now() });
}

module.exports = { getCached, setCached };
