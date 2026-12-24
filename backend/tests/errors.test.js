// Offline test: when the model provider fails, visitors get a short message
// and the provider's own error text stays in the server log.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const INDEX = path.join(__dirname, "..", "index.js");
// Run from an empty directory so a developer's backend/.env is never loaded.
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "tripmate-errors-"));
const STUB = path.join(CWD, "stub.cjs");
const UPSTREAM_TEXT = "upstream-secret-detail-4711";
// "Gemini" rejects every call with a 400 whose message must not reach visitors.
// Sessions stay in memory.
fs.writeFileSync(
  STUB,
  `const { JsonStore } = require(${JSON.stringify(path.join(__dirname, "..", "store", "jsonStore.js"))});
  JsonStore.prototype._load = JsonStore.prototype._flushNow = () => {};
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { code: 400, message: "${UPSTREAM_TEXT}", status: "INVALID_ARGUMENT" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });`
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

test("agent failures return a short message and keep the detail in the log", async (t) => {
  const env = { ...process.env };
  for (const k of ["GOOGLE_API_KEY", "RENDER", "TELEGRAM_BOT_TOKEN"]) delete env[k];
  const port = await freePort();
  const child = spawn(process.execPath, ["--require", STUB, INDEX], {
    cwd: CWD,
    env: { ...env, GEMINI_API_KEY: "dummy", TAVILY_API_KEY: "dummy", PORT: String(port) },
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

  const post = (url) =>
    fetch(base + url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Weather in Bangkok?" }),
    });

  const chat = await post("/chat");
  assert.equal(chat.status, 502);
  const body = await chat.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.match(body.error, /try again/);

  const stream = await post("/chat/stream");
  const events = await stream.text();
  assert.match(events, /event: error/);
  assert.doesNotMatch(events, new RegExp(UPSTREAM_TEXT));
  const errorData = JSON.parse(events.split("event: error\ndata: ")[1].split("\n")[0]);
  assert.deepEqual(Object.keys(errorData), ["error"]);

  for (let i = 0; i < 40 && (output.match(new RegExp(UPSTREAM_TEXT, "g")) || []).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((output.match(new RegExp(UPSTREAM_TEXT, "g")) || []).length >= 2, true, `log:\n${output}`);
});
