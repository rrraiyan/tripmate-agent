# TripMate — AI Trip Planner Agent

An AI Agent that plans trips end-to-end: **visa requirements, weather, top spots, popular food places, hotel recommendations, outfit/packing advice, an itemized budget, and a day-by-day itinerary** — through a single `/chat` API, a web chat UI, and a Telegram bot, all sharing one agent.

Built for end-to-end trip planning.

## Architecture 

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

### The seven tools

| Tool | Source | Cost | What it does |
|---|---|---|---|
| `get_weather_forecast` | Open-Meteo, with wttr.in as a backup | Free, **no key** | Geocodes the city, returns up-to-16-day forecast (up to 3 days when the backup answers). Outfit advice is *derived by the LLM* from this tool's output — a clean example of tool→reasoning chaining. |
| `search_travel_info` | Tavily | Free tier | One tool, three categories: `attractions`, `food`, `hotels`. Returns titles/snippets/URLs the agent cites — good for opinionated "best of" write-ups, complements `find_places` below. |
| `check_visa_requirements` | RapidAPI (baseline) + Tavily (recent exceptions) | Free tier | Visa rules for a passport→destination pair. Passport country is a **required** argument, which forces the agent to ask when the user didn't say — that's the ambiguity handling. |
| `calculate_trip_budget` | **Custom JS** | Free | Deterministic math the LLM can't be trusted to do: itemized costs by tier, rooms shared 2-per, 10% contingency, budget-fit check. |
| `find_flights` | RapidAPI ("Sky Scrapper", unofficial Skyscanner feed) | Free tier, small quota | Live indicative fares/schedules between two cities, plus a Skyscanner booking link. |
| `find_hotels` | RapidAPI ("Booking.com" / DataCrawler listing) | Free tier, small quota | Live indicative hotel availability/prices/review scores for a city+date range, plus a Booking.com booking link. |
| `find_places` | Geoapify Places (OpenStreetMap data) | Free, generous quota (3k/day) | Real restaurants/cafes/attractions/nightlife with actual addresses and coordinates — mappable, not editorial. |

See "Flights, hotels & places" below for why each source was chosen and how each one falls back.

### Folder structure 

```
backend/
 ├─ agent/
 │   ├─ agent.js            agent + system prompt
 │   └─ tools/
 │       ├─ weather.js          Open-Meteo with a wttr.in backup (also exports geocode() for reuse)
 │       ├─ search.js           Tavily (attractions/food/hotels)
 │       ├─ visa.js             orchestrates baseline + recent-exceptions + practical details
 │       ├─ visaDataset.js       static fallback dataset + country->ISO resolver
 │       ├─ visaRapidApi.js      live visa baseline (RapidAPI)
 │       ├─ flights.js           live flight search (RapidAPI "Sky Scrapper")
 │       ├─ hotelsRapidApi.js    live hotel search (RapidAPI "Booking.com")
 │       ├─ places.js            restaurants/cafes/attractions/nightlife (Geoapify)
 │       ├─ budget.js            custom calculator
 │       └─ _retry.js            shared retry-on-failure fetch wrapper
 ├─ store/
 │   ├─ jsonStore.js        generic persistent key-value store (disk-backed Map)
 │   ├─ sessionStore.js     conversation history, built on jsonStore
 │   └─ cache.js            generic TTL cache, built on jsonStore (visa/flights/hotels/places)
 ├─ middleware/
 │   └─ rateLimit.js        fixed-window rate limiter, per visitor or Telegram chat
 ├─ routes/
 │   ├─ chat.js             POST /chat, sessions, logging, error handling
 │   └─ telegram.js         POST /webhook/telegram — same agent, via Telegram
 ├─ tests/
 │   ├─ demo_tests.sh       the test scenarios via curl
 │   └─ TripMate.postman_collection.json
 ├─ index.js                Express entry, /health, logging
 ├─ .env                    your keys (git-ignored)
 └─ .env.example
```

## Setup

```bash
cd backend
npm install
cp .env.example .env    # then paste your keys
npm start
```

Required keys: `GEMINI_API_KEY` from aistudio.google.com (free tier), `TAVILY_API_KEY` from tavily.com (free, 1,000 searches/month). Open-Meteo needs nothing.

