import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { q, replayTransactionLog } from './db.js';
import { chapterImages, zipImages, openZip } from './scanner.js';
import { log, logError } from './log.js';
import {
  startScan,
  scanState,
  sseHandler,
  enqueueMetadata,
  fetchOneMetadata,
  resetMetaJob,
  metadataStatus,
  restartMetadataWorker,
} from './pipeline.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  destroySession,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireMetaAuth,
} from './auth.js';
import { chainSourcesFor, searchCandidates, setManualMetadata } from './metadata.js';

// fs.promises (the scan's parallel folder/archive I/O) runs on libuv's thread
// pool, which defaults to 4 threads. Widen it so SCAN_CONCURRENCY above 4
// actually means that many parallel reads. Must be set before the first
// async fs call — the imports above only do sync I/O at load time, and scan
// workers spawned later inherit this through process.env.
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// ---------- vendor libraries (served to the browser from node_modules) ----------
// pdf.js needs more than the build directory: the decoder wasm (openjpeg,
// jbig2, qcms), CMaps, standard fonts and ICC profiles live in sibling
// directories of the package. readers/pdf.js points at these mounts —
// without them JPEG2000/JBIG2 scans render as blank pages. A missed
// express.static mount falls through to the next one, so the specific
// sub-mounts are registered before the general one.
const pdfjsDist = path.join(ROOT, 'node_modules', 'pdfjs-dist');
for (const dir of ['wasm', 'cmaps', 'standard_fonts', 'iccs']) {
  app.use(
    `/vendor/pdfjs/${dir}`,
    express.static(path.join(pdfjsDist, dir), { maxAge: '7d' })
  );
}
app.use(
  '/vendor/pdfjs',
  express.static(path.join(pdfjsDist, 'build'), { maxAge: '7d' })
);
app.use(
  '/vendor/epubjs',
  express.static(path.join(ROOT, 'node_modules', 'epubjs', 'dist'), { maxAge: '7d' })
);
// epub.js's browser build expects JSZip on window
app.use(
  '/vendor/jszip',
  express.static(path.join(ROOT, 'node_modules', 'jszip', 'dist'), { maxAge: '7d' })
);

// ---------- helpers ----------

