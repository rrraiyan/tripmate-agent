/**
 * POST /webhook/telegram — direct Telegram Bot integration (no n8n needed).
 *
 * Telegram calls this URL every time someone messages your bot. This route:
 *   1. Acknowledges Telegram immediately (Telegram expects a fast 200)
 *   2. Runs the SAME LangChain agent used by /chat
 *   3. Sends the agent's reply back to the user via Telegram's API
 *
 * One-time setup after deploying, run once from your own terminal
 * (replace <TOKEN>, <YOUR_RENDER_URL> and <SECRET>, the value of
 * TELEGRAM_WEBHOOK_SECRET):
 *
 *   curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=<YOUR_RENDER_URL>/webhook/telegram&secret_token=<SECRET>"
 *
 * Requires TELEGRAM_BOT_TOKEN in .env (get it from @BotFather on Telegram).
 */

const crypto = require("crypto");
const express = require("express");
const { HumanMessage } = require("@langchain/core/messages");
const { buildAgent } = require("../agent/agent");
const sessionStore = require("../store/sessionStore");
const { rateLimit, hit } = require("../middleware/rateLimit");

const router = express.Router();
const agent = buildAgent();

// One conversation history per Telegram chat, same idea as sessionId in
// /chat — and now backed by the SAME persistent store (see
// store/sessionStore.js), so it survives restarts and shares its storage
// layer with the web UI's sessions.
const MAX_HISTORY_MESSAGES = 20;

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_API = TELEGRAM_TOKEN ? `https://api.telegram.org/bot${TELEGRAM_TOKEN}` : null;

// --- Private bot allowlist ---
// Set TELEGRAM_ALLOWED_CHAT_IDS in .env as a comma-separated list, e.g. "111111111,222222222"
// Leave it unset/empty to allow anyone (open bot).
const ALLOWED_CHAT_IDS = (process.env.TELEGRAM_ALLOWED_CHAT_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// --- Webhook authentication ---
// When TELEGRAM_WEBHOOK_SECRET is set, only requests carrying Telegram's
// X-Telegram-Bot-Api-Secret-Token header with that value are processed.
// Telegram adds the header itself once the webhook is registered with
// secret_token, so bot users are unaffected; forged requests get a 401.
const WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();

function hasValidSecret(req) {
  if (!WEBHOOK_SECRET) return true;
  const given = Buffer.from(String(req.get("X-Telegram-Bot-Api-Secret-Token") || ""));
  const expected = Buffer.from(WEBHOOK_SECRET);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function isAllowed(chatId) {
  if (ALLOWED_CHAT_IDS.length === 0) return true; // no allowlist configured = open to everyone
  return ALLOWED_CHAT_IDS.includes(String(chatId));
}

// --- Convert Gemini's Markdown into something Telegram can actually render ---
// Telegram's "Markdown" parse mode only understands: *bold*, _italic_, `code`,
// ```pre```, [text](url). It has no header syntax and, importantly, NO table
// support at all — GFM tables just show up as raw pipe characters otherwise.
function toTelegramMarkdown(md) {
  if (!md) return md;
  let text = md;

  // Strip stray non-printable/private-use unicode characters Gemini
  // occasionally emits (e.g. U+FFFC object-replacement-character) — these
  // don't render as anything useful and can confuse downstream parsing.
  text = text.replace(/[\uFFFC\uFEFF\u200B-\u200D]/g, "");

  // Unwrap markdown links to plain "label (url)" text instead of Telegram's
  // [label](url) hyperlink syntax. This looks slightly less fancy but is
  // immune to a whole class of failures: Gemini occasionally generates
  // malformed/nested link brackets (seen in testing — e.g.
  // "[label]([url)](url)"), and a single malformed link like that breaks
  // Telegram's parser for the ENTIRE message, not just that one link.
  // Repeated passes progressively unwrap nested/malformed constructs.
  for (let i = 0; i < 3; i++) {
    const before = text;
    text = text.replace(/\[([^\[\]]*)\]\(([^()]*)\)/g, (_, label, url) => `${label} (${url})`);
    if (text === before) break;
  }
  // Safety net: any brackets left over at this point are leftover corruption
  // (not a valid link we can parse), not something worth showing raw — a
  // stray unmatched "[" or "]" is exactly what breaks Telegram's parser.
  text = text.replace(/[\[\]]/g, "");
  // Stray leftover punctuation fragments from malformed nested links (e.g.
  // a dangling "*)" after unwrapping) — harmless-looking but ugly; drop them.
  text = text.replace(/\*\)/g, "");

  // GFM tables -> a monospaced text block (code blocks aren't re-parsed for
  // markdown, so this is also immune to the entity-matching issues below).
  text = text.replace(/(^\|.+\|\r?\n\|[\s:|-]+\|\r?\n(?:\|.*\|\r?\n?)*)/gm, (block) => {
    const rows = block
      .trim()
      .split("\n")
      .filter((line) => !/^\|[\s:|-]+\|$/.test(line.trim())) // drop the |---|---| separator row
      .map((line) =>
        line
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((cell) => cell.trim().replace(/\*\*(.+?)\*\*/g, "$1")) // bold does nothing inside a code block — strip it so column widths line up
      );
    if (rows.length === 0) return block;
    const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => (r[col] || "").length)));
    const rendered = rows.map((r) => r.map((cell, i) => (cell || "").padEnd(widths[i])).join("  ")).join("\n");
    return "```\n" + rendered + "\n```\n";
  });

  // Headers (#, ##, ### ...) -> a bold line — Telegram has no header syntax
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");

  // Bullet markers "* item" / "- item" -> "• item". Converting these away
  // from "*" matters: a lone unmatched "*" elsewhere in the message makes
  // Telegram reject the ENTIRE message with a "can't parse entities" error.
  text = text.replace(/^(\s*)[*-]\s+/gm, "$1• ");

  // GFM bold (**text**) -> Telegram bold (*text*)
  text = text.replace(/\*\*(.+?)\*\*/g, "*$1*");

  return text;
}