Optional keys (each tool degrades gracefully without them — see ".env.example" for signup links and exact quotas): `RAPIDAPI_KEY` powers the live visa baseline, `find_flights`, and `find_hotels` (subscribe to all three RapidAPI listings' free plans separately); `GEOAPIFY_API_KEY` powers `find_places` (direct signup, not RapidAPI, 3,000 free requests/day).

> **Model note:** default is `gemini-flash-lite-latest` — on the current free tier it's fast (~1–10s responses) and supports tool calling. `gemini-2.0-flash` is rate-limited to zero on new free keys, and `gemini-flash-latest` is 50s+ per call. Change via `GEMINI_MODEL` in `.env` if Google rotates models again.

## API

`POST /chat` — body `{"message": "...", "sessionId": "optional"}` → `{"reply", "toolsUsed", "sessionId"}`. Send the returned `sessionId` back to continue the conversation.
`toolsUsed` lists every tool call the agent made with its arguments, so you can see which tools the agent chose.
Per-session memory means follow-ups work ("Do I need a visa for Thailand?" → "I have a Bangladeshi passport").
`POST /chat/reset` clears a session. `GET /health` for sanity checks and Render.
`POST /webhook/telegram` — same agent, same tools, driven by Telegram instead of the web UI. See "Telegram bot" section below.

`POST /chat/stream` — the web UI uses this instead of plain `/chat`: same input/agent/tools, but streamed token-by-token over Server-Sent Events instead of waiting for the full reply. Events: `tool_start` (agent picked a tool, with its arguments), `token` (a chunk of the answer), `done` (final `reply` + `toolsUsed` + `sessionId`), `error`. `/chat` returns plain JSON — that's what `demo_tests.sh`, Postman, and curl should use, since streaming responses are awkward to test that way.

**Reliability:** the weather/search/visa tools retry automatically (`agent/tools/_retry.js`) on network errors and on HTTP 429/5xx from Open-Meteo or Tavily, with a short backoff, before giving up and letting the agent fall back to general knowledge (see rule 8 in the system prompt). The weather tool also caches forecasts for an hour and city lookups for 30 days, and reads a 3-day forecast from wttr.in when Open-Meteo turns a request away.

**Visa accuracy (recent exceptions):** a country's general policy can be overridden by a recent notice for one nationality. Cambodia's long-standing policy is "visa on arrival for any nationality" (what the dataset and most sources say), but a March 2026 notice specifically restricted Bangladeshi nationals. Neither the dataset nor a generic search query reliably catches a notice like that, since older generic pages outrank it in normal search results. So `check_visa_requirements` runs two differently-worded, dedicated searches specifically for suspensions/restrictions/notices targeting the exact passport nationality, using Tavily's `topic: "news"` mode with `time_range: "year"` (biases toward dated current-events coverage instead of evergreen "how to get a visa" pages), merged and deduplicated. The system prompt (rule 4) checks this FIRST and treats it as overriding the dataset baseline if it finds anything credible.

**Embassy confirmation built in:** nationality-specific rules can change with little notice, and some notices appear first on embassy social pages that search APIs may not index. So the agent is instructed to end every visa answer by asking the traveller to confirm directly with the embassy, as close to the travel date as practical.

**Flights, hotels & places:** three tools return structured data instead of search snippets.

- **`find_flights`** calls the **Sky Scrapper** API on RapidAPI (`agent/tools/flights.js`) — an unofficial but actively-maintained Skyscanner data feed. Skyscanner's own partner API is closed to independent developers (business review + commercial agreement required), so this is the practical free route: two-step lookup (`searchAirport` to resolve a city to Skyscanner's internal sky ID, then `searchFlights` for live itineraries), returning price, duration, stops, and carrier for the top options plus a real Skyscanner deep link.
- **`find_hotels`** calls the **"Booking.com" (DataCrawler)** listing on RapidAPI (`agent/tools/hotelsRapidApi.js`) — same rationale: Booking.com's official API is partner-gated. Two-step lookup (`searchDestination` → `searchHotels`), returning name, star class, review score, and total price for the top-rated options plus a real Booking.com search link.
- **`find_places`** calls **Geoapify Places** directly (`agent/tools/places.js`) — **not** RapidAPI. This was a deliberate choice: RapidAPI's restaurant/POI listings are unofficial scrapers (Yelp, Google Maps, etc.) with free tiers usually capped at a few hundred requests/month and shakier ToS standing, whereas Geoapify runs its own official Places API on OpenStreetMap data with a free tier of **3,000 requests/day** (~90k/month) and no credit card — an order of magnitude more headroom for something the product needs on nearly every request. It reuses `weather.js`'s geocoder so city resolution doesn't burn a second lookup.

All three return live data. `find_flights` and `find_hotels` use unofficial feeds of Skyscanner and Booking.com data, so their prices are indicative snapshots. The tools' own `note` fields say so, and the system prompt (rule 8a) has the agent pass that on together with the booking link, so the user confirms the price and books on the real site.

