/**
 * Small fetch wrapper with retry-on-failure, shared by the tools that call
 * external APIs (weather, search/visa). The budget tool doesn't need this —
 * it's pure math, no network call.
 *
 * Retries on:
 *   - network errors (DNS, timeout, connection reset)
 *   - HTTP 429 (rate limited) and 5xx (upstream server error)
 * Does NOT retry on other HTTP errors (e.g. 400/404) — retrying a bad
 * request just wastes time, so those are returned immediately for the
 * caller to handle.
 *
 * If every attempt fails, the last error is thrown. That's on purpose:
 * agent.js's system prompt (rule 5) already tells the model to tell the
 * user honestly when a tool fails and answer from general knowledge
 * instead — this was tested live and works.
 */
async function fetchWithRetry(url, options = {}, { retries = 2, baseDelayMs = 400 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, options);
      const retryable = res.status === 429 || res.status >= 500;
      if (res.ok || !retryable) return res;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < retries) {
      const delay = baseDelayMs * (attempt + 1);
      console.warn(`[retry] attempt ${attempt + 1}/${retries + 1} failed (${lastErr.message}) — retrying in ${delay}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

module.exports = { fetchWithRetry };
