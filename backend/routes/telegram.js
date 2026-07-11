/**
 * POST /webhook/telegram — direct Telegram Bot integration (no n8n needed).
 *
 * Telegram calls this URL every time someone messages your bot. This route:
 *   1. Acknowledges Telegram immediately (Telegram expects a fast 200)
 *   2. Runs the SAME LangChain agent used by /chat
 *   3. Sends the agent's reply back to the user via Telegram's API
 *
 * One-time setup after deploying, run once from your own terminal
 * (replace <TOKEN> and <YOUR_RENDER_URL>):
 *
 *   curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=<YOUR_RENDER_URL>/webhook/telegram"
 *
 * Requires TELEGRAM_BOT_TOKEN in .env (get it from @BotFather on Telegram).
 */

const express = require("express");
const { HumanMessage } = require("@langchain/core/messages");
const { buildAgent } = require("../agent/agent");

const router = express.Router();
const agent = buildAgent();

// One conversation history per Telegram chat, same idea as sessionId in /chat
const sessions = new Map();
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

function isAllowed(chatId) {
  if (ALLOWED_CHAT_IDS.length === 0) return true; // no allowlist configured = open to everyone
  return ALLOWED_CHAT_IDS.includes(String(chatId));
}

async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_API) {
    console.error("[telegram] TELEGRAM_BOT_TOKEN is not set — cannot send reply.");
    return;
  }
  // Telegram messages have a 4096 character limit; trim defensively.
  const safeText = text && text.length > 4000 ? text.slice(0, 4000) + "\n\n[truncated]" : text;
  try {
    await fetch(`${TELEGRAM_API}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: safeText || "Sorry, I couldn't generate a reply." }),
    });
  } catch (err) {
    console.error("[telegram] Failed to send message:", err.message);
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

router.post("/webhook/telegram", async (req, res) => {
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
    sessions.delete(sessionId);
    await sendTelegramMessage(chatId, "Fresh start! What trip should we plan?");
    return;
  }

  const started = Date.now();
  const stopTyping = startTypingLoop(chatId);

  try {
    const history = sessions.get(sessionId) || [];
    const result = await agent.invoke({
      messages: [...history, new HumanMessage(text)],
    });

    const messages = result.messages || [];
    const reply = messages.length ? messages[messages.length - 1].content : "Sorry, I couldn't generate a reply.";

    sessions.set(sessionId, messages.slice(-MAX_HISTORY_MESSAGES));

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