const CONTENT_TYPES = {
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
  '.txt': 'text/plain; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

function sendImage(res, filePath) {
  res.type(CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.sendFile(filePath);
}

function getTitle(id) {
  return q.get('SELECT * FROM titles WHERE id = ?', Number(id));
}

function getChapter(id) {
  return q.get('SELECT * FROM chapters WHERE id = ?', Number(id));
}

function getProgress(userId, titleId) {
  return q.get(
    `SELECT p.*, c.title AS chapter_title, c.idx AS chapter_idx
       FROM progress p LEFT JOIN chapters c ON c.id = p.chapter_id
      WHERE p.user_id = ? AND p.title_id = ?`,
    userId,
    titleId
  );
}

/** Personal shelf marks for one title: { later, favorite }. */
function getMarks(userId, titleId) {
  const marks = { later: false, favorite: false };
  for (const r of q.all('SELECT kind FROM marks WHERE user_id = ? AND title_id = ?', userId, titleId)) {
    if (r.kind in marks) marks[r.kind] = true;
  }
  return marks;
}

/** chapters_read is stored as a JSON array of chapter ids. */
function parseChaptersRead(json) {
  try {
    const arr = JSON.parse(json || '[]');
    return Array.isArray(arr) ? arr.map(Number).filter(Number.isFinite) : [];
  } catch {
    return [];
  }
}

/** genres is stored as a JSON array of tag strings. */
function parseGenres(json) {
  try {
    const arr = JSON.parse(json || '[]');
    return Array.isArray(arr) ? arr.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** DB paths are library-relative so the database survives the library being
 *  mounted somewhere else (host path vs container path). Absolute paths from
 *  older versions are used as-is. */
const libPath = (p) => (path.isAbsolute(p) ? p : path.join(config.libraryDir, p));

function titleWithProgress(title, userId) {
  if (!title) return null;
  const progress = getProgress(userId, title.id);
  return {
    id: title.id,
    category: title.category,
    title: title.title,
    subcat: title.subcat || null,
    kind: title.kind,
    chapter_count: title.chapter_count,
    page_count: title.page_count,
    added_at: title.added_at,
    has_cover: !!title.cover,
    description: title.description || null,
    meta_source: title.meta_source || null,
    meta_score: Number.isFinite(title.meta_score) ? title.meta_score : null,
    genres: parseGenres(title.genres),
    progress: progress
      ? {
          chapter_id: progress.chapter_id,
          chapter_title: progress.chapter_title,
          chapter_idx: progress.chapter_idx,
          page: progress.page,
          percent: progress.percent,
          location: progress.location || null,
          finished: !!progress.finished,
          chapters_read: parseChaptersRead(progress.chapters_read),
          updated_at: progress.updated_at,
        }
      : null,
  };
}

// ---------- auth ----------

app.post('/api/auth/register', (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
    return res
      .status(400)
      .json({ error: 'Username must be 3-32 characters: letters, numbers, _ or -.' });
  }
  if (typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  if (q.get('SELECT id FROM users WHERE username = ?', username)) {
    return res.status(409).json({ error: 'That username is already taken.' });
  }
  const result = q.run('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)',
    username, hashPassword(password), Date.now());
  const session = createSession(Number(result.lastInsertRowid));
  setSessionCookie(res, session.token, session.expiresAt);
  res.json({ user: { id: Number(result.lastInsertRowid), username } });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const user =
    typeof username === 'string' ? q.get('SELECT * FROM users WHERE username = ?', username) : null;
  if (!user || !verifyPassword(String(password ?? ''), user.pass_hash)) {
    return res.status(401).json({ error: 'Wrong username or password.' });
  }
  const session = createSession(user.id);
  setSessionCookie(res, session.token, session.expiresAt);
  res.json({ user: { id: user.id, username: user.username } });
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = parseCookies(req);
  destroySession(cookies.shelfreader_session);
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: { id: req.user.id, username: req.user.username } });
});

// ---------- library ----------

app.get('/api/library', requireAuth, (req, res) => {
  const { category, q: search, status, genre, mark } = req.query;

  // Filters shared by the count and the page query.
  let where = '';
  const params = [req.user.id];
  if (category && category !== 'all') {
    where += ' AND t.category = ?';
    params.push(category);
  }
  if (search) {
    where += ' AND t.title LIKE ?';
    params.push(`%${search}%`);
  }
  if (genre) {
    // genres is a JSON array of quoted tags; match the exact tag, and keep
    // LIKE wildcards in user input from widening the filter
    const g = String(genre).replace(/[%"_]/g, '');
    if (g) {
      where += ' AND t.genres LIKE ?';
      params.push(`%"${g}"%`);
    }
  }
  if (status === 'finished') where += ' AND p.finished = 1';
  else if (status === 'reading') where += ' AND p.finished = 0 AND p.percent > 0';
  else if (status === 'unread') where += ' AND (p.title_id IS NULL OR p.percent = 0)';
  if (mark === 'later' || mark === 'favorite') {
    where +=
      ' AND EXISTS (SELECT 1 FROM marks m WHERE m.title_id = t.id AND m.user_id = ? AND m.kind = ?)';
    params.push(req.user.id, mark);
  }

  const from = `
      FROM titles t
      LEFT JOIN progress p ON p.title_id = t.id AND p.user_id = ?
      LEFT JOIN chapters c ON c.id = p.chapter_id
     WHERE t.missing_at IS NULL${where}`;

  const total = q.get(`SELECT COUNT(*) AS c ${from}`, ...params).c;

  // Pagination: the shelf loads one page at a time (the UI appends more);
  // t.id breaks ties so pages never repeat or skip a title.
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));
  const page = Math.max(1, Number(req.query.page) || 1);

  const order =
    req.query.sort === 'recent'
      ? ' ORDER BY COALESCE(p.updated_at, 0) DESC, t.title COLLATE NOCASE, t.id'
      : req.query.sort === 'newest'
        ? ' ORDER BY t.added_at DESC, t.title COLLATE NOCASE, t.id'
        : req.query.sort === 'rating'
          ? // rated titles first, best score first; unrated titles last
            ' ORDER BY (t.meta_score IS NULL), t.meta_score DESC, t.title COLLATE NOCASE, t.id'
          : ' ORDER BY t.category, t.title COLLATE NOCASE, t.id';

  const rows = q
    .all(
      `SELECT t.*, p.page, p.percent, p.finished, p.updated_at AS progress_updated,
              p.chapter_id AS prog_chapter_id,
              c.title AS current_chapter, c.idx AS current_chapter_idx, c.page_count AS chapter_pages
         ${from}${order} LIMIT ? OFFSET ?`,
      ...params,
      limit,
      (page - 1) * limit
    )
    .map((t) => ({
      id: t.id,
      category: t.category,
      title: t.title,
      subcat: t.subcat || null,
      kind: t.kind,
      chapter_count: t.chapter_count,
      page_count: t.page_count,
      added_at: t.added_at,
      has_cover: !!t.cover,
      meta_score: Number.isFinite(t.meta_score) ? t.meta_score : null,
      genres: parseGenres(t.genres),
      progress: t.progress_updated
        ? {
            chapter_id: t.prog_chapter_id,
            chapter_title: t.current_chapter,
            chapter_idx: t.current_chapter_idx,
            chapter_pages: t.chapter_pages,
            page: t.page,
            percent: t.percent,
            finished: !!t.finished,
            updated_at: t.progress_updated,
          }
        : null,
    }));

  // per-title marks (read later / favorite) for this user, one query
  const marksByTitle = new Map();
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    for (const m of q.all(
      `SELECT title_id, kind FROM marks WHERE user_id = ? AND title_id IN (${ids
        .map(() => '?')
        .join(',')})`,
      req.user.id,
      ...ids
    )) {
      if (!marksByTitle.has(m.title_id)) marksByTitle.set(m.title_id, { later: false, favorite: false });
      if (m.kind in marksByTitle.get(m.title_id)) marksByTitle.get(m.title_id)[m.kind] = true;
    }
  }
  for (const r of rows) r.marks = marksByTitle.get(r.id) || { later: false, favorite: false };

  res.json({ titles: rows, total, page, pages: Math.ceil(total / limit), limit });
});

/** Genres present in the library (optionally one category), with counts —
 *  feeds the shelf's genre filter. */
app.get('/api/genres', requireAuth, (req, res) => {
  const { category } = req.query;
  const rows =
    category && category !== 'all'
      ? q.all(
          'SELECT genres FROM titles WHERE genres IS NOT NULL AND category = ? AND missing_at IS NULL',
          category
        )
      : q.all('SELECT genres FROM titles WHERE genres IS NOT NULL AND missing_at IS NULL');
  const counts = new Map();
  for (const r of rows) {
    for (const g of parseGenres(r.genres)) counts.set(g, (counts.get(g) || 0) + 1);
  }
  res.json({
    genres: [...counts]
      .map(([genre, count]) => ({ genre, count }))
      .sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre)),
  });
});

