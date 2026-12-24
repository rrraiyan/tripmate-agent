/**
 * TripMate — AI Trip Planner Agent (backend entry point)
 * Node.js + Express + LangChain + Google Gemini + Tavily + Open-Meteo
 */

require("dotenv").config({ quiet: true });
const express = require("express");
const morgan = require("morgan");

// Fail fast with a clear message if keys are missing. This must run before the
// route modules are required, because they build the Gemini client at import time.
const missing = ["GEMINI_API_KEY", "TAVILY_API_KEY"].filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`);
  process.exit(1);
}

const chatRouter = require("./routes/chat");
const telegramRouter = require("./routes/telegram");
const { TOOL_NAMES } = require("./agent/agent");

// TELEGRAM_BOT_TOKEN is optional — the app still runs fine for web chat / API use without it.
if (!process.env.TELEGRAM_BOT_TOKEN) {
  console.warn("[server] TELEGRAM_BOT_TOKEN not set — /webhook/telegram will accept requests but can't reply.");
}

if (process.env.TELEGRAM_BOT_TOKEN && !process.env.TELEGRAM_WEBHOOK_SECRET) {
  console.warn("[server] TELEGRAM_WEBHOOK_SECRET not set — /webhook/telegram accepts requests from any sender.");
}

// RAPIDAPI_KEY and GEOAPIFY_API_KEY are optional — visa/flights/hotels/places
// tools fall back gracefully (dataset, search, or an honest "unavailable")
// when either is missing, so this is a warning, not a fatal error.
if (!process.env.RAPIDAPI_KEY) {
  console.warn("[server] RAPIDAPI_KEY not set — visa baseline, find_flights, and find_hotels will fall back automatically.");
}
if (!process.env.GEOAPIFY_API_KEY) {
  console.warn("[server] GEOAPIFY_API_KEY not set — find_places will be unavailable; the agent will fall back to search_travel_info.");
}

const app = express();
app.use(express.json({ limit: "100kb" }));
app.use(morgan("dev")); // request logging

// Health check — useful for Render and for quick sanity checks
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "tripmate-agent",
    model: process.env.GEMINI_MODEL || "gemini-flash-lite-latest",
    tools: TOOL_NAMES,
  });
});

app.use("/", chatRouter);
app.use("/", telegramRouter);

// Serve the built React frontend (frontend/dist) if it exists — one service,
// one public URL: the UI and the API live on the same origin, so no CORS.
const path = require("path");
const fs = require("fs");
const distDir = path.join(__dirname, "..", "frontend", "dist");
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get("/", (req, res) => res.sendFile(path.join(distDir, "index.html")));
  console.log("Serving frontend from", distDir);
}

// 404 + central error handler
app.use((req, res) => res.status(404).json({ error: `No route ${req.method} ${req.path}. Try POST /chat.` }));
app.use((err, req, res, next) => {
  console.error("[server] Unhandled error:", err);
  res.status(500).json({ error: "Internal server error." });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`TripMate agent listening on http://localhost:${PORT}`);
  console.log(`Try: curl -X POST http://localhost:${PORT}/chat -H "Content-Type: application/json" -d '{"message":"Plan a 3-day trip to Bangkok for 2 people"}'`);
});
