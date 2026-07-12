/**
 * jsonStore.js — a minimal persistent key-value store backed by a single
 * JSON file per "collection" (e.g. sessions.json, visa-cache.json).
 *
 * WHY THIS EXISTS: the original chat.js / telegram.js kept conversation
 * history in a bare `new Map()` — fast, but every restart or redeploy wipes
 * every conversation, and Render's free tier restarts on every deploy and
 * sleeps/wakes on idle. This is the smallest possible fix: same in-memory
 * speed (everything is cached in a Map at runtime), but writes are also
 * flushed to disk so state survives a restart.
 *
 * THIS IS A STEPPING STONE, NOT THE END STATE. A single JSON file per
 * collection is fine for a demo / early-stage product on a single instance
 * (Render's free/starter tiers are single-instance). It will NOT work if
 * you ever run multiple server instances (no shared state between them) or
 * hit meaningfully large volumes (the whole file is read/written as one
 * blob). The natural next step is swapping this module's internals for a
 * real database (Postgres is the standard choice) — because every other
 * module in this codebase only calls the small get/set/delete/list API
 * below, that swap will not require touching chat.js, telegram.js, or
 * visa.js at all.
 *
 * Design:
 *  - In-memory Map is the source of truth for reads (instant, like before).
 *  - Every write schedules a debounced flush to disk (default 500ms) so a
 *    burst of writes (e.g. several chat turns in a row) collapses into one
 *    disk write instead of one per message.
 *  - On startup, the file is loaded synchronously once so the very first
 *    request after a restart already sees prior state.
 *  - Writes go to a temp file then rename() over the real one — an atomic
 *    operation on POSIX filesystems, so a crash mid-write can't corrupt the
 *    store into half-written JSON.
 */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data", "store");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

class JsonStore {
  constructor(name, { flushDelayMs = 500 } = {}) {
    this.file = path.join(DATA_DIR, `${name}.json`);
    this.flushDelayMs = flushDelayMs;
    this.map = new Map();
    this._flushTimer = null;
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, "utf-8");
        const obj = raw.trim() ? JSON.parse(raw) : {};
        this.map = new Map(Object.entries(obj));
      }
    } catch (err) {
      // A corrupted store file shouldn't crash the whole server — start
      // fresh and log loudly so it gets noticed.
      console.error(`[jsonStore:${path.basename(this.file)}] failed to load, starting empty:`, err.message);
      this.map = new Map();
    }
  }

  _scheduleFlush() {
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this._flushNow();
    }, this.flushDelayMs);
    // Don't let a pending flush keep the Node process alive on its own.
    if (this._flushTimer.unref) this._flushTimer.unref();
  }

  _flushNow() {
    try {
      const obj = Object.fromEntries(this.map);
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[jsonStore:${path.basename(this.file)}] flush failed:`, err.message);
    }
  }

  get(key) {
    return this.map.get(key);
  }

  set(key, value) {
    this.map.set(key, value);
    this._scheduleFlush();
    return value;
  }

  delete(key) {
    const existed = this.map.delete(key);
    if (existed) this._scheduleFlush();
    return existed;
  }

  has(key) {
    return this.map.has(key);
  }

  keys() {
    return Array.from(this.map.keys());
  }

  // Force an immediate write — useful before process exit.
  flushSync() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this._flushNow();
  }
}

module.exports = { JsonStore };
