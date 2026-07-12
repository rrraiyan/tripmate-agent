/**
 * sessionStore.js — persistent per-session conversation history.
 *
 * Both routes/chat.js (web UI, sessionId like "web-abc123") and
 * routes/telegram.js (sessionId like "telegram:123456789") now read/write
 * through THIS shared module instead of each keeping its own private Map.
 * That has a nice side effect for free: if a channel ever lets a user type
 * in a shared sessionId (e.g. a "link your Telegram" flow), the same
 * conversation memory is already reachable from both places — the storage
 * layer doesn't care which HTTP route wrote it.
 *
 * LangChain message objects (HumanMessage/AIMessage/ToolMessage) aren't
 * plain JSON — they're class instances with methods. LangChain ships
 * mapChatMessagesToStoredMessages / mapStoredMessagesToChatMessages
 * specifically to round-trip them through storage; that's what this module
 * uses, so tool_calls and message roles survive a save/load cycle intact.
 */

const coreMessages = require("@langchain/core/messages");
const { JsonStore } = require("./jsonStore");

const store = new JsonStore("sessions");

// LangChain core ships mapChatMessagesToStoredMessages/
// mapStoredMessagesToChatMessages specifically for this round-trip. Prefer
// them when present. If a future/older version of @langchain/core doesn't
// export them under these names, fall back to a manual serialization based
// on `_getType()` (a stable method across LangChain message classes) so a
// version mismatch degrades gracefully instead of crashing the server.
const hasBuiltInMappers =
  typeof coreMessages.mapChatMessagesToStoredMessages === "function" &&
  typeof coreMessages.mapStoredMessagesToChatMessages === "function";

const TYPE_TO_CLASS = {
  human: coreMessages.HumanMessage,
  ai: coreMessages.AIMessage,
  system: coreMessages.SystemMessage,
  tool: coreMessages.ToolMessage,
};

function manualSerialize(messages) {
  return messages.map((m) => ({
    type: typeof m._getType === "function" ? m._getType() : "human",
    content: m.content,
    additional_kwargs: m.additional_kwargs || {},
    tool_calls: m.tool_calls || undefined,
    tool_call_id: m.tool_call_id || undefined,
    name: m.name || undefined,
  }));
}

function manualDeserialize(stored) {
  return stored
    .map((s) => {
      const Cls = TYPE_TO_CLASS[s.type] || coreMessages.HumanMessage;
      try {
        return new Cls({
          content: s.content,
          additional_kwargs: s.additional_kwargs,
          ...(s.tool_calls && { tool_calls: s.tool_calls }),
          ...(s.tool_call_id && { tool_call_id: s.tool_call_id }),
          ...(s.name && { name: s.name }),
        });
      } catch (err) {
        console.error("[sessionStore] failed to reconstruct one message, dropping it:", err.message);
        return null;
      }
    })
    .filter(Boolean);
}

function getHistory(sessionId) {
  const stored = store.get(sessionId);
  if (!stored) return [];
  try {
    return hasBuiltInMappers
      ? coreMessages.mapStoredMessagesToChatMessages(stored)
      : manualDeserialize(stored);
  } catch (err) {
    console.error(`[sessionStore] failed to deserialize session ${sessionId}, treating as empty:`, err.message);
    return [];
  }
}

function saveHistory(sessionId, messages) {
  try {
    store.set(
      sessionId,
      hasBuiltInMappers ? coreMessages.mapChatMessagesToStoredMessages(messages) : manualSerialize(messages)
    );
  } catch (err) {
    console.error(`[sessionStore] failed to serialize session ${sessionId}, not persisted:`, err.message);
  }
}

function resetHistory(sessionId) {
  store.delete(sessionId);
}

module.exports = { getHistory, saveHistory, resetHistory };
