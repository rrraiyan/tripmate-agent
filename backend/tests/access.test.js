// Offline tests for rate limits and conversation privacy. The real server runs
// with a preload script standing in for Gemini, Telegram and the session file.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const INDEX = path.join(__dirname, "..", "index.js");
// Run from an empty directory so a developer's backend/.env is never loaded.
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "tripmate-limit-"));
const STUB = path.join(CWD, "stub.cjs");
// "Gemini" answers with every note-* word it was shown, which reveals the history
// a caller can reach. Telegram messages are printed. Sessions stay in memory.
fs.writeFileSync(
  STUB,
  `const { JsonStore } = require(${JSON.stringify(path.join(__dirname, "..", "store", "jsonStore.js"))});
  JsonStore.prototype._load = JsonStore.prototype._flushNow = () => {};
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("api.telegram.org")) {
      if (String(url).endsWith("/sendMessage")) console.log("SENT " + opts.body);
      return new Response('{"ok":true}');
    }
    const text = "saw " + (String(opts.body).match(/note-[a-z]+/g) || []).join(" ");
    const answer = JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }] });
    return String(url).includes("stream")
      ? new Response("data: " + answer + "\\r\\n\\r\\n", { headers: { "Content-Type": "text/event-stream" } })
      : new Response(answer, { headers: { "Content-Type": "application/json" } });
  };`
);
test.after(() => {
  try {
    fs.rmSync(CWD, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(t, extraEnv) {
  const env = { ...process.env };
  for (const k of ["GOOGLE_API_KEY", "RENDER", "TELEGRAM_ALLOWED_CHAT_IDS", "TELEGRAM_WEBHOOK_SECRET"]) delete env[k];
  const port = await freePort();
  const child = spawn(process.execPath, ["--require", STUB, INDEX], {
    cwd: CWD,
    env: {
      ...env,
      GEMINI_API_KEY: "dummy",
      TAVILY_API_KEY: "dummy",
      TELEGRAM_BOT_TOKEN: "dummy",
      RATE_LIMIT_PER_MINUTE: "2",
      PORT: String(port),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  t.after(() => child.kill());

  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 120 && !up && child.exitCode === null; i++) {
    up = await fetch(`${base}/health`).then((r) => r.ok, () => false);
    if (!up) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(up, `server did not start. Output:\n${output}`);

  const send = (url, body, headers = {}) =>
    fetch(base + url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const post = async (...args) => (await send(...args)).status;
  // Text of every Telegram message sent to a chat, once `count` have arrived.
  const sentTo = async (chatId, count) => {
    let texts = [];
    for (let i = 0; i < 100; i++) {
      texts = output
        .split("\n")
        .filter((l) => l.startsWith("SENT ") && l.trim().endsWith("}"))
        .map((l) => JSON.parse(l.slice(5)))
        .filter((m) => m.chat_id === chatId)
        .map((m) => m.text);
      if (texts.length >= count) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return texts;
  };
  return { base, send, post, sentTo };
}

const EMPTY = { message: "" }; // answered with a 400 before the agent is called
const from = (ip) => ({ "CF-Connecting-IP": ip });

test("on Render each visitor has their own allowance and pages stay open", async (t) => {
  const { base, post } = await startServer(t, { RENDER: "true" });
  assert.equal(await post("/chat", EMPTY, from("203.0.113.1")), 400);
  assert.equal(await post("/chat/stream", EMPTY, from("203.0.113.1")), 400);
  assert.equal(await post("/chat", EMPTY, from("203.0.113.1")), 429);
  assert.equal(await post("/chat", EMPTY, from("198.51.100.2")), 400);
  const page = await fetch(`${base}/any-page`, { headers: from("203.0.113.1") });
  assert.equal(page.status, 404);
});

test("outside Render the visitor header is ignored, so it cannot dodge the limit", async (t) => {
  const { post } = await startServer(t);
  assert.equal(await post("/chat", EMPTY, from("203.0.113.1")), 400);
  assert.equal(await post("/chat", EMPTY, from("203.0.113.2")), 400);
  assert.equal(await post("/chat", EMPTY, from("203.0.113.3")), 429);
});

test("an authenticated Telegram bot gives each chat its own allowance", async (t) => {
  const { post, sentTo } = await startServer(t, { TELEGRAM_WEBHOOK_SECRET: "s" });
  const say = (id, text) =>
    post("/webhook/telegram", { message: { chat: { id }, text } }, { "X-Telegram-Bot-Api-Secret-Token": "s" });
  for (const text of ["a", "b", "c"]) assert.equal(await say(1, text), 200);
  assert.equal(await say(2, "a"), 200);

  const first = await sentTo(1, 3);
  assert.equal(first.length, 3);
  assert.equal(first.filter((m) => /wait/.test(m)).length, 1);
  const second = await sentTo(2, 1);
  assert.equal(second.length, 1);
  assert.doesNotMatch(second[0], /wait/);
});

test("without a webhook secret the bot is limited by address", async (t) => {
  const { post } = await startServer(t);
  const say = (id) => post("/webhook/telegram", { message: { chat: { id }, sticker: {} } });
  assert.equal(await say(1), 200);
  assert.equal(await say(2), 200);
  assert.equal(await say(3), 429);
});

test("the web API cannot read, extend or reset a Telegram conversation", async (t) => {
  const { send, post, sentTo } = await startServer(t, { RATE_LIMIT_PER_MINUTE: "50" });
  const telegram = (text) => post("/webhook/telegram", { message: { chat: { id: 7 }, text } });
  await telegram("note-private");
  assert.match((await sentTo(7, 1))[0], /note-private/);

  for (const sessionId of ["telegram:7", ["telegram:7"], [["telegram:7"]]]) {
    for (const url of ["/chat", "/chat/stream", "/chat/reset"]) {
      const res = await send(url, { message: "note-intruder", sessionId });
      const body = await res.text();
      assert.equal(res.status, 400, `${url} ${JSON.stringify(sessionId)}`);
      assert.doesNotMatch(body, /note-private/);
    }
  }

  await telegram("note-followup");
  const reply = (await sentTo(7, 2))[1];
  assert.match(reply, /note-private/);
  assert.match(reply, /note-followup/);
  assert.doesNotMatch(reply, /note-intruder/);
});

test("callers without a sessionId get separate conversations they can continue", async (t) => {
  const { send } = await startServer(t, { RATE_LIMIT_PER_MINUTE: "50" });
  const chat = async (body) => (await send("/chat", body)).json();
  const first = await chat({ message: "note-first" });
  for (const extra of [{}, { sessionId: null }, { sessionId: "" }]) {
    const other = await chat({ message: "note-other", ...extra });
    assert.doesNotMatch(other.reply, /note-first/);
    assert.notEqual(other.sessionId, first.sessionId);
  }
  const stream = await (await send("/chat/stream", { message: "note-stream" })).text();
  assert.match(stream, /note-stream/);
  assert.doesNotMatch(stream, /note-first|note-other/);
  const secondStream = await (await send("/chat/stream", { message: "note-again" })).text();
  assert.match(secondStream, /note-again/);
  assert.doesNotMatch(secondStream, /note-stream/);

  const next = await chat({ message: "note-next", sessionId: first.sessionId });
  assert.match(next.reply, /note-first/);
  assert.equal(next.sessionId, first.sessionId);
});