/** Distinct categories — the shelf tabs, without loading every title. */
app.get('/api/categories', requireAuth, (req, res) => {
  res.json({ categories: q.all('SELECT DISTINCT category FROM titles ORDER BY category').map((r) => r.category) });
});

app.get('/api/title/:id', requireAuth, (req, res) => {
  const title = getTitle(req.params.id);
  if (!title) return res.status(404).json({ error: 'Not found.' });
  const progress = getProgress(req.user.id, title.id);
  const readIds = new Set(parseChaptersRead(progress?.chapters_read));
  const chapters = q
    .all('SELECT id, idx, title, kind, page_count FROM chapters WHERE title_id = ? ORDER BY idx', title.id)
    .map((c) => ({ id: c.id, idx: c.idx, title: c.title, kind: c.kind, page_count: c.page_count, read: readIds.has(c.id) }));
  const withProgress = titleWithProgress(title, req.user.id);
  withProgress.marks = getMarks(req.user.id, title.id);
  res.json({ title: withProgress, chapters });
});

// Personal shelf marks: "read later" and "favorite", per user per title.
// Defaults to toggling; an explicit on/off lets callers set state directly.
const MARK_KINDS = new Set(['later', 'favorite']);
app.post('/api/title/:id/mark', requireAuth, (req, res) => {
  const title = getTitle(req.params.id);
  if (!title) return res.status(404).json({ error: 'Not found.' });
  const kind = req.body?.kind;
  if (!MARK_KINDS.has(kind)) {
    return res.status(400).json({ error: "kind must be 'later' or 'favorite'." });
  }
  const existing = !!q.get(
    'SELECT 1 AS x FROM marks WHERE user_id = ? AND title_id = ? AND kind = ?',
    req.user.id,
    title.id,
    kind
  );
  const on = req.body?.on === undefined ? !existing : !!req.body.on;
  if (on && !existing) {
    q.run(
      'INSERT INTO marks (user_id, title_id, kind, created_at) VALUES (?, ?, ?, ?)',
      req.user.id,
      title.id,
      kind,
      Date.now()
    );
  } else if (!on && existing) {
    q.run('DELETE FROM marks WHERE user_id = ? AND title_id = ? AND kind = ?', req.user.id, title.id, kind);
  }
  res.json({ ok: true, kind, on, marks: getMarks(req.user.id, title.id) });
});