**Quota-aware by design:** Sky Scrapper and the Booking.com RapidAPI listing both report free tiers in the ~100-500 requests/month range (check your RapidAPI dashboard for current limits). To make the most of them, airport/destination ID lookups are cached for 30 days (they don't change), flight search results for 6 hours, hotel search results for 24 hours (`store/cache.js`, the same TTL-cache module the visa integration uses) — this turns "1 API call per question" into roughly "1 call per unique route or city+date-range per cache window". The system prompt also explicitly tells the agent not to call these speculatively. If a quota runs out mid-month, both tools return `{ok: false, reason}` and the agent is instructed to say so plainly and fall back to `search_travel_info`/general knowledge — never to invent a fare or room rate.

**Getting the keys:** on RapidAPI, subscribe to the FREE plan of all three APIs individually (visa, Sky Scrapper, Booking.com/DataCrawler) — one `RAPIDAPI_KEY` works across all of them once subscribed, but each has its own separate quota. Separately, sign up free at Geoapify (myprojects.geoapify.com, no card) for `GEOAPIFY_API_KEY`. See `.env.example` for direct links. Every one of these is optional at boot — `index.js` warns rather than crashes if a key is missing, and each tool degrades gracefully on its own.

**Personalization:** the agent asks about travel interests (ocean/beaches, mountains, nightlife, culture, food, adventure) before recommending places, if the user hasn't already said what they're into (system prompt rule 6), and for country-level/open-ended requests it names specific cities/regions matching those interests before drilling into tool-backed details for whichever place is chosen (rule 7) — e.g. "Thailand" + "I like the ocean" -> suggests Phuket/Krabi, not just Bangkok by default.

**Visa accuracy (live baseline):** `check_visa_requirements`'s baseline layer calls the [Travel Buddy Visa Requirements API](https://rapidapi.com/TravelBuddyAI/api/visa-requirement) on RapidAPI (`agent/tools/visaRapidApi.js`) instead of relying solely on the bundled static dataset — a live, daily-updated feed covering 200 passports/211 destinations, with structured primary/secondary visa category, stay duration, mandatory pre-arrival registration (e-Arrival etc.), and real embassy/eVisa links. Set `RAPIDAPI_KEY` in `.env` (free tier: ~120-200 requests/month) to enable it; if unset, unauthorized, or the free quota is exhausted, the tool automatically falls back to the static dataset. Results are cached to disk for 48h (`store/cache.js`) since visa categories don't change day to day, which stretches the free quota considerably. **The recent-exceptions news search (layer 2, which covers the Cambodia/Bangladesh case above) always runs and is checked first** — RapidAPI's curated dataset is much better than a static file, but it's still not the same thing as scanning breaking news for a narrow, nationality-specific restriction announced last week.

**Persistent memory:** conversation history for both the web UI and the Telegram bot is saved to disk (`store/sessionStore.js`, `backend/data/store/sessions.json`), so it carries over when the server restarts on the same disk. On Render, attach a persistent disk (paid plans) to keep history across deploys; free instances start with a clean store each time. Conversations stay private to their channel: the web API does not accept Telegram session IDs, and a request without a `sessionId` starts its own conversation. Both routes share the same underlying store (keyed by `sessionId`), so a future "link your Telegram" feature could unify a user's memory across channels without touching this layer. A single JSON file suits a single-instance deploy, and scaling out means swapping `store/jsonStore.js`'s internals for a database such as Postgres without changing any calling code, since every route only touches the small get/set/delete API.

**Rate limiting:** each visitor gets their own allowance on the `/chat` endpoints, counted by IP address, and each Telegram chat gets its own once `TELEGRAM_WEBHOOK_SECRET` is set (until then the webhook is counted by address). The default is 30 requests/minute, configurable via `RATE_LIMIT_PER_MINUTE` (`middleware/rateLimit.js`); pages and `/health` are not counted. On Render the visitor address comes from Cloudflare's `CF-Connecting-IP` header. Simple in-memory fixed-window limiter, no new dependency; fine for a single-instance deploy.

**Render free-tier cold starts:** free instances sleep after ~15 minutes idle and take 30-60s to wake up. `.github/workflows/keep-warm.yml` pings `/health` every 10 minutes via GitHub Actions to keep it warm; add a `RENDER_APP_URL` repo secret (see the workflow file's comments) after you deploy.

## Testing 

```bash
./tests/demo_tests.sh                # or import the Postman collection
```

1. **No tool needed** — "Best season to visit Cox's Bazar?" → direct answer, `toolsUsed: []`
2. **Must call a tool** — "Weather in Bangkok + what should I pack?" → `get_weather_forecast`, then outfit reasoning from real forecast data
3. **Ambiguous** — "I want to go somewhere nice" → agent asks one clarifying question (destination/dates/group/budget); "Do I need a visa?" → agent asks for passport
4. **Failure** — empty message → HTTP 400 with example body; unknown city → graceful "couldn't find that city"; dead API key → agent apologizes, answers from general knowledge and labels it as such

**Demo query** (~10s, calls all core tools):
> "I have a Bangladeshi passport. Plan a 4-day trip to Bangkok for 2 people in August under $600 total: visa, weather, top spots, food, hotels, outfits, budget and itinerary."

**Demo query for flights and hotels** (use future dates):
> "Find me flights from Dhaka to Bangkok on 2027-03-10, returning 2027-03-14, and a hotel for those dates for 2 adults." → exercises `find_flights` and `find_hotels` end to end, including their fallback message if a free-tier quota is exhausted.

## Telegram bot (optional second channel)

The same agent — same tools, same reasoning — is also reachable as a Telegram bot, via `routes/telegram.js`. It's a webhook: Telegram POSTs incoming messages to your server, the agent replies, your server sends the answer back through Telegram's API.

**One-time setup:**
1. Message **@BotFather** on Telegram → `/newbot` → follow the prompts → copy the token it gives you.
2. Put it in `.env`: `TELEGRAM_BOT_TOKEN=<token>`.
3. Deploy the app first (see Render steps below) — Telegram needs a real public HTTPS URL, it will not deliver to `localhost`.
4. Point Telegram at your deployed URL (run this once, from your own terminal):
   ```bash
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=<your-render-url>/webhook/telegram&secret_token=<SECRET>"
   ```
   `<SECRET>` is the value of `TELEGRAM_WEBHOOK_SECRET` (letters, digits, `_` and `-`). Telegram then sends it in the `X-Telegram-Bot-Api-Secret-Token` header on every update, and the server answers any request without it with a 401, so only genuine Telegram messages reach the agent. The check turns on as soon as the variable is set; for a bot that is already live, run this command first, then set the variable.
5. Message your bot on Telegram. It replies using the exact same agent as the web chat.

Optional: set `TELEGRAM_ALLOWED_CHAT_IDS` (comma-separated chat IDs) in `.env`/Render to make the bot private — anyone not on the list gets a polite refusal instead of the agent. Leave blank to allow anyone who finds the bot.

Notes: each Telegram chat gets its own conversation memory, separate from the web UI's sessions. Non-text messages (stickers, photos) are silently ignored rather than erroring. Replies over Telegram's 4096-character limit are trimmed automatically. `/start` sends a welcome message instead of hitting the agent; `/reset` clears that chat's memory (mirrors the web UI's "New trip" button). While the agent is thinking, the bot shows Telegram's native "typing…" indicator (re-sent every 4s, since Telegram only holds it for ~5s per call) instead of leaving the user staring at silence.

## Deploying to Render (free public URL)

1. Push this repo to GitHub (`.env` is git-ignored — good).
2. Render → New → Web Service → connect the repo.
3. Build command: `cd frontend && npm install && npm run build && cd ../backend && npm install` (rebuilds the UI, then installs the backend). Start command: `cd backend && npm start`. Root directory can stay at the repo root.
4. Add env vars in the Render dashboard: `GEMINI_API_KEY`, `TAVILY_API_KEY`, `GEMINI_MODEL`, and — if you want the Telegram bot live — `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` (+ `TELEGRAM_ALLOWED_CHAT_IDS` if private). Also add `RAPIDAPI_KEY` and `GEOAPIFY_API_KEY` to enable live visa/flights/hotels/places — the app runs fine without them, just with those tools falling back.
5. Test `https://<your-app>.onrender.com/health`. Free instances sleep — open `/health` a few minutes before a demo to wake it up.
6. If using Telegram, run the `setWebhook` curl command from the section above once, pointing at this Render URL.

## Request flow

1. Express receives POST /chat and validates input (`routes/chat.js`).
2. The LangChain agent gets the message plus session history.
3. Gemini reads the system prompt + tool schemas and *decides* whether a tool is needed and with what arguments (e.g. extracts `days=4, travelers=2, budget_limit_usd=600` from plain English).
4. LangChain executes the chosen tool; the JSON observation goes back to the model.
5. The model loops (more tools) or writes the final answer.
6. The route logs which tools ran and returns `reply + toolsUsed`.


## Frontend (React + Vite)

A chat UI lives in `frontend/`: suggested-prompt tickets for four test scenarios, streamed responses (text appears token-by-token via `/chat/stream`, not a spinner-then-wall-of-text), tool calls rendering live as **boarding-pass stubs** the instant the agent decides to use them, and a per-response footer showing tool count + response time.

```bash
# development (hot reload; API proxied to localhost:3000)
cd frontend && npm install && npm run dev     # UI on http://localhost:5173

# production: build once, the backend serves it automatically
cd frontend && npm run build                  # then just run the backend
```

A pre-built `frontend/dist/` is included, so `npm start` in `backend/` already serves the full app at http://localhost:3000 — one Render service gives you UI + API on one public URL. (On Render, set build command to `cd frontend && npm install && npm run build && cd ../backend && npm install` and start command to `cd backend && npm start`, or just commit the included dist.)
