// Offline smoke tests: start the real server with dummy keys and check the
// endpoints that do not call Gemini or Tavily. No network access needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const INDEX = path.join(__dirname, "..", "index.js");
// Run from an empty directory so a developer's backend/.env is never loaded.
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "tripmate-test-"));
test.after(() => {
  try {
    fs.rmSync(CWD, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function envWithout(...keys) {
  const env = { ...process.env };
  for (const k of keys) delete env[k];
  return env;
}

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

test("starting without API keys exits non-zero with a clear message", () => {
  const r = spawnSync(process.execPath, [INDEX], {
    cwd: CWD,
    env: envWithout("GEMINI_API_KEY", "GOOGLE_API_KEY", "TAVILY_API_KEY"),
    encoding: "utf8",
    timeout: 30000,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Missing environment variables: GEMINI_API_KEY, TAVILY_API_KEY/);
});

test("server with dummy keys serves /health and validates /chat", async (t) => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [INDEX], {
    cwd: CWD,
    env: {
      ...envWithout("GOOGLE_API_KEY"),
      GEMINI_API_KEY: "dummy",
      TAVILY_API_KEY: "dummy",
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  t.after(() => child.kill());

  // Wait up to 30 s for the server to answer.
  let health;
  for (let i = 0; i < 60 && !health; i++) {
    if (child.exitCode !== null) break;
    try {
      health = await fetch(`${base}/health`);
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  assert.ok(health, `server did not start. Output:\n${output}`);

  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.status, "ok");
  assert.deepEqual(body.tools, [
    "get_weather_forecast",
    "search_travel_info",
    "check_visa_requirements",
    "calculate_trip_budget",
    "find_flights",
    "find_hotels",
    "find_places",
  ]);

  const chat = await fetch(`${base}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "" }),
  });
  assert.equal(chat.status, 400);
  assert.match((await chat.json()).error, /non-empty string field 'message'/);
});

test("telegram webhook rejects requests without the secret token", async (t) => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [INDEX], {
    cwd: CWD,
    env: {
      ...envWithout("GOOGLE_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_CHAT_IDS"),
      GEMINI_API_KEY: "dummy",
      TAVILY_API_KEY: "dummy",
      TELEGRAM_WEBHOOK_SECRET: "test_secret-123",
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  t.after(() => child.kill());

  let health;
  for (let i = 0; i < 60 && !health; i++) {
    if (child.exitCode !== null) break;
    try {
      health = await fetch(`${base}/health`);
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  assert.ok(health, `server did not start. Output:\n${output}`);

  // A sticker update is ignored after authentication, so the agent is never called.
  const update = JSON.stringify({ message: { chat: { id: 1 }, sticker: {} } });
  const post = (headers) =>
    fetch(`${base}/webhook/telegram`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: update,
    });

  assert.equal((await post({})).status, 401);
  assert.equal((await post({ "X-Telegram-Bot-Api-Secret-Token": "wrong" })).status, 401);
  assert.equal((await post({ "X-Telegram-Bot-Api-Secret-Token": "test_secret-123" })).status, 200);
});