// Both PUT and POST are accepted; POST lets the reader flush progress with
// navigator.sendBeacon when the page unloads.
function saveProgressHandler(req, res) {
  const title = getTitle(req.params.id);
  if (!title) return res.status(404).json({ error: 'Not found.' });

  const body = req.body || {};
  let chapterId = null;
  if (body.chapter_id != null) {
    const chapter = getChapter(body.chapter_id);
    if (!chapter || chapter.title_id !== title.id) {
      return res.status(400).json({ error: 'Invalid chapter.' });
    }
    chapterId = chapter.id;
  }

  let page = Number.isFinite(body.page) ? Math.max(1, Math.floor(body.page)) : null;
  let percent = Number.isFinite(body.percent) ? Math.min(100, Math.max(0, body.percent)) : 0;
  const location = typeof body.location === 'string' ? body.location.slice(0, 2000) : null;
  const finished = body.finished ? 1 : 0;

  const existing = getProgress(req.user.id, title.id);
  const now = Date.now();
  if (existing) {
    q.run(
      `UPDATE progress SET chapter_id=?, page=?, percent=?, location=?, finished=?, updated_at=?
        WHERE user_id=? AND title_id=?`,
      chapterId,
      page,
      percent,
      location,
      finished,
      now,
      req.user.id,
      title.id
    );
  } else {
    q.run(
      `INSERT INTO progress (user_id, title_id, chapter_id, page, percent, location, finished, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      req.user.id,
      title.id,
      chapterId,
      page,
      percent,
      location,
      finished,
      now
    );
  }
  res.json({ ok: true, progress: getProgress(req.user.id, title.id) });
}
app.put('/api/title/:id/progress', requireAuth, saveProgressHandler);
app.post('/api/title/:id/progress', requireAuth, saveProgressHandler);

// Mark (or unmark) a single chapter as read. The marks live in the user's
// progress row (chapters_read, a JSON array of chapter ids) — marking the
// first chapter of a title creates the row, reset clears everything.
app.post('/api/title/:id/chapters/:cid/read', requireAuth, (req, res) => {
  const title = getTitle(req.params.id);
  if (!title) return res.status(404).json({ error: 'Not found.' });
  const cid = Number(req.params.cid);
  const chapter = q.get('SELECT id FROM chapters WHERE id = ? AND title_id = ?', cid, title.id);
  if (!chapter) return res.status(400).json({ error: 'Invalid chapter.' });
  const read = req.body?.read !== false; // default: mark as read

  const existing = getProgress(req.user.id, title.id);
  const ids = new Set(parseChaptersRead(existing?.chapters_read));
  if (read) ids.add(cid);
  else ids.delete(cid);
  const json = JSON.stringify([...ids].sort((a, b) => a - b));
  const now = Date.now();

  if (existing) {
    q.run(
      'UPDATE progress SET chapters_read=?, updated_at=? WHERE user_id=? AND title_id=?',
      json,
      now,
      req.user.id,
      title.id
    );
  } else {
    q.run(
      `INSERT INTO progress (user_id, title_id, chapter_id, page, percent, location, finished, chapters_read, updated_at)
       VALUES (?, ?, NULL, NULL, 0, NULL, 0, ?, ?)`,
      req.user.id,
      title.id,
      json,
      now
    );
  }
  res.json({ ok: true, chapters_read: [...ids] });
});

app.post('/api/title/:id/finish', requireAuth, (req, res) => {
  const title = getTitle(req.params.id);
  if (!title) return res.status(404).json({ error: 'Not found.' });
  const last = q.get('SELECT id FROM chapters WHERE title_id = ? ORDER BY idx DESC LIMIT 1', title.id);
  // finished means read: every chapter gets its read mark too
  const allIds = q
    .all('SELECT id FROM chapters WHERE title_id = ? ORDER BY idx', title.id)
    .map((c) => c.id);
  q.run(
    `INSERT INTO progress (user_id, title_id, chapter_id, page, percent, location, finished, chapters_read, updated_at)
     VALUES (?, ?, ?, NULL, 100, NULL, 1, ?, ?)
     ON CONFLICT(user_id, title_id) DO UPDATE SET
       percent = 100, finished = 1, chapters_read = excluded.chapters_read, updated_at = excluded.updated_at`,
    req.user.id,
    title.id,
    last ? last.id : null,
    JSON.stringify(allIds),
    Date.now()
  );
  res.json({ ok: true });
});

app.post('/api/title/:id/reset', requireAuth, (req, res) => {
  const title = getTitle(req.params.id);
  if (!title) return res.status(404).json({ error: 'Not found.' });
  q.run('DELETE FROM progress WHERE user_id = ? AND title_id = ?', req.user.id, title.id);
  res.json({ ok: true });
});

app.get('/api/stats', requireAuth, (req, res) => {
  const total = q.get('SELECT COUNT(*) AS n FROM titles WHERE missing_at IS NULL').n;
  const mine = q.get(
    `SELECT
        COUNT(*) AS started,
        SUM(CASE WHEN finished = 1 THEN 1 ELSE 0 END) AS finished,
        SUM(CASE WHEN finished = 0 AND percent > 0 THEN 1 ELSE 0 END) AS reading
       FROM progress WHERE user_id = ?`,
    req.user.id
  );
  const continueReading = q
    .all(
      `SELECT t.*, p.page, p.percent, p.updated_at AS progress_updated,
              p.chapter_id AS prog_chapter_id,
              c.title AS current_chapter, c.idx AS current_chapter_idx, c.page_count AS chapter_pages
         FROM progress p
         JOIN titles t ON t.id = p.title_id
         LEFT JOIN chapters c ON c.id = p.chapter_id
        WHERE p.user_id = ? AND p.finished = 0 AND t.missing_at IS NULL
        ORDER BY p.updated_at DESC LIMIT 8`,
      req.user.id
    )
    .map((t) => ({
      id: t.id,
      category: t.category,
      title: t.title,
      kind: t.kind,
      chapter_count: t.chapter_count,
      page_count: t.page_count,
      has_cover: !!t.cover,
      meta_score: Number.isFinite(t.meta_score) ? t.meta_score : null,
      progress: {
        chapter_id: t.prog_chapter_id,
        chapter_title: t.current_chapter,
        chapter_idx: t.current_chapter_idx,
        chapter_pages: t.chapter_pages,
        page: t.page,
        percent: t.percent,
        finished: false,
        updated_at: t.progress_updated,
      },
    }));
  res.json({
    total,
    started: mine.started || 0,
    reading: mine.reading || 0,
    finished: mine.finished || 0,
    unread: total - (mine.started || 0),
    continue_reading: continueReading,
  });
});

// The rescan runs on a worker thread so the request returns immediately;
// progress arrives over SSE and the shelf updates itself.
app.post('/api/rescan', requireAuth, (req, res) => {
  if (!startScan()) {
    return res.status(409).json({ error: 'A scan is already running.' });
  }
  res.json({ ok: true, started: true });
});

// ---------- live events (scan / metadata progress) ----------

app.get('/api/events', requireAuth, sseHandler);

app.get('/api/status', requireAuth, (req, res) => {
  res.json({
    scanning: scanState.running,
    scanned: scanState.titles,
    missing: scanState.missing,
    metadata: metadataStatus(),
  });
});

// ---------- metadata (descriptions + covers from public APIs) ----------

// Single-title lookup: queued on the metadata worker thread, the request
// waits for that title's result (several tabs waiting share one lookup).
app.post('/api/title/:id/metadata', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const existing = getTitle(id);
  if (!existing) return res.status(404).json({ error: 'Not found.' });
  if (existing.meta_manual_at) {
    return res.status(409).json({
      error:
        'This title has manually edited metadata — automatic lookups are locked. ' +
        'Unlock with PUT /api/title/:id/metadata {"manual": false} to hand it back to the chain.',
    });
  }
  try {
    const msg = await fetchOneMetadata(id);
    if (msg.error) {
      return res.status(502).json({ error: `Metadata lookup failed: ${msg.error}` });
    }
    if (!msg.result) {
      return res.status(404).json({ error: 'No match found for this title on any metadata source.' });
    }
    res.json(msg.result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual metadata override — the repair path for wrong or missing matches.
// Every field is optional; only the ones present are written, and any edit
// locks the title (meta_manual_at) so no automatic chain or fetch-all run can
// overwrite it until {"manual": false} unlocks it. Accepts the session cookie
// or, when SHELFREADER_API_KEY is set, an X-API-KEY / Bearer token.
app.put('/api/title/:id/metadata', requireMetaAuth, async (req, res) => {
  try {
    const out = await setManualMetadata(req.params.id, req.body);
    if (out.error) return res.status(out.status).json({ error: out.error });
    res.json(out.title);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Candidate search for hand-fixing: one best hit per source in the category's
// chain (category omitted -> the generic book/manga chain), with per-source
// errors reported instead of thrown. Use the hit's coverUrl/coverReferer with
// PUT /api/title/:id/metadata to apply it.
app.get('/api/metadata/search', requireMetaAuth, async (req, res) => {
  const query = String(req.query.q || '').trim();
  if (!query || query.length > 200) {
    return res.status(400).json({ error: 'Provide ?q= with 1-200 characters.' });
  }
  const category = req.query.category ? String(req.query.category) : null;
  if (category && !config.defaultCategories.includes(category)) {
    return res
      .status(400)
      .json({ error: `category must be one of: ${config.defaultCategories.join(', ')}.` });
  }
  try {
    const { results, errors } = await searchCandidates(query, category);
    res.json({ query, category, results, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bulk fetch: queue every title that still has no description (a big library
// takes a while, so it runs in the background); the UI polls
// /api/metadata/status for progress. Already-queued titles are deduplicated.
// Titles that matched a source before but got no synopsis are retried too —
// the chain now includes Wikipedia, which knows far more than the
// book/comic databases alone. Manga without a rating are picked up as well,
// so an existing library fills in its scores without touching anything else.
//
// A title we already looked up and found nothing for is skipped until
// META_RETRY_AFTER_MS has passed, so pressing the button again does not
// re-query the thousands of dead ends (single-issue comic dumps, obscure
// one-shots) that will never match. Fetching a single title is unaffected.
//
// { force: true } re-runs the match for titles that already have metadata —
// the repair path for entries the old format-first routing sent to the book
// databases; { category } or { categories } narrows it (e.g. ['Manga','Mags']).
// Without force, titles whose stored metadata came from a source the
// category's current chain no longer queries are queued as well, so the
// ordinary button self-heals wrong-source entries. Forced re-fetches overwrite
// what is stored: a chain match replaces a book-source one, a title the chain
// does not know loses its stale description (see fetchMetadata's clear rule),
// and a match from a different source refreshes its downloaded cover.
//
// Titles with manually edited metadata (PUT /api/title/:id/metadata) are
// excluded from every mode, force included — a hand-corrected record is not
// something a bulk run may overwrite. Unlock them first to hand them back.
// Titles marked missing (file not on disk) are skipped too: the shelf hides
// them, so there is nothing to display a synopsis or cover for — a later run
// picks them up once the files are back.
const META_RETRY_AFTER_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
app.post('/api/metadata/fetch-all', requireAuth, (req, res) => {
  const { force, category, categories } = req.body || {};
  const cats = Array.isArray(categories) ? categories.filter(Boolean) : category ? [category] : null;
  let ids;
  if (force) {
    ids = q.all(
      `SELECT id FROM titles WHERE missing_at IS NULL${cats ? ` AND category IN (${cats.map(() => '?').join(', ')})` : ''} ORDER BY category, title`,
      ...(cats || [])
    ).map((r) => r.id);
  } else {
    // The category narrowing applies here too — it used to only filter the
    // force branch, so an ordinary { categories: ['Mags'] } run silently
    // queued the whole library.
    const catClause = cats ? ` AND category IN (${cats.map(() => '?').join(', ')})` : '';
    ids = new Set(
      q.all(
        `SELECT id FROM titles
          WHERE (description IS NULL OR description = ''
                 OR (category = 'Manga' AND meta_score IS NULL))
            AND (meta_tried_at IS NULL OR meta_tried_at < ?)
            AND meta_manual_at IS NULL
            AND missing_at IS NULL${catClause}`,
        Date.now() - META_RETRY_AFTER_MS,
        ...(cats || [])
      ).map((r) => r.id)
    );
    // Stored metadata whose source the category's current chain no longer
    // queries is stale by construction — a book synopsis on a manga or
    // magazine, left over from earlier routing. Queue those too, so the
    // ordinary button repairs wrong-source entries, descriptions included,
    // without needing a forced run.
    for (const r of q.all(
      `SELECT id, category, meta_source FROM titles WHERE meta_source IS NOT NULL AND description IS NOT NULL AND description != '' AND meta_manual_at IS NULL AND missing_at IS NULL${catClause}`,
      ...(cats || [])
    )) {
      const chain = chainSourcesFor(r.category, null);
      if (!r.meta_source.split('+').some((s) => chain.includes(s))) ids.add(r.id);
    }
    ids = [...ids];
  }
  resetMetaJob();
  const started = enqueueMetadata(ids, { job: true });
  const heldManual = q.get('SELECT COUNT(*) AS n FROM titles WHERE meta_manual_at IS NOT NULL').n;
  res.json({ started, running: metadataStatus().running, heldManual });
});

app.get('/api/metadata/status', requireAuth, (req, res) => {
  res.json(metadataStatus());
});

// Emergency exit for a wedged metadata worker thread (see
// restartMetadataWorker in pipeline.js): one API call clears the hung thread
// and all queued state, so a hang no longer requires restarting the server.
app.post('/api/metadata/restart-worker', requireMetaAuth, (req, res) => {
  const { before, killed } = restartMetadataWorker();
  res.json({
    ok: true,
    killed,
    wasRunning: before.running,
    pendingBefore: before.total,
    status: metadataStatus(),
  });
});

// ---------- content serving ----------

app.get('/api/title/:id/cover', requireAuth, (req, res) => {
  const title = getTitle(req.params.id);
  if (!title || !title.cover) return res.status(404).send();
  let spec;
  try {
    spec = JSON.parse(title.cover);
  } catch {
    return res.status(404).send();
  }
  if (spec.file) {
    const file = libPath(spec.file);
    if (!fs.existsSync(file)) return res.status(404).send();
    return sendImage(res, file);
  }
  if (spec.data) {
    // cover downloaded by a metadata fetch — lives in DATA_DIR, not the library
    const file = path.join(config.dataDir, spec.data);
    if (!fs.existsSync(file)) return res.status(404).send();
    return sendImage(res, file);
  }
  if (spec.zip && spec.entry) {
    try {
      const zip = openZip(libPath(spec.zip));
      const entry = zip.getEntry(spec.entry);
      if (!entry) return res.status(404).send();
      res.type(CONTENT_TYPES[path.extname(spec.entry).toLowerCase()] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.send(entry.getData());
    } catch {
      return res.status(404).send();
    }
  }
  res.status(404).send();
});

app.get('/api/chapter/:id/file', requireAuth, (req, res) => {
  const chapter = getChapter(req.params.id);
  if (!chapter || !['pdf', 'epub', 'txt'].includes(chapter.kind)) {
    return res.status(404).json({ error: 'No file for this chapter.' });
  }
  const filePath = libPath(chapter.path);
  if (!fs.existsSync(filePath)) return res.status(410).json({ error: 'File missing on disk.' });
  res.type(CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.sendFile(filePath);
});

app.get('/api/chapter/:id/page/:n', requireAuth, (req, res) => {
  const chapter = getChapter(req.params.id);
  if (!chapter) return res.status(404).json({ error: 'Not found.' });
  const n = Number(req.params.n);
  if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: 'Bad page number.' });

  res.setHeader('Cache-Control', 'private, max-age=3600');
  const chapterPath = libPath(chapter.path);

  if (chapter.kind === 'images') {
    const names = chapterImages(chapterPath);
    if (n > names.length) return res.status(404).json({ error: 'Page out of range.' });
    return sendImage(res, path.join(chapterPath, names[n - 1]));
  }

  if (chapter.kind === 'cbz') {
    const names = zipImages(chapterPath);
    if (n > names.length) return res.status(404).json({ error: 'Page out of range.' });
    try {
      const zip = openZip(chapterPath);
      const entry = zip.getEntry(names[n - 1]);
      if (!entry) return res.status(404).json({ error: 'Page missing inside archive.' });
      res.type(CONTENT_TYPES[path.extname(names[n - 1]).toLowerCase()] || 'application/octet-stream');
      return res.send(entry.getData());
    } catch {
      return res.status(500).json({ error: 'Could not read archive.' });
    }
  }

  res.status(400).json({ error: 'This chapter type has no pages.' });
});

// ---------- app shell ----------

app.use(express.static(path.join(ROOT, 'public')));
app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(path.join(ROOT, 'public', 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  logError('http', 'unhandled request error', err);
  if (!res.headersSent) res.status(500).json({ error: 'Internal server error.' });
});

// ---------- boot ----------

// Make sure the default category folders exist on first run.
// (Skipped silently when the library is mounted read-only — they must then
// already exist in the mount.)
for (const cat of config.defaultCategories) {
  try {
    fs.mkdirSync(path.join(config.libraryDir, cat), { recursive: true });
  } catch {
    // read-only library mount; nothing to create
  }
}

// The site comes up first and is usable immediately. Only once it is
// listening does the background scan start — on its own worker thread,
// logging everything and updating the shelf live via SSE.
app.listen(config.port, () => {
  log('server', `Shelfreader listening on http://localhost:${config.port}`);
  log('server', `library: ${config.libraryDir}`);
  log('server', `data:    ${config.dataDir}`);
  // a previous crash may have left queries in transaction.log — replay them
  const replayed = replayTransactionLog();
  if (replayed) {
    log('db', `replayed ${replayed} incomplete quer${replayed === 1 ? 'y' : 'ies'} from transaction.log`);
  }
  startScan();
});