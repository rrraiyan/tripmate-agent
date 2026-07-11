# TripMate — AI Trip Planner Agent

An AI Agent that plans trips end-to-end: **visa requirements, weather, top spots, popular food places, hotel recommendations, outfit/packing advice, an itemized budget, and a day-by-day itinerary** — through a single `/chat` API, a web chat UI, and a Telegram bot, all sharing one agent.

Built for the AI Agent Project (Node.js + Express + LangChain), backend-first as required.

## Architecture (the handout's mental model, mapped to this code)

```
User request (POST /chat)
        │
        ▼
Agent controller — LangChain createAgent          routes/chat.js + agent/agent.js
        │
        ▼
LLM reasoning — Google Gemini (gemini-flash-lite-latest)
        │
        ▼
Tool decision ──► Tool execution ──► Observation ──► (loop until done)
        │
        ▼
Final answer (JSON: reply + toolsUsed + sessionId)
```

### The four tools

| Tool | Source | Cost | What it does |
|---|---|---|---|
| `get_weather_forecast` | Open-Meteo | Free, **no key** | Geocodes the city, returns up-to-16-day forecast. Outfit advice is *derived by the LLM* from this tool's output — a clean example of tool→reasoning chaining. |
| `search_travel_info` | Tavily | Free tier | One tool, three categories: `attractions`, `food`, `hotels`. Returns titles/snippets/URLs the agent cites. |
| `check_visa_requirements` | Tavily | Free tier | Visa rules for a passport→destination pair. Passport country is a **required** argument, which forces the agent to ask when the user didn't say — that's the ambiguity handling. |
| `calculate_trip_budget` | **Custom JS** | Free | Deterministic math the LLM can't be trusted to do: itemized costs by tier, rooms shared 2-per, 10% contingency, budget-fit check. |

### Folder structure (per handout section 5)

```
backend/
 ├─ agent/
 │   ├─ agent.js            agent + system prompt
 │   └─ tools/
 │       ├─ weather.js       Open-Meteo
 │       ├─ search.js        Tavily (attractions/food/hotels)
 │       ├─ visa.js          Tavily (visa-framed)
 │       ├─ budget.js        custom calculator
 │       └─ _retry.js        shared retry-on-failure fetch wrapper
 ├─ routes/
 │   ├─ chat.js             POST /chat, sessions, logging, error handling
 │   └─ telegram.js         POST /webhook/telegram — same agent, via Telegram
 ├─ tests/
 │   ├─ demo_tests.sh       all required test scenarios via curl
 │   └─ TripMate.postman_collection.json
 ├─ index.js                Express entry, /health, logging
 ├─ .env                    your keys (git-ignored)
 └─ .env.example
```

## Setup

```bash
cd backend
npm install
cp .env.example .env    # then paste your keys (a working .env is already included)
npm start
```

Keys: `GEMINI_API_KEY` from aistudio.google.com (free tier), `TAVILY_API_KEY` from tavily.com (free, 1,000 searches/month). Open-Meteo needs nothing.

> **Model note:** default is `gemini-flash-lite-latest` — on the current free tier it's fast (~1–10s responses) and supports tool calling. `gemini-2.0-flash` is rate-limited to zero on new free keys, and `gemini-flash-latest` is 50s+ per call; both were tested and rejected. Change via `GEMINI_MODEL` in `.env` if Google rotates models again.

## API

`POST /chat` — body `{"message": "...", "sessionId": "optional"}` → `{"reply", "toolsUsed", "sessionId"}`.
`toolsUsed` lists every tool call the agent made with its arguments — show this on the projector to prove agentic behaviour.
Per-session memory means follow-ups work ("Do I need a visa for Thailand?" → "I have a Bangladeshi passport").
`POST /chat/reset` clears a session. `GET /health` for sanity checks and Render.
`POST /webhook/telegram` — same agent, same tools, driven by Telegram instead of the web UI. See "Telegram bot" section below.