// Last-resort plain text: strip markdown syntax characters entirely rather
// than showing raw asterisks/hashes/pipes if the Markdown attempt fails.
function toPlainText(md) {
  if (!md) return md;
  return md
    .replace(/[\uFFFC\uFEFF\u200B-\u200D]/g, "")
    .replace(/\[([^\[\]]*)\]\(([^()]*)\)/g, "$1 ($2)")
    .replace(/[\[\]]/g, "")
    .replace(/\*\)/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^(\s*)[*-]\s+/gm, "$1- ")
    .replace(/^\|[\s:|-]+\|$/gm, "") // drop table separator rows
    .replace(/\|/g, "  ");
}

async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_API) {
    console.error("[telegram] TELEGRAM_BOT_TOKEN is not set — cannot send reply.");
    return;
  }
  // Telegram messages have a 4096 character limit; trim defensively.
  const raw = text || "Sorry, I couldn't generate a reply.";
  const safeText = raw.length > 4000 ? raw.slice(0, 4000) + "\n\n[truncated]" : raw;

  async function attempt(body) {
    try {
      const res = await fetch(`${TELEGRAM_API}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok && data.ok, description: data.description };
    } catch (err) {
      return { ok: false, description: err.message };
    }
  }

  // Try formatted Markdown first. If Telegram still can't parse it (some
  // edge case the converter above didn't catch), fall back to cleaned-up
  // plain text — not the raw original — so the user still gets something
  // readable instead of a wall of asterisks and pipes.
  const first = await attempt({ chat_id: chatId, text: toTelegramMarkdown(safeText), parse_mode: "Markdown" });
  if (first.ok) return;

  console.warn(`[telegram] Markdown send failed (${first.description}) — retrying as plain text`);
  const second = await attempt({ chat_id: chatId, text: toPlainText(safeText) });
  if (!second.ok) {
    console.error(`[telegram] Plain-text fallback also failed: ${second.description}`);
  }
}

// Tells Telegram to show "TripMate is typing..." in the chat. The indicator
// only lasts ~5s per call, so while the agent is thinking (often 5-10s,
// longer for a full multi-tool trip plan) this needs to be re-sent every
// few seconds — startTypingLoop() below handles that automatically.
async function sendChatAction(chatId, action = "typing") {
  if (!TELEGRAM_API) return;
  try {
    await fetch(`${TELEGRAM_API}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
  } catch (err) {
    console.error("[telegram] Failed to send chat action:", err.message);
  }
}

function startTypingLoop(chatId) {
  sendChatAction(chatId, "typing");
  const interval = setInterval(() => sendChatAction(chatId, "typing"), 4000);
  return () => clearInterval(interval);
}

const WELCOME_MESSAGE =
  "Hi, I'm TripMate! I plan trips end-to-end: visas, weather, top spots, food, hotels, " +
  "packing advice, budget, and a day-by-day itinerary.\n\n" +
  "Just tell me where you want to go — for example:\n" +
  '"I have a Bangladeshi passport, plan a 4-day trip to Bangkok for 2 people under $600."\n\n' +
  "Send /reset any time to start a fresh conversation.";

// Chat IDs can only be trusted once requests are authenticated; until then the
// webhook is limited by address, like /chat.
if (!WEBHOOK_SECRET) router.use("/webhook/telegram", rateLimit);

router.post("/webhook/telegram", async (req, res) => {
  if (!hasValidSecret(req)) {
    console.warn("[telegram] rejected webhook request with a missing or wrong secret token");
    return res.sendStatus(401);
  }

  // Respond to Telegram right away — it doesn't wait for the agent to finish.
  res.sendStatus(200);

  const update = req.body;
  const message = update && update.message;

  // Ignore non-text updates (stickers, photos, edited messages, etc.)
  if (!message || typeof message.text !== "string" || !message.chat) return;

  const chatId = message.chat.id;
  const text = message.text.trim();

  if (!isAllowed(chatId)) {
    console.log(`[telegram] chat=${chatId} BLOCKED — not on allowlist`);
    await sendTelegramMessage(chatId, "Sorry, this bot is private and not available to you.");
    return;
  }

  const sessionId = `telegram:${chatId}`;

  // --- slash commands, handled without touching the agent ---
  if (text === "/start") {
    await sendTelegramMessage(chatId, WELCOME_MESSAGE);
    return;
  }
  if (text === "/reset") {
    sessionStore.resetHistory(sessionId);
    await sendTelegramMessage(chatId, "Fresh start! What trip should we plan?");
    return;
  }

  const waitSec = WEBHOOK_SECRET ? hit(sessionId) : 0;
  if (waitSec) {
    await sendTelegramMessage(chatId, `You're sending messages quickly! Please wait ${waitSec}s and try again.`);
    return;
  }

  const started = Date.now();
  const stopTyping = startTypingLoop(chatId);

  try {
    const history = sessionStore.getHistory(sessionId);
    const result = await agent.invoke({
      messages: [...history, new HumanMessage(text)],
    });

    const messages = result.messages || [];
    const reply = messages.length ? messages[messages.length - 1].content : "Sorry, I couldn't generate a reply.";

    sessionStore.saveHistory(sessionId, messages.slice(-MAX_HISTORY_MESSAGES));

    console.log(`[telegram] chat=${chatId} took=${Date.now() - started}ms`);
    await sendTelegramMessage(chatId, reply);
  } catch (err) {
    console.error(`[telegram] chat=${chatId} ERROR after ${Date.now() - started}ms:`, err.message);
    await sendTelegramMessage(chatId, "Sorry, I hit an error processing that. Please try again in a moment.");
  } finally {
    stopTyping();
  }
});

module.exports = router;
