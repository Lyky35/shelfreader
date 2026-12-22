import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });

export const db = new DatabaseSync(path.join(config.dataDir, 'shelfreader.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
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
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, title_id)
  );

  CREATE INDEX IF NOT EXISTS idx_progress_user ON progress(user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
`);

export const q = {
  get: (sql, ...params) => db.prepare(sql).get(...params),
  all: (sql, ...params) => db.prepare(sql).all(...params),
  run: (sql, ...params) => db.prepare(sql).run(...params),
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

export function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}