`POST /chat/stream` — the web UI uses this instead of plain `/chat`: same input/agent/tools, but streamed token-by-token over Server-Sent Events instead of waiting for the full reply. Events: `tool_start` (agent picked a tool, with its arguments), `token` (a chunk of the answer), `done` (final `reply` + `toolsUsed` + `sessionId`), `error`. `/chat` is left untouched and still returns plain JSON — that's what `demo_tests.sh`, Postman, and curl should keep using for grading, since streaming responses are awkward to test that way.

**Reliability:** the weather/search/visa tools retry automatically (`agent/tools/_retry.js`) on network errors and on HTTP 429/5xx from Open-Meteo or Tavily, with a short backoff, before giving up and letting the agent fall back to general knowledge (see rule 5 in the system prompt). This was tested live against a real rate-limit during development.

**Visa accuracy hardening (v2 — deterministic dataset):** initial testing surfaced a real hallucination — Tavily search results for visa queries mix SEO travel-agency blogs with official sources, and they sometimes disagree (one blog claimed Bangladeshi passports get Thailand Visa on Arrival, which is wrong). A first fix (flagging official vs. other sources) reduced but didn't eliminate the risk, and over-corrected into excessive hedging on almost every query. **Final fix:** `check_visa_requirements` now looks up the visa CATEGORY (visa-free / visa on arrival / eta / e-visa / visa required) from a bundled, deterministic dataset (`agent/tools/visaDataset.js` + `agent/data/`, sourced from [imorte/passport-index-data](https://github.com/imorte/passport-index-data), MIT licensed, last updated 2026-02-17, covers 199 countries) — this fact is never left to search-result luck or LLM confidence. Tavily search (advanced depth) runs alongside it purely for supplementary practical detail (fees, documents, arrival cards, processing time) that a static dataset can't capture and genuinely does change often. Tested directly: correct even when Tavily is completely unavailable (the category still resolves from the dataset), and falls back to the old official-vs-other-source search approach honestly (with appropriate hedging) only for the rare country pair the dataset doesn't cover.

**Personalization:** the agent now asks about travel interests (ocean/beaches, mountains, nightlife, culture, food, adventure) before recommending places, if the user hasn't already said what they're into (system prompt rule 6), and for country-level/open-ended requests it names specific cities/regions matching those interests before drilling into tool-backed details for whichever place is chosen (rule 7) — e.g. "Thailand" + "I like the ocean" -> suggests Phuket/Krabi, not just Bangkok by default.

**Render free-tier cold starts:** free instances sleep after ~15 minutes idle and take 30-60s to wake up — bad on demo day. `.github/workflows/keep-warm.yml` pings `/health` every 10 minutes via GitHub Actions to keep it warm; add a `RENDER_APP_URL` repo secret (see the workflow file's comments) after you deploy.

## Testing (handout section 7 — all four scenarios)

```bash
./tests/demo_tests.sh                # or import the Postman collection
```

1. **No tool needed** — "Best season to visit Cox's Bazar?" → direct answer, `toolsUsed: []`
2. **Must call a tool** — "Weather in Bangkok + what should I pack?" → `get_weather_forecast`, then outfit reasoning from real forecast data
3. **Ambiguous** — "I want to go somewhere nice" → agent asks one clarifying question (destination/dates/group/budget); "Do I need a visa?" → agent asks for passport
4. **Failure** — empty message → HTTP 400 with example body; unknown city → graceful "couldn't find that city"; dead API key → agent apologizes, answers from general knowledge and labels it as such

**Demo query** (~10s, calls all four tools — 6 calls total):
> "I have a Bangladeshi passport. Plan a 4-day trip to Bangkok for 2 people in August under $600 total: visa, weather, top spots, food, hotels, outfits, budget and itinerary."

## Telegram bot (optional second channel)

The same agent — same tools, same reasoning — is also reachable as a Telegram bot, via `routes/telegram.js`. It's a webhook: Telegram POSTs incoming messages to your server, the agent replies, your server sends the answer back through Telegram's API.

**One-time setup:**
1. Message **@BotFather** on Telegram → `/newbot` → follow the prompts → copy the token it gives you.
2. Put it in `.env`: `TELEGRAM_BOT_TOKEN=<token>`.
3. Deploy the app first (see Render steps below) — Telegram needs a real public HTTPS URL, it will not deliver to `localhost`.
4. Point Telegram at your deployed URL (run this once, from your own terminal):
   ```bash
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=<your-render-url>/webhook/telegram"
   ```
5. Message your bot on Telegram. It replies using the exact same agent as the web chat.

Optional: set `TELEGRAM_ALLOWED_CHAT_IDS` (comma-separated chat IDs) in `.env`/Render to make the bot private — anyone not on the list gets a polite refusal instead of the agent. Leave blank to allow anyone who finds the bot.

Notes: each Telegram chat gets its own conversation memory, separate from the web UI's sessions. Non-text messages (stickers, photos) are silently ignored rather than erroring. Replies over Telegram's 4096-character limit are trimmed automatically. `/start` sends a welcome message instead of hitting the agent; `/reset` clears that chat's memory (mirrors the web UI's "New trip" button). While the agent is thinking, the bot shows Telegram's native "typing…" indicator (re-sent every 4s, since Telegram only holds it for ~5s per call) instead of leaving the user staring at silence.

