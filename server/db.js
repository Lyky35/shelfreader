import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, 'shelfreader.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  -- WAL + NORMAL: a commit no longer fsyncs every time (scans write thousands
  -- of titles). Durability on process crash is unchanged; only a power loss
  -- at the exact commit moment can lose the tail — and the library re-scans.
  PRAGMA foreign_keys = ON;
  -- scan/metadata worker threads write concurrently with the HTTP thread;
  -- wait for the write lock instead of failing with SQLITE_BUSY
  PRAGMA busy_timeout = 15000;

  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    username   TEXT NOT NULL UNIQUE,
    pass_hash  TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS titles (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    category      TEXT NOT NULL,
    title         TEXT NOT NULL,
    subcat        TEXT,                      -- grouping folder path below the category (e.g. "letters/A")
    path          TEXT NOT NULL,
    kind          TEXT NOT NULL,             -- pdf | epub | txt | cbz | folder
    cover         TEXT,                      -- JSON: {"file":rel} or {"zip":rel,"entry":name}; paths are library-relative
    page_count    INTEGER,                   -- total pages when known (image/cbz content)
    chapter_count INTEGER NOT NULL DEFAULT 0,
    added_at      INTEGER NOT NULL,
    description   TEXT,                      -- synopsis from metadata fetch (AniList/MangaDex/OpenLibrary)
    meta_source   TEXT,                      -- which service the metadata came from
    meta_ref      TEXT,                      -- id of the matched entry on that service
    meta_fetched_at INTEGER,
    genres        TEXT,                      -- JSON array of genre tags from the metadata source
    meta_score    INTEGER,                   -- mean user rating 0-100 where a source provides one (AniList)
    meta_tried_at INTEGER,                   -- when a fetch found no synopsis; fetch-all skips recent tries
    UNIQUE(category, path)
  );

  CREATE TABLE IF NOT EXISTS chapters (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    title_id   INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    idx        INTEGER NOT NULL,             -- 1-based reading order
    title      TEXT NOT NULL,
    path       TEXT NOT NULL,                -- file (pdf/epub/txt/cbz) or directory (images); library-relative
    kind       TEXT NOT NULL,                -- pdf | epub | txt | cbz | images
    page_count INTEGER,                      -- image count for cbz/images, null otherwise
    UNIQUE(title_id, path)
  );

  CREATE TABLE IF NOT EXISTS progress (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title_id   INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
    page       INTEGER,                      -- furthest/current page, 1-based
    percent    REAL NOT NULL DEFAULT 0,      -- 0..100 overall progress
    location   TEXT,                         -- resume hint (EPUB CFI, etc.)
    finished   INTEGER NOT NULL DEFAULT 0,
    chapters_read TEXT,                      -- JSON array of chapter ids marked read
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, title_id)
  );

  -- personal shelf marks: "read later" and "favorite", per user per title
  CREATE TABLE IF NOT EXISTS marks (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title_id   INTEGER NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,                  -- 'later' | 'favorite'
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, title_id, kind)
  );

  CREATE INDEX IF NOT EXISTS idx_progress_user ON progress(user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_marks_user ON marks(user_id, kind);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
`);

// ---------------------------------------------------------------- write resilience
//
// Concurrent writers (scan worker, metadata worker, HTTP thread) can collide:
// in WAL mode a transaction whose snapshot went stale fails immediately with
// SQLITE_BUSY / "database is locked" — the busy handler never gets a chance.
// So every write is retried (the transaction as a whole, since a stale
// snapshot needs a fresh one), with backoff, up to 3 retries.
//
// Every write query is also recorded in a transaction log (DATA_DIR) before it
// runs and marked done after: if the process crashes mid-write, the log shows
// which queries never completed and they are replayed on the next start.
// Each thread writes its OWN log (transaction.log, transaction-scan.log,
// transaction-metadata.log — role via TX_LOG_ROLE) so compaction can never
// race with another thread's appends.
// A query that still fails after its retries goes to error.log with its SQL.

const TX_ROLE = process.env.TX_LOG_ROLE || '';
const TX_LOG = path.join(config.dataDir, TX_ROLE ? `transaction-${TX_ROLE}.log` : 'transaction.log');
const ERROR_LOG = path.join(config.dataDir, 'error.log');

const RETRY_WAIT_MS = [50, 250, 1000]; // 3 retries after the first attempt
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

const isLocked = (err) =>
  /SQLITE_BUSY|database is (table )?locked/i.test(`${err?.code ?? ''} ${err?.message ?? err}`);

let txDepth = 0; // inside a transaction? then the transaction retries as a unit

function retrySync(fn) {
  if (txDepth > 0) return fn(); // nested: let the outer transaction retry
  let attempt = 0;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!isLocked(err) || attempt >= RETRY_WAIT_MS.length) throw err;
      sleepSync(RETRY_WAIT_MS[attempt]);
      attempt++;
    }
  }
}

let appendCount = 0;
function appendLine(file, obj) {
  try {
    fs.appendFileSync(file, `${JSON.stringify(obj)}\n`);
  } catch (err) {
    console.error(`[db] could not write ${path.basename(file)}: ${err.message}`);
  }
  // keep transaction.log bounded during long scans
  if (file === TX_LOG && ++appendCount % 2000 === 0) {
    try {
      if (fs.statSync(TX_LOG).size > 4 * 1024 * 1024) compactTxLog();
    } catch {
      // ignore
    }
  }
}

/** Parse one transaction log into the entries that never completed. */
function openTxEntries(file) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
  const open = new Map();
  for (const line of lines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // torn line from a crash — ignore
    }
    if (e.done || e.failed) open.delete(e.id);
    else if (Number.isInteger(e.id)) open.set(e.id, e);
  }
  return [...open.values()].sort((a, b) => a.id - b.id);
}

/** Drop completed entries from this thread's log (keeps it small). */
function compactTxLog() {
  try {
    const open = openTxEntries(TX_LOG);
    fs.writeFileSync(TX_LOG, open.map((e) => `${JSON.stringify(e)}\n`).join(''));
  } catch {
    // ignore
  }
}

/**
 * Re-run writes that were recorded but never completed (a crash lost the
 * process between "started" and "done"). Reads every thread's transaction log,
 * replays in timestamp order, then clears them. Best effort: a query that
 * actually committed just before the crash is replayed again (at-least-once)
 * or fails (e.g. UNIQUE violation) and lands in error.log instead.
 * Returns how many entries were open.
 */
export function replayTransactionLog() {
  let files;
  try {
    files = fs
      .readdirSync(config.dataDir)
      .filter((f) => /^transaction(-[\w-]+)?\.log$/.test(f))
      .sort();
  } catch {
    return 0;
  }
  const open = [];
  for (const f of files) {
    for (const e of openTxEntries(path.join(config.dataDir, f))) {
      open.push({ ...e, file: f });
    }
  }
  if (!open.length) return 0;
  open.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  for (const e of open) {
    try {
      db.prepare(e.sql).run(...(e.params || []));
      appendLine(path.join(config.dataDir, e.file), { id: e.id, done: true, replayed: true });
    } catch (err) {
      appendLine(ERROR_LOG, {
        ts: Date.now(),
        id: e.id,
        sql: e.sql,
        params: e.params,
        error: `replay failed: ${err.message}`,
      });
    }
  }
  for (const f of files) {
    try {
      fs.writeFileSync(path.join(config.dataDir, f), '');
    } catch {
      // ignore
    }
  }
  return open.length;
}

let txSeq = 0;
let txPending = null; // entries opened inside the current transaction attempt

// Prepared statements are cached and reused — a scan issues the same handful
// of queries thousands of times, and re-preparing per call adds up.
const stmtCache = new Map();
const stmt = (sql) => {
  let s = stmtCache.get(sql);
  if (!s) {
    s = db.prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
};

function runLogged(sql, params) {
  const id = ++txSeq;
  const entry = { id, ts: Date.now(), sql, params };
  appendLine(TX_LOG, entry);
  if (txPending) {
    // inside a transaction: no per-statement retry — the transaction retries
    // as a whole (a stale snapshot needs a fresh one, not a retry of the same)
    txPending.push(entry);
    return stmt(sql).run(...params);
  }
  try {
    const result = retrySync(() => stmt(sql).run(...params));
    appendLine(TX_LOG, { id, done: true });
    return result;
  } catch (err) {
    appendLine(ERROR_LOG, { ts: Date.now(), id, sql, params, error: err.message });
    appendLine(TX_LOG, { id, failed: true });
    throw err;
  }
}

export const q = {
  get: (sql, ...params) => retrySync(() => stmt(sql).get(...params)),
  all: (sql, ...params) => retrySync(() => stmt(sql).all(...params)),
  run: (sql, ...params) => runLogged(sql, params),
};

// Migrations for databases created before a column existed.
const titleCols = db.prepare('PRAGMA table_info(titles)').all().map((c) => c.name);
if (!titleCols.includes('subcat')) {
  db.exec('ALTER TABLE titles ADD COLUMN subcat TEXT');
}
if (!titleCols.includes('description')) {
  db.exec('ALTER TABLE titles ADD COLUMN description TEXT');
  db.exec('ALTER TABLE titles ADD COLUMN meta_source TEXT');
  db.exec('ALTER TABLE titles ADD COLUMN meta_ref TEXT');
  db.exec('ALTER TABLE titles ADD COLUMN meta_fetched_at INTEGER');
}
if (!titleCols.includes('genres')) {
  db.exec('ALTER TABLE titles ADD COLUMN genres TEXT');
}
if (!titleCols.includes('meta_score')) {
  db.exec('ALTER TABLE titles ADD COLUMN meta_score INTEGER');
}
if (!titleCols.includes('meta_tried_at')) {
  db.exec('ALTER TABLE titles ADD COLUMN meta_tried_at INTEGER');
}
if (!titleCols.includes('meta_manual_at')) {
  // Set when metadata was edited by hand (PUT /api/title/:id/metadata).
  // Automatic chains skip locked titles until they are unlocked again.
  db.exec('ALTER TABLE titles ADD COLUMN meta_manual_at INTEGER');
}
if (!titleCols.includes('missing_at')) {
  // Set when a title's file is not on disk. Rows are never deleted (no-delete
  // rule): the shelf hides missing titles, and a file that comes back clears
  // the mark with all progress, marks and metadata intact.
  db.exec('ALTER TABLE titles ADD COLUMN missing_at INTEGER');
}
const progressCols = db.prepare('PRAGMA table_info(progress)').all().map((c) => c.name);
if (!progressCols.includes('chapters_read')) {
  db.exec('ALTER TABLE progress ADD COLUMN chapters_read TEXT');
}

export function transaction(fn) {
  let attempt = 0;
  let pending = []; // log entries opened by the current attempt
  for (;;) {
    txDepth++;
    txPending = pending;
    try {
      let result;
      db.exec('BEGIN');
      try {
        result = fn();
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
      // every query of this attempt completed — close their log entries
      for (const e of pending) appendLine(TX_LOG, { id: e.id, done: true });
      return result;
    } catch (err) {
      const exhausted = !isLocked(err) || attempt >= RETRY_WAIT_MS.length;
      for (const e of pending) {
        if (exhausted) {
          // final failure: the query never made it — error.log gets its SQL
          appendLine(ERROR_LOG, {
            ts: Date.now(),
            id: e.id,
            sql: e.sql,
            params: e.params,
            error: `transaction failed after ${RETRY_WAIT_MS.length} retries: ${err.message}`,
          });
        }
        // close the entry either way: on a retry the next attempt re-logs the
        // same queries with fresh ids, so leaving these open would replay them
        // twice after a crash
        appendLine(TX_LOG, { id: e.id, failed: true });
      }
      if (exhausted) throw err;
      sleepSync(RETRY_WAIT_MS[attempt]);
      attempt++;
      pending = []; // fresh attempt, fresh log entries
    } finally {
      txDepth--;
      txPending = null;
    }
  }
}