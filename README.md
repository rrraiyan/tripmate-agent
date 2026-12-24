# TripMate

[![CI](https://github.com/rrraiyan/tripmate-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/rrraiyan/tripmate-agent/actions/workflows/ci.yml)

TripMate is a travel-planning agent. You describe a trip in plain English and a Gemini model, running in a LangChain tool-calling loop, decides which tools to call (weather, visa rules, places, flights, hotels, web search, a budget calculator), reads their results and writes the plan from that data. The same agent answers through a web chat UI, a JSON API and an optional Telegram bot.

Live demo: https://tripmate-agent.onrender.com (free hosting; the first request after a quiet period can take about 30 to 60 seconds while the server wakes up).

![TripMate web UI answering a budget question with the calculate_trip_budget tool](docs/screenshot.png)

*A real answer from the live demo: the agent called the budget calculator with the numbers it pulled from the question, then explained the result.*

## Tools

The agent has seven tools (`backend/agent/tools/`). The two required keys cover the core; the rest fall back when their key is missing or invalid.

| Tool | Data source | Key |
|---|---|---|
| `get_weather_forecast` | Open-Meteo geocoding and forecast, with wttr.in as a backup | none |
| `search_travel_info` | Tavily web search (attractions, food, hotels) | `TAVILY_API_KEY` (required) |
| `check_visa_requirements` | Travel Buddy visa API on RapidAPI, falling back to a bundled dataset, plus Tavily searches for recent nationality-specific restrictions | `RAPIDAPI_KEY` (optional) |
| `calculate_trip_budget` | Plain JavaScript: per-tier daily rates, rooms shared by two, 10% contingency, fit against a budget cap | none |
| `find_flights` | "Sky Scrapper" listing on RapidAPI (unofficial Skyscanner data), with a Skyscanner link | `RAPIDAPI_KEY` (optional) |
| `find_hotels` | "Booking.com" (DataCrawler) listing on RapidAPI, with a Booking.com link | `RAPIDAPI_KEY` (optional) |
| `find_places` | Geoapify Places (OpenStreetMap data): restaurants, cafes, attractions, nightlife | `GEOAPIFY_API_KEY` (optional) |

Flight and hotel prices come from unofficial third-party feeds, so the agent presents them as indicative and links to the real site. TripMate does not book or take payments.

## How it works

```
browser / curl / Telegram
        │
        ▼
Express server (backend/index.js)
  ├─ POST /chat, /chat/stream, /chat/reset   routes/chat.js   (rate-limited per IP)
  ├─ POST /webhook/telegram                  routes/telegram.js (rate-limited; per chat once the webhook secret is set)
  ├─ GET  /health
  └─ static files from frontend/dist (React + Vite UI)
        │
        ▼
LangChain createAgent + Gemini (agent/agent.js)
        │  model picks a tool → tool runs → result goes back to the model → repeat
        ▼
reply + list of tool calls
```

Conversation history is kept per `sessionId` in a JSON file (`backend/data/store/`, git-ignored), and slow-changing API results are cached on disk (`backend/store/cache.js`).

## Quickstart

You need Node.js 20 or newer to run the app (LangChain requires it; developed on Node 24, CI uses Node 22) and two free API keys:

- `GEMINI_API_KEY` from https://aistudio.google.com
- `TAVILY_API_KEY` from https://tavily.com

The web UI is already built into `frontend/dist`, so only the backend needs installing.

Windows (PowerShell):

```powershell
git clone https://github.com/rrraiyan/tripmate-agent.git
cd tripmate-agent\backend
npm install
Copy-Item .env.example .env
notepad .env        # set GEMINI_API_KEY and TAVILY_API_KEY
npm start
```

macOS / Linux:

```bash
git clone https://github.com/rrraiyan/tripmate-agent.git
cd tripmate-agent/backend
npm install
cp .env.example .env
nano .env           # set GEMINI_API_KEY and TAVILY_API_KEY
npm start
```

Open http://localhost:3000 for the chat UI. If either required key is missing, the server prints `Missing environment variables: ...` and exits. If a chat reply says the agent hit a problem, the reason (for example an invalid key) is printed in the terminal running `npm start`.

`.env.example` also lists the optional settings: `RAPIDAPI_KEY` and `GEOAPIFY_API_KEY` (signup links and free quotas are in the file), `GEMINI_MODEL` (default `gemini-flash-lite-latest`), `PORT` (default 3000), `RATE_LIMIT_PER_MINUTE` (default 30), and `TELEGRAM_BOT_TOKEN` / `TELEGRAM_ALLOWED_CHAT_IDS` / `TELEGRAM_WEBHOOK_SECRET` for the bot. Without RapidAPI or Geoapify the server logs a warning and those tools fall back (visa uses the bundled dataset; flights, hotels and places report that live data is unavailable and the agent uses web search instead).

## Tests

The automated tests need no API keys and no network:

```bash
cd backend
npm test
```

They start the server with dummy keys and check that `GET /health` lists the seven tools and that `POST /chat` with an empty message returns 400, check that starting with no keys exits with the friendly message, check that the Telegram webhook rejects requests without its secret token, check that each visitor and Telegram chat gets its own rate limit, check that conversations stay private to their owner, check that a failed agent call returns a short message while the full error goes to the server log, test the weather tool's cache and wttr.in backup with canned responses, and unit-test the budget calculator.

`backend/tests/demo_tests.sh` (and the Postman collection next to it) sends real questions to the agent, so it needs a running server with real keys. It is a bash script; on Windows run it from Git Bash:

```bash
cd backend
./tests/demo_tests.sh                  # default http://localhost:3000
./tests/demo_tests.sh https://tripmate-agent.onrender.com
```

## API

`POST /chat` with a JSON body:

```json
{ "message": "Budget for 4 days in Bangkok for 2 people, midrange", "sessionId": "my-session" }
```

`sessionId` is optional: without one, a new conversation starts and the response returns its ID. Send that ID back for follow-up questions. The response has this shape (values below are illustrative):

```json
{
  "reply": "For a 4-day midrange trip ... the estimated total is $576 ...",
  "toolsUsed": [
    { "tool": "calculate_trip_budget", "input": { "days": 4, "travelers": 2, "tier": "midrange" } }
  ],
  "sessionId": "my-session"
}
```

`reply` is the model's final message content; with current Gemini models it can arrive as an array of `{ "type": "text", "text": "..." }` parts instead of a single string. Errors: an empty or missing `message` returns 400, a message over 2,000 characters returns 400, more than the per-minute limit returns 429, and a failure inside the agent (for example an invalid key) returns 502 with a short `error` message, while the full error is written to the server log.

Other endpoints: `POST /chat/stream` (same input, Server-Sent Events `tool_start`, `token`, `done`, `error`; used by the web UI), `POST /chat/reset` (clears a session), `GET /health`, and `POST /webhook/telegram`.

## Frontend development

The frontend build uses Vite 8, which needs Node.js 20.19+ or 22.12+.

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173, proxies API calls to localhost:3000
npm run build      # writes frontend/dist, which the backend serves
```

Telegram setup and Render deployment steps are in [backend/README.md](backend/README.md).

## Design notes

- Quota-aware: the free RapidAPI listings allow roughly 100 to 500 requests a month each, so results are cached (flight fares 6 hours, hotel prices 24 hours, visa results 48 hours, places 7 days, airport and destination IDs 30 days) and the prompt tells the model not to call those tools speculatively.
- Weather stays available when the free forecast service is busy: forecasts are cached for an hour and city lookups for 30 days, and if Open-Meteo turns a request away the tool reads a 3-day forecast from wttr.in, another free service with no key.
- Visa answers combine a visa dataset with news searches, and the agent is instructed to ask the user to confirm with the embassy each time, since a rule can change before any source reports it.
- No database to run: sessions live in one JSON file and the rate limiter is in memory, sized for a single server instance.

## Team

Shahad Islam Mugdho, Raiyan Razi Rahman and Prangon Sarwar.