## Deploying to Render (free public URL for demo day)

1. Push this repo to GitHub (`.env` is git-ignored — good).
2. Render → New → Web Service → connect the repo.
3. Build command: `cd frontend && npm install && npm run build && cd ../backend && npm install` (rebuilds the UI, then installs the backend). Start command: `cd backend && npm start`. Root directory can stay at the repo root.
4. Add env vars in the Render dashboard: `GEMINI_API_KEY`, `TAVILY_API_KEY`, `GEMINI_MODEL`, and — if you want the Telegram bot live — `TELEGRAM_BOT_TOKEN` (+ `TELEGRAM_ALLOWED_CHAT_IDS` if private).
5. Test `https://<your-app>.onrender.com/health`. Free instances sleep — open `/health` 5 minutes before your slot to warm it up.
6. If using Telegram, run the `setWebhook` curl command from the section above once, pointing at this Render URL.

## Explaining the flow end-to-end (for Q&A — every member should know this)

1. Express receives POST /chat and validates input (`routes/chat.js`).
2. The LangChain agent gets the message plus session history.
3. Gemini reads the system prompt + tool schemas and *decides* whether a tool is needed and with what arguments (e.g. extracts `days=4, travelers=2, budget_limit_usd=600` from plain English).
4. LangChain executes the chosen tool; the JSON observation goes back to the model.
5. The model loops (more tools) or writes the final answer.
6. The route logs which tools ran and returns `reply + toolsUsed`.

Likely Q&A questions: *Why is the budget a tool and not the LLM?* (LLMs are unreliable at arithmetic; tools are deterministic and auditable.) *What happens if Tavily is down?* (Tool error is fed back to the model; it answers from general knowledge and says so — test 4.) *Why does it ask for my passport?* (The visa tool's schema makes passport_country required, so the model must obtain it before it can call the tool.) *Why build both a web UI and a Telegram bot?* (Two front ends, one brain — proves the agent logic is genuinely decoupled from any one interface, and Telegram is a realistic channel for a travel assistant people would actually use.)

## Frontend (React + Vite)

A chat UI lives in `frontend/`: suggested-prompt tickets for the four required test scenarios, streamed responses (text appears token-by-token via `/chat/stream`, not a spinner-then-wall-of-text), tool calls rendering live as **boarding-pass stubs** the instant the agent decides to use them, and a per-response footer showing tool count + response time.

```bash
# development (hot reload; API proxied to localhost:3000)
cd frontend && npm install && npm run dev     # UI on http://localhost:5173

# production: build once, the backend serves it automatically
cd frontend && npm run build                  # then just run the backend
```

A pre-built `frontend/dist/` is included, so `npm start` in `backend/` already serves the full app at http://localhost:3000 — one Render service gives you UI + API on one public URL. (On Render, set build command to `cd frontend && npm install && npm run build && cd ../backend && npm install` and start command to `cd backend && npm start`, or just commit the included dist.)
