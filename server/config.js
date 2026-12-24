import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

// Optional config.json at the project root; environment variables win.
let fileConfig = {};
try {
  fileConfig = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
} catch {
  // no config.json — fine, defaults apply
}

export const config = {
  port: Number(process.env.PORT || fileConfig.port || 3000),
  libraryDir: path.resolve(
    process.env.LIBRARY_DIR || fileConfig.libraryDir || path.join(root, 'library')
  ),
  dataDir: path.resolve(process.env.DATA_DIR || fileConfig.dataDir || path.join(root, 'data')),
  sessionDays: Number(process.env.SESSION_DAYS || fileConfig.sessionDays || 30),
  defaultCategories: ['Books', 'Comics', 'Manga', 'Mags'],
  // Folder names that are always treated as grouping folders (recursed into),
  // even when they directly contain image-folder series. Comma-separated, e.g.
  // GROUP_FOLDERS="letters,numbers" or { "groupFolders": ["letters"] }.
  groupFolders: String(
    process.env.GROUP_FOLDERS || fileConfig.groupFolders || ''
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Pause between title batches during the background scan (ms). The walk is
  // parallel and writes are batched, so the default is 0 — raise it only if
  // you want the scan to trickle. Metadata pacing is separate (below).
  titleDelayMs: Number(process.env.TITLE_DELAY_MS ?? fileConfig.titleDelayMs ?? 0),
  // Pause between metadata lookups within one worker lane (ms). The real
  // politeness comes from the per-source rate limits in metadata.js; this is
  // just a small stagger so lanes don't start lookups in lockstep.
  metadataDelayMs: Number(
    process.env.METADATA_DELAY_MS ?? fileConfig.metadataDelayMs ?? 250
  ),
  // How many titles the metadata worker looks up at once. Each public API
  // still sees its own calls spaced out (AniList, MangaDex, … rate limits).
  metadataConcurrency: Math.min(
    16,
    Math.max(1, Number(process.env.METADATA_CONCURRENCY ?? fileConfig.metadataConcurrency ?? 4) || 4)
  ),
  // How many folders / cbz archives the scan works on at once. Library I/O
  // on a network mount is latency-bound, so parallelism is the speedup.
  // (fs.promises runs on libuv's thread pool — UV_THREADPOOL_SIZE must be at
  // least this; the Dockerfile and index.js set it to 16.)
  scanConcurrency: Math.min(
    32,
    Math.max(1, Number(process.env.SCAN_CONCURRENCY ?? fileConfig.scanConcurrency ?? 4) || 4)
  ),
  // Titles written per SQLite transaction during a scan (bulk load).
  ingestBatchSize: Math.min(
    5000,
    Math.max(1, Number(process.env.INGEST_BATCH ?? fileConfig.ingestBatch ?? 500) || 500)
  ),
  // Titles whose files changed within this window (ms) count as "still being
  // written to" (an active copy/download): the scan skips them and re-checks
  // them in settle passes once things quiet down. STABLE_WINDOW_MS=0 disables.
  stableWindowMs: Number(process.env.STABLE_WINDOW_MS ?? fileConfig.stableWindowMs ?? 60000),
  // Optional ComicVine API key (free signup at comicvine.gamespot.com/api).
  // When set, comic lookups try ComicVine first — the most complete comics
  // database. Without it, comics fall back to Wikipedia / Open Library.
  comicvineApiKey: process.env.COMICVINE_API_KEY || fileConfig.comicvineApiKey || '',
  // Automatically look up description+cover for titles that have none,
  // right after they are scanned. AUTO_METADATA=false disables it.
  autoMetadata: String(process.env.AUTO_METADATA ?? fileConfig.autoMetadata ?? 'true') !== 'false',
  // Optional API key for the metadata routes (PUT /api/title/:id/metadata,
  // GET /api/metadata/search). When set, those accept `X-API-KEY: <key>` (or
  // `Authorization: Bearer <key>`) instead of a session cookie — for scripts
  // and assistants fixing metadata by hand. Empty = session-cookie only.
  apiKey: process.env.SHELFREADER_API_KEY || fileConfig.apiKey || '',
};