/**
 * POST /chat — the main JSON API endpoint.
 *
 * Body:    { "message": "...", "sessionId": "optional-string" }
 * Returns: { reply, toolsUsed, sessionId }
 *
 * Keeps a small in-memory message history per sessionId so follow-up
 * questions ("what about the weather there?") work during the demo.
 */

const { randomUUID } = require("node:crypto");
const express = require("express");
const { HumanMessage, AIMessage } = require("@langchain/core/messages");
const { buildAgent } = require("../agent/agent");
const sessionStore = require("../store/sessionStore");
const { rateLimit } = require("../middleware/rateLimit");

const router = express.Router();
router.use("/chat", rateLimit);

// Conversations are private to whoever holds the sessionId. Telegram's IDs are built
// from chat IDs, which other people can know, so the web API does not accept them.
router.use("/chat", (req, res, next) => {
  if (String((req.body || {}).sessionId).startsWith("telegram:")) {
    return res.status(400).json({ error: "sessionId must not start with 'telegram:'." });
  }
  next();
});

const agent = buildAgent();

// Conversation history now persists to disk via sessionStore (see
// store/sessionStore.js) instead of living only in a process-local Map —
// so a Render restart/redeploy or a crash no longer wipes every user's
// in-progress trip conversation.
const MAX_HISTORY_MESSAGES = 20;

router.post("/chat", async (req, res) => {
  const started = Date.now();
  const { message } = req.body || {};
  const sessionId = (req.body || {}).sessionId || randomUUID();

  // --- input validation (the "invalid input" failure scenario) ---
  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({
      error: "Request body must include a non-empty string field 'message'.",
      example: { message: "Plan a 4-day trip to Bangkok for 2 people", sessionId: "my-trip" },
    });
  }
  if (message.length > 2000) {
    return res.status(400).json({ error: "message is too long (max 2000 characters)." });
  }

  const history = sessionStore.getHistory(sessionId);

  try {
    const result = await agent.invoke({
      messages: [...history, new HumanMessage(message.trim())],
    });

    const messages = result.messages || [];
    const reply = messages.length ? messages[messages.length - 1].content : "";

    // Which tools did the agent decide to call? (for logs + demo explanation)
    const priorCount = history.length;
    const toolsUsed = messages
      .slice(priorCount)
      .filter((m) => Array.isArray(m.tool_calls) && m.tool_calls.length)
      .flatMap((m) => m.tool_calls.map((tc) => ({ tool: tc.name, input: tc.args })));

    sessionStore.saveHistory(sessionId, messages.slice(-MAX_HISTORY_MESSAGES));

    console.log(
      `[chat] session=${sessionId} tools=[${toolsUsed.map((t) => t.tool).join(", ") || "none"}] ` +
      `took=${Date.now() - started}ms`
    );

    return res.json({ reply, toolsUsed, sessionId });
  } catch (err) {
    // --- the "API error" failure scenario, handled gracefully ---
    console.error(`[chat] session=${sessionId} ERROR after ${Date.now() - started}ms:`, err.message);
    // The full error stays in the server log above; visitors get a short message.
    return res.status(502).json({
      error: "The agent hit a problem while processing your request. Please try again; if it keeps happening, the server log has the details.",
    });
  }
});

// Simple reset for demos: start a fresh conversation
router.post("/chat/reset", (req, res) => {
  const { sessionId = "default" } = req.body || {};
  sessionStore.resetHistory(sessionId);
  res.json({ ok: true, sessionId });
});

/**
 * POST /chat/stream — same agent, same tools, same persistent sessionStore as /chat,
 * but streamed token-by-token over Server-Sent Events so the web UI feels
 * instant instead of showing a spinner for 5-10s. Used by the React frontend;
 * /chat stays plain request/response for curl, Postman, and tests/demo_tests.sh.
 *
 * Events sent: "tool_start" (agent decided to call a tool), "token" (a chunk
 * of the final answer), "done" (final reply + toolsUsed + sessionId), and
 * "error" (something broke mid-stream — SSE can't change the HTTP status
 * once headers are sent, so errors are delivered as an event instead).
 */
router.post("/chat/stream", async (req, res) => {
  const started = Date.now();
  const { message } = req.body || {};
  const sessionId = (req.body || {}).sessionId || randomUUID();

  if (!message || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({
      error: "Request body must include a non-empty string field 'message'.",
      example: { message: "Plan a 4-day trip to Bangkok for 2 people", sessionId: "my-trip" },
    });
  }
  if (message.length > 2000) {
    return res.status(400).json({ error: "message is too long (max 2000 characters)." });
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // disable proxy buffering (nginx/Render) so chunks flush immediately
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const history = sessionStore.getHistory(sessionId);
  const toolsUsed = [];
  let buf = "";

  try {
    const stream = await agent.streamEvents(
      { messages: [...history, new HumanMessage(message.trim())] },
      { version: "v2" }
    );

    for await (const event of stream) {
      if (event.event === "on_tool_start") {
        let input = event.data.input;
        // streamEvents wraps tool args as { input: "<json string>" } — unwrap + parse.
        if (input && typeof input === "object" && typeof input.input === "string") {
          try {
            input = JSON.parse(input.input);
          } catch {
            input = input.input;
          }
        } else if (typeof input === "string") {
          try {
            input = JSON.parse(input);
          } catch {
            /* keep raw string if it isn't JSON */
          }
        }
        const call = { tool: event.name, input };
        toolsUsed.push(call);
        send("tool_start", call);
      } else if (event.event === "on_chat_model_stream") {
        const text = event.data.chunk && event.data.chunk.content;
        if (text) {
          buf += text;
          send("token", { text });
        }
      }
    }

    // Simplified memory: store the human turn + the final natural-language
    // answer only (not the raw tool-call plumbing). This is enough for
    // follow-up questions and keeps history small; /chat's non-streaming
    // path still keeps the full message trace for its own sessions.
    const nextHistory = [...history, new HumanMessage(message.trim()), new AIMessage(buf)];
    sessionStore.saveHistory(sessionId, nextHistory.slice(-MAX_HISTORY_MESSAGES));

    console.log(
      `[chat/stream] session=${sessionId} tools=[${toolsUsed.map((t) => t.tool).join(", ") || "none"}] ` +
      `took=${Date.now() - started}ms`
    );

    send("done", { reply: buf, toolsUsed, sessionId });
  } catch (err) {
    console.error(`[chat/stream] session=${sessionId} ERROR after ${Date.now() - started}ms:`, err.message);
    send("error", {
      error: "The agent hit a problem while processing your request. Please try again; if it keeps happening, the server log has the details.",
    });
  } finally {
    res.end();
  }
});

module.exports = router;
