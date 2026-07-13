# TripMate

**Project Report, Compliance Mapping and Defense Prep (v3)**
Aligned with the final submitted codebase (search-only travel data edition).

**Team:** Shahad Islam Mugdho (022) · Raiyan Razi Rahman (026) · Prangon Sarwar (046)

---

## Table of Contents

1. [The Project Report (Beginner-Friendly)](#section-1-the-project-report-beginner-friendly)
2. [Compliance and Instruction Mapping](#section-2-compliance-and-instruction-mapping)
3. [Q&A and Interview Prep](#section-3-qa-and-interview-prep)

---

## Section 1: The Project Report 

### 1.1 What TripMate is, in one paragraph

TripMate is an AI agent, not a chatbot. You tell it where you want to go, and it works out what facts it needs, goes and fetches them for real (live weather, real places on a map, current visa rules, and live flight fares and hotel prices), does the budget math with actual code, and then writes you a day-by-day plan built from that verified data. It is reachable three ways: a web chat app, a Telegram bot, and a raw API, and all three run through the exact same underlying "brain." One important change from the previous version of this report: TripMate no longer books anything inside the app. It finds real prices and hands you a direct link to the real booking site (Skyscanner or Booking.com) so you can verify and pay there yourself. Why that changed is one of the best stories in this project, and it is told in full in part 1.4 below.

### 1.2 The basics, explained from zero

**What is an LLM?** A large language model (here, Google's Gemini) is a program that reads text and writes text. On its own it only knows what it absorbed during training, which means it can be out of date or simply wrong about live facts like today's airfare.

**What is an agent?** An agent wraps an LLM in a loop: think, decide whether a tool is needed, call the tool, read the result, and think again, repeating until it can answer from verified information. A plain chatbot only ever does the "talk" part. The loop is what the whole course is about, and every feature below plugs into it.

**What is a tool?** A tool is an ordinary function the agent is allowed to call, described to the model with a name and a schema (a formal list of the arguments it takes). The model never runs code itself; it outputs "I want to call find_flights with origin Dhaka, destination Bangkok, date 2026-08-10," the framework runs the real function, and the text result is fed back into the model's context.

**The stack:** Node.js (the JavaScript runtime the server runs on), Express (the web framework that exposes our API endpoints), and LangChain (the agent framework whose `createAgent` function wires the model, the prompt, and the tools into that reasoning loop). The frontend is React with Vite, which the faculty marked optional but encouraged.

### 1.3 The seven tools, current lineup

The agent has seven registered tools. Three of them changed since the previous report, so read this list as the authoritative one.

- **`get_weather_forecast`** · Open-Meteo, completely free with no key. Turns a city name into coordinates, then returns a multi-day forecast. The model derives packing and outfit advice from those real numbers instead of guessing.
- **`search_travel_info`** · Tavily web search with three framings (attractions, food, hotels). The general-purpose fallback whenever a richer tool is unavailable, and the source of opinionated "best of" style recommendations.
- **`check_visa_requirements`** · The safety-critical tool, on its fourth design iteration. Unchanged in this version; the full story is in part 1.5.
- **`calculate_trip_budget`** · A plain JavaScript function. The model extracts the numbers from your sentence, deterministic code does the arithmetic, because language models cannot be trusted to multiply reliably.
- **`find_places`** · Real restaurants, cafes, attractions, and nightlife near a city, with actual names, addresses, and coordinates, from OpenStreetMap through the Geoapify Places API (free, roughly 3,000 requests a day). This is directory data for maps, not curated reviews, and the prompt tells the model not to present it as if it were reviewed picks. Results cache for 7 days.
- **`find_flights`** · NEW replacement. Live flight fares through the "Sky Scrapper" listing on RapidAPI, an unofficial but actively maintained feed of Skyscanner's own public search results. It first resolves the city to Skyscanner's internal airport IDs (cached 30 days, since airports do not move), then fetches fares (cached 6 hours, since fares do). Every result carries a `booking_link` straight to the real Skyscanner page.
- **`find_hotels`** · NEW replacement. Live hotel prices and availability through a "Booking.com" listing on RapidAPI (the DataCrawler host). Same two-step shape: resolve the city to a destination ID (cached 30 days), then search rooms for the given dates (cached 24 hours). Every result carries a `booking_link` to the real Booking.com search.

**A note on RapidAPI:** RapidAPI is a marketplace where one account key works across many third-party APIs. One single `RAPIDAPI_KEY` in our configuration now powers three tools (the visa baseline, flights, and hotels), but each API has its own separate small free quota (roughly 100 to 500 requests a month each), and you must subscribe to each listing's free plan individually. If the key is missing or any quota runs out, each tool falls back gracefully rather than crashing: visa falls back to the bundled static dataset, and flights and hotels return an honest "not available right now" that the agent passes on, with general web search as the backup.

### 1.4 The headline change: booking is out, live search links are in

The previous version integrated Duffel, a provider whose test mode let the app run a full in-app booking flow (search, tap Book Now, fill in details, receive a confirmation reference) using simulated airlines and simulated money. That entire subsystem has been removed in the final version: the Duffel client, the hotel-stays tool built on it, the `/booking/flights/confirm` and `/booking/stays/confirm` endpoints, the frontend's Book Now button and passenger form, and the Telegram deep-link buttons that pointed at them. In their place sit the two new search tools described above.

**The trade, stated plainly:** Duffel gave a real booking mechanism but fake inventory; its test mode returns simulated airlines and simulated hotels, and switching to real inventory requires a business verification process, real up-front money in a Duffel balance, a payment collector such as Stripe, and seller-of-travel legal compliance. The new feeds are the mirror image: real inventory but no booking mechanism. Sky Scrapper and the Booking.com listing return today's actual fares and actual hotel prices for real airlines and properties, and the user books on the real site through the link we hand them. For a class demo whose grading rewards a live, working, truthful system, real data you can verify on the spot beats a simulated purchase, and it removes an entire category of risk (an AI anywhere near a payment path) instead of merely gating it.

**Honest caveats we surface, not hide:** both feeds are unofficial, third-party-maintained wrappers around the platforms' public search results, not official partnerships. The system prompt therefore forces two behaviours: prices are always presented as indicative snapshots rather than guarantees, with the booking link included so the user verifies on the real site before paying; and if a feed fails or its quota is gone, the agent says so plainly and falls back to general knowledge clearly labelled as unverified, never silently substituting an invented number.

**Quota discipline in the prompt itself:** rule 8a of the system prompt instructs the model to never call flights or hotels speculatively, to call each at most once per unique route or city-and-date combination in a conversation, and only once it has real dates and a real origin. Combined with the caching layer, this stretches quotas of about a hundred requests a month into something a demo season can actually live on.

### 1.5 The visa engine, unchanged and still the best story

This part is identical to the previous version, summarised here because it remains the strongest engineering narrative in the defense.

- **The origin:** a single naive web search once made the agent wrongly claim Bangladeshi travellers get a Thailand visa on arrival, a confirmed hallucination that could get a person turned away at a border.
- **Layer 1, baseline:** a deterministic lookup of the general policy for a passport and destination pair. It first tries a live daily-updated feed (the Travel Buddy visa API on RapidAPI, covering roughly 200 passports against 211 destinations, cached for 48 hours), and falls back automatically to a bundled static dataset file if the key or quota is missing.
- **Layer 2, the actual fix:** a dedicated, news-flavoured search (two differently worded queries run in parallel, restricted to roughly the last year) hunting specifically for recent nationality-targeted suspensions or restrictions, the kind of narrow carve-out a periodically refreshed dataset cannot catch (the real example: Cambodia's general visa-on-arrival policy versus a 2026 notice restricting Bangladeshi nationals specifically). If this layer finds something credible, the prompt instructs the model to let it override the baseline.
- **Layer 3, details:** a general search for fees, documents, and process, flagged when the source looks official (embassy or government domains), and never treated as authoritative on the visa category itself.
- Every visa answer ends with the same instruction to the user: confirm this exact passport and destination combination with the embassy close to the travel date, because nationality-specific exceptions change with little notice. Known limitation, stated honestly: a notice that only ever surfaces on a poorly indexed platform such as a Facebook post is invisible to any search API.

### 1.6 Reliability and cost engineering, all still present

- **Persistent memory:** every conversation is saved to a file on disk through a shared session store, so a server restart or redeploy no longer wipes anyone's chat. Reads stay in fast memory; writes are batched (several updates collapse into one disk write about half a second later) and written atomically (to a temporary file first, then renamed), so a crash cannot leave a half-written file.
- **Rate limiting:** a small dependency-free limiter caps requests at 30 per minute per visitor IP, answering HTTP 429 with a Retry-After header when exceeded, so nobody who finds the public URL can burn our free-tier quotas.
- **Caching:** one generic disk cache module now serves five different data types with five deliberate lifetimes: visa 48 hours, places 7 days, airport IDs 30 days, flight fares 6 hours, destination IDs 30 days, hotel prices 24 hours. The lifetime matches how fast each kind of fact actually changes, which is the whole idea.
- **Retry with backoff:** transient network failures on tool calls retry automatically before surfacing.
- **Graceful startup:** only the two truly required keys (Gemini and Tavily) are fatal if missing. The optional keys (RapidAPI, Geoapify, Telegram) produce a clear console warning explaining exactly which tools will fall back, and the app runs fine without them.
- **Always warm:** a scheduled GitHub Actions workflow pings the health endpoint every 10 minutes so the free Render instance never sleeps into a 60-second cold start on demo day.

### 1.7 What the user actually sees

The web app streams the agent's answer as it is written, shows a small "boarding pass" chip for every tool call the agent made (with the exact arguments the model extracted), and reports how many tools were used and how long the reply took. Because the in-app booking form is gone, flight and hotel results now arrive as part of the agent's normal prose with their booking links, rather than as separate interactive offer cards. The Telegram bot gives the same answers in chat-bubble form. The raw API returns the reply plus a `toolsUsed` array on every response, which is how we prove on a projector that the system is genuinely agentic rather than claiming it.

---

## Section 2: Compliance and Instruction Mapping

Each row maps a requirement from the faculty handout to exactly how the final submitted version satisfies it.

| Handout ref | Requirement | How the final version satisfies it |
|---|---|---|
| Section 2 | A reasoning agent, not a chatbot UI or a prompt wrapper | Seven real tools behind one LangChain reasoning loop. Every reply returns a `toolsUsed` array, so agentic behaviour is provable live, not claimed. |
| Section 3 | The mental model: request, controller interprets, LLM reasons, tool decision, execution, observation, final answer | Implemented literally: Express receives the request, LangChain's `createAgent` is the controller, Gemini reasons and decides, tools execute and return observations, the loop repeats until the final answer. |
| Section 4 | Backend-first; Node.js with Express and LangChain; React optional | The backend is fully self-sufficient and testable with curl or Postman alone. React with Vite exists as the optional layer on top, added only after the backend was stable. |
| Section 5 | Recommended folder structure: `agent/`, `routes/`, `index.js`, `.env` | Followed exactly, with natural extensions (`middleware/`, `store/`, `agent/data/`) that grow the pattern rather than depart from it. The removed booking route makes `routes/` smaller than the previous version, not different in shape. |
| Section 6 | Development workflow: server first, /chat endpoint, connect LLM, agent prompt, at least one tool, test with Postman before UI | The commit history tells this exact story in order: core agent and chat endpoint, then tools added one at a time, each tested through the API before the frontend saw it, then iterative replacements (the flights and hotels pivot) on top of a working base. |
| Section 6.5 | Register at least one tool (Tavily is fine) | Seven registered tools, including Tavily itself, three RapidAPI integrations, Geoapify, Open-Meteo, and one custom pure-code tool. |
| Section 7 | Four test scenarios: no tool, must call a tool, ambiguous, failure | All four scripted in `tests/demo_tests.sh` and a Postman collection. No-tool: best season questions. Must-call: weather plus packing. Ambiguous: the agent asks one clarifying question, and the visa tool's required passport argument forces clarification by design. Failure: empty input returns HTTP 400, an unknown city gets a polite correction, a dead key gets an honest fallback answer. |
| Section 8 | Public URL on demo day | Deployed on Render from GitHub, protected by the rate limiter, and kept awake by a scheduled GitHub Actions ping every 10 minutes so the free instance never cold-starts mid-demo. |
| Section 9 | Rubric: architecture 30, live demo 50, Q&A 20; every member explains the full system | This document exists for exactly that: Section 1 gives every member the full beginner-to-deep walkthrough, and Section 3 rehearses the probable questions. |
| Section 11 | Checklist: role defined, API runs, agent initializes, tool integrated and tested, logs and error handling, public URL, end-to-end explanation | Agent role is pinned in the system prompt; morgan logs every request and the chat route logs every tool call with timing; every external tool returns a uniform ok true-or-false shape with a plain-language reason on failure; startup prints clear warnings for optional missing keys instead of crashing. |
| Section 12 | Faculty advice: understand why the agent behaves as it does; iterate through debugging | The project's two best stories are exactly this: the visa hallucination that became a three-layer verification design, and the booking pivot where a simulated-money flow was consciously traded for real live data with honest booking links. |

One extra row we volunteer proactively: every paid or quota-limited integration (RapidAPI visa, flights, hotels, Geoapify) ships with a documented automatic fallback, so no external service is a hard dependency. The system degrades honestly instead of breaking, which is the engineering discipline the faculty's closing advice points at.

---

## Section 3: Q&A and Interview Prep

Grouped by how likely they are to come up. Answers are written the way you would actually say them out loud.

### Part A: The core system 

**Q: Walk me through what happens when I send a message.**
A: Your message hits our Express server's /chat endpoint, which first validates it and applies the rate limit. It is then handed, along with your conversation history from the session store, to the LangChain agent. Gemini reads the system prompt, your message, and the schemas of the seven tools, and decides: answer directly, ask a clarifying question, or call a tool. If it calls one, the framework runs the real function, feeds the result back in, and the model keeps reasoning, looping until it writes the final answer. The reply comes back with a `toolsUsed` list so you can see exactly which tools it chose and with what arguments.

**Q: Why is this an agent and not a chatbot?**
A: A chatbot only generates text from what the model memorised in training. Our system pauses mid-reasoning, decides it lacks a fact, fetches it from the real world, reads the result, and continues. Concretely: ask about Bangkok weather and the numbers in the answer came from Open-Meteo seconds ago, not from the model's memory. The `toolsUsed` array on every response is the proof.

**Q: Why Gemini when the handout names OpenAI?**
A: The OpenAI API has no free tier, and this was a zero-budget build. Gemini's free tier made it possible, and we benchmarked three Gemini models on the same key: one had zero free quota for new keys, one took over fifty seconds per call, and gemini-flash-lite-latest answered in under a second with reliable tool calling, so that is the one in production. Because LangChain abstracts the provider, swapping to OpenAI is about a three-line change.

**Q: Why is the budget a tool instead of letting the model calculate?**
A: Language models are unreliable at arithmetic. So the model does what it is good at, extracting the numbers from a plain-English sentence, and a deterministic JavaScript function does what code is good at, the actual math. The result is auditable and repeatable.

### Part B: The pivot away from in-app booking (expect this if anyone saw the earlier version)

**Q: The earlier version could book flights. Why did you remove that?**
A: We traded a booking mechanism with fake inventory for real inventory without a booking mechanism, and for a live demo that is the better side of the trade. The old provider's free mode books simulated airlines with simulated money; making it real requires business verification, up-front funds, a payment collector, and travel-seller legal compliance, none of which belongs in a class project. The new feeds return today's actual fares and actual hotel prices, and we hand the user a direct link to the real Skyscanner or Booking.com page to verify and pay there.

It also removes a whole risk category instead of merely gating it: previously we kept the AI away from the payment step by architecture; now there is no payment step at all. The principle survived the pivot: the AI finds and verifies, the human decides and pays, just on the platform's own site now.

**Q: Are the flight and hotel prices real?**
A: Yes, they are live snapshots of Skyscanner's and Booking.com's own public search results, fetched through unofficial third-party feeds on RapidAPI. Because they are unofficial, the agent is instructed to always present them as indicative rather than guaranteed and to include the booking link so you confirm on the real site before paying. It never invents a number: if the feed is down or the quota is gone, it says so plainly and falls back to general guidance clearly labelled as unverified.

**Q: What happens when your tiny free quotas run out?**
A: Three defences. First, the prompt itself: rule 8a forbids speculative calls and allows at most one flights or hotels call per unique route and date in a conversation. Second, caching with lifetimes matched to how fast each fact changes: airport and destination IDs for 30 days, hotel prices for 24 hours, fares for 6 hours, so repeat questions cost zero quota. Third, honest degradation: on quota exhaustion the tool returns ok false with a reason, and the agent tells you live fares are not available right now instead of pretending.

**Q: Why unofficial APIs instead of the official ones?**
A: Because the official ones are closed. Skyscanner's partner API is limited to approved travel agencies, and Booking.com's requires a weeks-long business review. There is no self-serve free tier for real fares anywhere; the RapidAPI listings are the practical alternative, and we compensate for their unofficial status with the honesty rules above.

### Part C: The visa engine

**Q: Why is your visa tool three layers instead of one search?**
A: Because we caught it hallucinating with one search: it wrongly told a Bangladeshi traveller Thailand offers visa on arrival. The fix was a deterministic baseline lookup, which then exposed a subtler gap: narrow, recent, nationality-specific exceptions (Cambodia's general visa-on-arrival policy versus a notice restricting Bangladeshi nationals specifically) that no periodically refreshed dataset can catch. So layer two is a dedicated news-style search hunting exactly that class of notice, and the prompt tells the model to check it first and let it override the baseline. Layer three fetches fees and documents but is never trusted on the category itself.

**Q: Is the visa data live or static?**
A: Both, by design. The baseline first tries a daily-updated feed covering about 200 passports against 211 destinations, cached 48 hours to respect its small quota, and falls back automatically to a bundled static dataset if the key or quota is missing. Neither is a live news scanner, which is exactly why layer two exists and stays the actual fix.

### Part D: Reliability, testing, and operations

**Q: What happens if the server restarts mid-demo?**
A: Nothing visible. Conversations persist to disk through the session store, so a restart or redeploy no longer wipes memory. Reads still come from fast in-memory copies; only writes touch the disk, batched and written atomically so a crash cannot corrupt the file. We are upfront that a single JSON file is a demo-scale solution: it sits behind a small get-set-delete interface so swapping in a real database later touches nothing else.

**Q: Show me your four required test scenarios.**
A: They are scripted in `tests/demo_tests.sh` and a Postman collection. A no-tool question like the best season for Cox's Bazar answers directly with an empty `toolsUsed`. A must-call question like Bangkok weather plus what to pack calls the weather tool and derives outfits from real numbers. An ambiguous request like "I want to go somewhere nice" gets one clarifying question, and asking about a visa without stating your passport forces the agent to ask, because the tool's schema makes passport a required argument. For failure, an empty message returns HTTP 400 with an example body, a nonsense city gets a polite correction, and a dead key gets an honest fallback answer instead of a crash.

**Q: How do you control cost?**
A: Cheapest capable model chosen by benchmark, low temperature, conversation history capped, and search snippets truncated before they enter the model's context. The cache means repeat questions cost zero tokens and zero quota. The rate limiter caps worst-case abuse at 30 requests a minute per IP. And routing rules in the prompt prefer the generous free tools over the scarce ones. The single biggest saving is architectural: caching plus deterministic tools means many requests never touch the expensive path at all.

**Q: What is your honest assessment of the agent's performance?**
A: Fast and observable: one to two seconds without tools, around three with one tool, five to ten for a full multi-tool plan. Tool selection and argument extraction are reliable. Its two honest weaknesses: we ride small free-tier limits, mitigated by caching and rate limiting, and a small fast model occasionally needed explicit prompt rules to keep formatting and citations consistent. Its worst historical failure, the visa hallucination, was engineered away rather than patched.

### Part E: Things to be ready for if someone reads the code closely

**Q: I see stores and middleware folders that are not in the handout's structure. Why?**
A: The handout's structure is the skeleton and we kept it exactly: agent logic in `agent/`, endpoints in `routes/`, entry in `index.js`, secrets in `.env`. The extra folders are natural growth, cross-cutting concerns like rate limiting and persistence that belong to neither the agent nor a single route. They extend the pattern rather than break it.

**Q: Your file comments mention things that no longer exist, like Duffel. Is the documentation stale?**
A: Mostly it is current, and where it drifted we know exactly where. A comment written during the booking era can reference the old design; the code itself is consistent. It is the normal, honest artifact of a project that iterated quickly, and we would rather show real iteration with small documentation drift than a history rewritten to look clean.

**Q: What would you build next?**
A: Three things. Swap the JSON session store for Postgres behind the same interface. Add rolling summarisation of old conversation history instead of truncation, so long chats keep context cheaply. And if the system ever needed to scale into a team of agents, promote it to a LangGraph supervisor graph, which is incremental for us because LangChain's `createAgent` already runs on LangGraph underneath.
