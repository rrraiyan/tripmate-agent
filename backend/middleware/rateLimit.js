/**
 * rateLimit.js — a minimal fixed-window per-IP rate limiter.
 *
 * WHY THIS EXISTS: /chat and /chat/stream had no auth or rate limiting at
 * all — anyone who finds the public URL can call them as many times as
 * they want, running up the Gemini/Tavily/RapidAPI bills behind them. This
 * doesn't require an account system (that's a bigger Phase-1 item) — it's
 * the minimum viable protection: cap requests per IP per minute.
 *
 * Deliberately simple (in-memory, fixed window, single instance) rather
 * than pulling in a package — fine for a single-instance deploy (Render
 * free/starter tier). If TripMate ever runs multiple instances behind a
 * load balancer, swap this for a shared store (e.g. Redis) — same idea,
 * the interface below stays the same either way.
 */

const WINDOW_MS = 60 * 1000;
const LIMIT = parseInt(process.env.RATE_LIMIT_PER_MINUTE, 10) || 30;

// ip -> { count, windowStart }
const hits = new Map();

function rateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const entry = hits.get(ip);

  if (!entry || now - entry.windowStart >= WINDOW_MS) {
    hits.set(ip, { count: 1, windowStart: now });
    return next();
  }

  entry.count += 1;
  if (entry.count > LIMIT) {
    const retryAfterSec = Math.ceil((entry.windowStart + WINDOW_MS - now) / 1000);
    res.set("Retry-After", String(retryAfterSec));
    return res.status(429).json({
      error: `Too many requests — limit is ${LIMIT} per minute. Try again in ${retryAfterSec}s.`,
    });
  }
  next();
}

// Periodic cleanup so `hits` doesn't grow unbounded with one-off visitor
// IPs. Runs every 5 minutes; unref() so it never keeps the process alive.
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of hits) {
    if (now - entry.windowStart >= WINDOW_MS) hits.delete(ip);
  }
}, 5 * 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

module.exports = { rateLimit };
