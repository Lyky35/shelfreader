#!/usr/bin/env node
/**
 * MangaTown update checker for Shelfreader.
 *
 * Maps library manga to their MangaTown (mangatown.com) series pages, reports
 * which ones have chapters newer than the local copy, and — on request —
 * downloads the missing chapters as CBZ files into the series folder.
 *
 *   node scripts/mangatown-updates.js check                 # scan + report
 *   node scripts/mangatown-updates.js check --title Berserk
 *   node scripts/mangatown-updates.js download Berserk      # fetch new chapters
 *   node scripts/mangatown-updates.js download --all-new
 *
 * How a title is mapped (first hit wins, all polite):
 *   1. direct slug guess   /manga/<slugified-title>/   (popular titles resolve)
 *   2. site search         /search?name=<clean title>  (scored title match; a
 *                          one-letter spelling drift — "Roboco" vs the site's
 *                          "Roboko" — is accepted but flagged for review)
 *   3. AniList variants    the app stores the matched AniList id in
 *                          titles.meta_ref; romaji/synonym titles bridge the
 *                          "listed under their Japanese name" gap
 *   4. distinctive tokens  last resort, flagged "token" in the report
 * Unknown slugs redirect to /search?…, which is how a miss is told from a hit;
 * licensed series ("has been licensed, it is not available") are detected and
 * skipped — MangaTown removes those on purpose.
 *
 * State (slug, latest chapters, what's new) lives in a JSON file next to the
 * database so long scans are resumable and `download` never re-searches.
 *
 * Options:
 *   --db <path>        database file   (default $DATA_DIR/shelfreader.db)
 *   --library <dir>    library root    (default $LIBRARY_DIR)
 *   --state <path>     state file      (default <dataDir>/mangatown-updates.json)
 *   --category <name>  category filter (default Manga)
 *   --title <exact>    only this DB title
 *   --limit <n>        at most n titles this run
 *   --force            re-check titles already in the state file
 *   --gap <ms>         min gap between site requests (default 2000)
 *   --img-gap <ms>     min gap between chapter-image fetches (default 400)
 *   --max <n>          download: at most n new chapters per title
 *   --stage            download: create missing series folders (staging mirror)
 *
 * Reads the database only — safe to run while Shelfreader is up. Downloaded
 * chapters appear in Shelfreader after the next library scan.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';

// ---------- config ----------
const argv = process.argv.slice(2);
const mode = argv[0] === 'download' ? 'download' : 'check';
function opt(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  if (i > -1 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return fallback;
}
const has = (name) => argv.includes(`--${name}`);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dataDir = path.resolve(opt('db', '') ? path.dirname(opt('db', '')) : process.env.DATA_DIR || path.join(ROOT, 'data'));
const dbPath = path.resolve(opt('db', path.join(dataDir, 'shelfreader.db')));
const libraryDir = path.resolve(opt('library', process.env.LIBRARY_DIR || path.join(ROOT, 'library')));
const statePath = path.resolve(opt('state', path.join(dataDir, 'mangatown-updates.json')));
const category = opt('category', 'Manga');
const titleFilter = opt('title', null);
const limit = Number(opt('limit', '0')) || 0;
const force = has('force');
const siteGap = Number(opt('gap', '2000')) || 2000;
const imgGap = Number(opt('img-gap', '400')) || 400;
const maxChapters = Number(opt('max', '0')) || 0;
const stage = has('stage');

const BASE = 'https://www.mangatown.com';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// ---------- polite HTTP ----------
let lastRequest = 0;
async function gate() {
  const wait = lastRequest + siteGap - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequest = Date.now();
}
async function get(url, opts = {}) {
  const { referer = BASE + '/', retries: retriesLeft = 1, headers: extraHeaders, ...rest } = opts;
  // `retries` must be mutable — the backoff paths below decrement it.
  // Destructuring it straight into a const made every 429/502/503 (and every
  // network-error retry) throw "Assignment to constant variable": the retry
  // layer never ran, and each rate-limit hit became a bogus chapter failure
  // with a 6h cooldown (23 in the driver log before this fix — Acid Town,
  // Almark, Akane-banashi, 365 Days #71, …). fanfox-top.js is unaffected
  // (its loop decrements a separate `let attempt`).
  let retries = retriesLeft;
  for (;;) {
    await gate();
    let res;
    try {
      res = await fetch(url, {
        redirect: 'follow',
        ...rest,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: referer,
          ...extraHeaders,
        },
      });
    } catch (err) {
      if (retries-- > 0) {
        await new Promise((r) => setTimeout(r, 10000));
        continue;
      }
      throw err;
    }
    if ((res.status === 429 || res.status === 502 || res.status === 503) && retries-- > 0) {
      process.stderr.write(`  (HTTP ${res.status}, backing off 15s)\n`);
      await new Promise((r) => setTimeout(r, 15000));
      continue;
    }
    return res;
  }
}

// ---------- title cleaning / matching (mirrors server/metadata.js) ----------
function cleanTitle(t) {
  return String(t || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(?:v\d+|vol\.?\s*\d+|ch(?:apter)?\.?\s*\d+|ep\.?\s*\d+|#\d+)\b.*$/i, '')
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const stripThe = (s) => s.replace(/^the +/, '');
function matchScore(query, candidate) {
  const a = stripThe(normalizeTitle(query));
  const b = stripThe(normalizeTitle(candidate));
  if (!a || !b) return 0;
  if (a === b) return 3;
  if (b.startsWith(a)) return 2;
  if (b.includes(a)) return 1;
  if (a.includes(b) && b.length >= 4) return 1;
  return 0;
}
function slugify(t) {
  return cleanTitle(t)
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, '_');
}
function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

const STOPWORDS = new Set([
  'the', 'and', 'with', 'from', 'that', 'this', 'into', 'about', 'after', 'before',
  'over', 'under', 'for', 'you', 'your', 'are', 'was', 'his', 'her', 'its', 'not',
  'but', 'all', 'can', 'will', 'one', 'has', 'have', 'had', 'who', 'why', 'how',
]);
function distinctiveTokens(t) {
  return normalizeTitle(cleanTitle(t))
    .split(' ')
    .filter((w) => w.length >= 5 && !STOPWORDS.has(w));
}
/** Bounded Levenshtein; returns max+1 as soon as the distance exceeds max. */
function editDistance(a, b, max) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > max) return max + 1;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[n];
}
/**
 * Localization spellings drift from romaji by a letter or two — the library
 * says "Me & Roboco" while the site files it under "Boku to Roboko". When no
 * strict match exists, accept a distinctive word (5+ letters, not a stopword)
 * that is exactly one edit away from a word in the candidate title. Scored
 * below any containment match and flagged for review in the report.
 * Distance 0 (a shared word like "bride" or "world") must NOT match: common
 * words appear across unrelated series and produced wrong-series matches.
 */
const FUZZY_SCORE = 0.5;
function fuzzyWordMatch(query, candidate) {
  const qw = distinctiveTokens(query);
  if (!qw.length) return 0;
  const cw = normalizeTitle(candidate).split(' ');
  for (const q of qw) {
    for (const c of cw) {
      if (c.length >= 5 && !STOPWORDS.has(c) && editDistance(q, c, 1) === 1) return FUZZY_SCORE;
    }
  }
  return 0;
}

// ---------- site ----------
/** A real manga page: no redirect to /search and a chapter_content block. */
function isMangaPage(res, html) {
  if (/\/search\?/.test(res.url)) return false; // unknown slugs redirect here
  return html.includes('chapter_content');
}
function parseMangaPage(html) {
  const licensed = /has been licensed/i.test(html);
  const nums = new Set();
  for (const m of html.matchAll(/href="\/manga\/[^"]*?\/(?:v\d+\/)?c(\d+(?:\.\d+)?)\/?"/g)) {
    nums.add(parseFloat(m[1]));
  }
  const statusM = /Status\(s\):[\s\S]{0,80}?(Ongoing|Completed|Cancelled)/i.exec(html);
  return {
    licensed,
    chapters: [...nums].sort((a, b) => a - b),
    status: statusM ? statusM[1] : '?',
  };
}
async function searchByName(name) {
  const url = `${BASE}/search?name=${encodeURIComponent(name)}&name_method=cw&advopts=1`;
  const res = await get(url);
  if (!res.ok) return [];
  const html = await res.text();
  const out = [];
  for (const m of html.matchAll(
    /<a[^>]*class="manga_cover"[^>]*href="\/manga\/([^"/]+)\/"[^>]*title="([^"]*)"/g
  )) {
    out.push({ slug: m[1], title: decodeEntities(m[2]) });
  }
  return out;
}

// ---------- AniList title variants ----------
let lastAnilist = 0;
async function anilistVariants(id) {
  const wait = lastAnilist + 700 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastAnilist = Date.now();
  const query = `query($id:Int){Media(id:$id){title{romaji english} synonyms}}`;
  try {
    const res = await fetch('https://anilist.co/graphlql', {
      method: 'POST',
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { id: Number(id) } }),
    });
    if (!res.ok) return [];
    const json = await res.json();
    const m = json?.data?.Media;
    if (!m) return [];
    const out = [];
    for (const t of [m.title?.english, m.title?.romaji]) if (t) out.push(t);
    for (const s of m.synonyms || []) if (s && out.length < 6) out.push(s);
    return out;
  } catch {
    return [];
  }
}

// ---------- database ----------
if (!fs.existsSync(dbPath)) {
  console.error(`No database at ${dbPath} — pass --db <path> or set DATA_DIR.`);
  process.exit(1);
}
const db = new DatabaseSync(dbPath, { readOnly: true });

function userLatestChapter(titleId) {
  let max = 0;
  for (const c of db.prepare(`SELECT title FROM chapters WHERE title_id = ?`).all(titleId)) {
    // chapter titles carry release parentheticals: "Berserk 362 (2024) (Digital)"
    const bare = c.title.replace(/(?:\s*\([^)]*\))+\s*$/, '').trim();
    const m = /(\d+(?:\.\d+)?)\s*$/.exec(bare);
    if (m) max = Math.max(max, parseFloat(m[1]));
  }
  return max || null;
}
/**
 * Naming pattern for new CBZs, mirrored from the highest-numbered existing
 * chapter file: "Berserk 362 (2024) (Digital) (1r0n).cbz" yields prefix
 * "Berserk" and suffix " (2024) (Digital) (1r0n)" so new chapters look like
 * the rest of the library (and dedupe against files already on disk).
 */
function chapterNaming(titleId, title) {
  const rows = db
    .prepare(`SELECT path FROM chapters WHERE title_id = ? ORDER BY idx DESC`)
    .all(titleId);
  for (const r of rows) {
    const base = path.basename(r.path).replace(/\.[^.]+$/, '');
    const m = /^(.*?)\s*(\d+(?:\.\d+)?)(\s*(?:\([^)]*\))+\s*)$/.exec(base);
    if (m && m[1].trim()) return { prefix: m[1].trim(), suffix: m[3].trim() };
  }
  return { prefix: cleanTitle(title), suffix: '' };
}

// ---------- state ----------
let state = {};
try {
  state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
} catch {
  state = {};
}
function saveState() {
  const tmp = statePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, statePath);
}
process.on('SIGINT', () => {
  saveState();
  console.log('\nstate saved — rerun to resume.');
  process.exit(130);
});

// ---------- mapping ----------
async function trySlugGuess(title) {
  const base = slugify(title);
  if (!base) return null;
  for (const slug of [base, `${base}_1`]) {
    const res = await get(`${BASE}/manga/${slug}/`);
    const html = await res.text();
    if (!isMangaPage(res, html)) continue;
    // A guessed slug could in principle be a different work — verify the page
    // heading really is this title before trusting it.
    const h1 = /<h1[^>]*>([^<]+)<\/h1>/.exec(html);
    if (h1 && matchScore(cleanTitle(title), decodeEntities(h1[1])) < 1) continue;
    const info = parseMangaPage(html);
    return { slug, siteTitle: decodeEntities(h1 ? h1[1] : title), matchScore: 3, matchVia: 'guess', ...info };
  }
  return null;
}
async function trySearch(query, candidates, via) {
  let hits = [];
  try {
    hits = await searchByName(query);
  } catch {
    return null;
  }
  let best = null;
  for (const h of hits) {
    let score = 0;
    for (const c of candidates) {
      score = Math.max(score, matchScore(c, h.title), fuzzyWordMatch(c, h.title));
    }
    if (score > 0 && (!best || score > best.score)) best = { ...h, score };
  }
  if (!best) return null;
  const res = await get(`${BASE}/manga/${best.slug}/`);
  const html = await res.text();
  if (!isMangaPage(res, html)) return null;
  const info = parseMangaPage(html);
  return { slug: best.slug, siteTitle: best.title, matchScore: best.score, matchVia: via, ...info };
}

async function mapTitle(row) {
  const clean = cleanTitle(row.title);
  const candidates = [clean];

  // 1. direct slug guess
  const guess = await trySlugGuess(row.title);
  if (guess) return guess;

  // 2. site search on the cleaned title (strict match, or a flagged fuzzy one)
  const direct = await trySearch(clean, candidates, 'search');
  if (direct && direct.matchScore >= FUZZY_SCORE) return direct;

  // 3. AniList variants (romaji / synonyms) when the app matched this title there
  if (/anilist/.test(row.meta_source || '') && /^\d+$/.test(row.meta_ref || '')) {
    const variants = await anilistVariants(row.meta_ref);
    for (const v of variants) {
      if (!v) continue;
      candidates.push(v);
      const hit = await trySearch(v, candidates, 'anilist');
      if (hit && hit.matchScore >= FUZZY_SCORE) return hit;
    }
  }

  // 4. distinctive tokens — flagged, because this is the shakiest route
  for (const tok of distinctiveTokens(row.title).slice(0, 2)) {
    const hits = await searchByName(tok);
    const tn = normalizeTitle(tok);
    const hit = hits.find((h) => normalizeTitle(h.title).includes(tn));
    if (hit) {
      const res = await get(`${BASE}/manga/${hit.slug}/`);
      const html = await res.text();
      if (isMangaPage(res, html)) {
        return { slug: hit.slug, siteTitle: decodeEntities(hit.title), matchScore: 1, matchVia: 'token', ...parseMangaPage(html) };
      }
    }
  }
  return direct; // best-effort from step 2 (score 0) or null
}

// ---------- check ----------
function selectTitles() {
  let sql = `SELECT id, title, path, meta_source, meta_ref FROM titles WHERE category = ?`;
  const args = [category];
  if (titleFilter) {
    sql += ` AND title = ?`;
    args.push(titleFilter);
  }
  sql += ` ORDER BY title`;
  return db.prepare(sql).all(...args);
}

async function cmdCheck() {
  const rows = selectTitles();
  let done = 0;
  let fresh = 0; // titles actually (re)checked this run — what --limit budgets
  const stats = { ok: 0, updates: 0, licensed: 0, notfound: 0, error: 0, skipped: 0 };
  const RESOLVE_RETRY_MS = 30 * 24 * 60 * 60 * 1000; // series get added/removed; re-check monthly
  for (const row of rows) {
    if (limit && fresh >= limit) break;
    const prev = state[row.title];
    // notfound and gone titles may come back (re-added series, licensing);
    // re-check them on the same monthly window instead of skipping forever.
    const recheckStale =
      (prev?.status === 'notfound' || prev?.status === 'gone') &&
      (!prev.checkedAt || Date.now() - prev.checkedAt > RESOLVE_RETRY_MS);
    if (prev && !force && prev.status && prev.status !== 'error' && !recheckStale) {
      stats.skipped++;
      // only surface cached titles that still have something new — a silent
      // skip for everything else keeps a 2,600-title run readable
      if (prev.status === 'ok' && prev.newChapters?.length) report(row, prev, true);
      done++;
      continue;
    }
    fresh++;
    let mapped;
    try {
      mapped = await mapTitle(row);
    } catch (err) {
      state[row.title] = { ...(prev || {}), status: 'error', error: String(err.message), checkedAt: Date.now() };
      saveState();
      stats.error++;
      console.log(`✗ ${row.title}: ${err.message}`);
      done++;
      continue;
    }
    const userLatest = userLatestChapter(row.id);
    if (!mapped) {
      state[row.title] = { status: 'notfound', userLatest, checkedAt: Date.now() };
      saveState();
      stats.notfound++;
      console.log(`– ${row.title}: not on MangaTown`);
      done++;
      continue;
    }
    const entry = {
      slug: mapped.slug,
      siteTitle: mapped.siteTitle,
      matchScore: mapped.matchScore,
      matchVia: mapped.matchVia,
      status: mapped.licensed ? 'licensed' : 'ok',
      siteStatus: mapped.status,
      siteLatest: mapped.chapters.length ? mapped.chapters[mapped.chapters.length - 1] : null,
      userLatest,
      newChapters: userLatest
        ? mapped.chapters.filter((n) => n > userLatest)
        : mapped.chapters,
      downloaded: prev?.downloaded || [],
      checkedAt: Date.now(),
    };
    state[row.title] = entry;
    saveState();
    if (entry.status === 'licensed') stats.licensed++;
    else {
      stats.ok++;
      if (entry.newChapters.length) stats.updates++;
    }
    report(row, entry, false);
    done++;
  }
  db.close();
  console.log(
    `\n=== ${done} processed (${fresh} newly checked): ${stats.updates} with updates, ${stats.ok - stats.updates} up to date, ` +
      `${stats.licensed} licensed/removed, ${stats.notfound} not found, ${stats.error} errors, ${stats.skipped} cached`
  );
  if (stats.updates) console.log('Download with: node scripts/mangatown-updates.js download "<title>"');
}

function report(row, entry, cached) {
  const verify = entry.matchVia === 'token' || entry.matchScore < 1;
  const tag =
    (verify ? ` [${entry.matchVia} match — verify]` : '') + (cached ? ' (cached)' : '');
  if (entry.status === 'licensed') {
    console.log(`⚠ ${row.title}: licensed — removed from MangaTown${tag}`);
    return;
  }
  if (entry.status === 'notfound') {
    console.log(`– ${row.title}: not on MangaTown${tag}`);
    return;
  }
  const alt = entry.siteTitle && normalizeTitle(entry.siteTitle) !== normalizeTitle(row.title)
    ? ` as "${entry.siteTitle}"`
    : '';
  if (!entry.newChapters.length) {
    console.log(`✓ ${row.title}${alt}: up to date (ch ${entry.siteLatest})${tag}`);
    return;
  }
  const n = entry.newChapters;
  const span = n.length <= 6 ? n.join(', ') : `${n[0]}–${n[n.length - 1]} (${n.length})`;
  console.log(
    `↑ ${row.title}${alt}: you ch ${entry.userLatest ?? '?'} → site ch ${entry.siteLatest} | ${n.length} new: ${span}${tag}`
  );
}

// ---------- download ----------
// MangaTown chapter URLs are zero-padded to three digits — the site's own
// links read /manga/<slug>/c008/ and /manga/<slug>/c009.5/. An unpadded c8
// or c35 answers 200 with a reader-less shell (no total_pages / img#image),
// which is why every chapter below 100 failed while 100+ worked: padStart is
// a no-op at three digits, so c100+ was always already canonical.
const MAX_CHAPTER_FAILS = 5;

async function downloadChapter(slug, chapterNum, destDir, prefix, suffix) {
  const ch = String(chapterNum);
  const padded = ch.includes('.')
    ? ch.replace(/^(\d+)(\D.*)$/, (_, digits, rest) => digits.padStart(3, '0') + rest)
    : ch.padStart(3, '0');
  const pageUrl = `${BASE}/manga/${slug}/c${padded}/`;
  const res = await get(pageUrl, { referer: `${BASE}/manga/${slug}/` });
  if (!res.ok) throw new Error(`chapter page HTTP ${res.status}`);
  const html = await res.text();
  const totalM = /total_pages\s*=\s*(\d+)/.exec(html);
  const imgM = /<img\s+src="([^"]+)"\s+id="image"/.exec(html);
  if (!totalM || !imgM) throw new Error('chapter page has no image/total_pages');
  const total = Number(totalM[1]);
  let src = imgM[1];
  if (src.startsWith('//')) src = 'https:' + src;
  // Page images sit at <dir>/<letter><number>.<ext> — the letter varies by
  // series ("c001.jpg" on Berserk, "r001.jpg" on Roboco, "m000.jpg" on
  // Berserk 363), and some chapters number pages from 000 instead of 001.
  // Keep the first page's prefix and start number, then walk total_pages.
  const IMG_RE = /([A-Za-z]?)(\d+)(\.\d+)?\.(jpe?g|png|webp|gif)(\?[^"']*)?$/i;
  // Signed-CDN filenames (zjcdn "compressed/" dirs): <letter><nnn>-<64 hex>.jpg.
  // IMG_RE must NOT be allowed to see them: its tail-fragment match "succeeds"
  // on the hash's last letters+digits ("…d0.jpg" -> start 0, "…69261136.jpg" ->
  // start 69261136) and the loop then fabricates URLs that do not exist — that
  // was the #DRCL 13-24 failure wave. Detection is structural instead: a dash
  // followed by a long hex run before the extension. Sequential names in the
  // same dirs ("q000.jpg", chapter 26) never carry it and keep deriving.
  const SIGNED_RE = /-[0-9a-f]{16,}\.(jpe?g|png|webp|gif)(\?[^"']*)?$/i;
  const m0 = SIGNED_RE.test(src) ? null : IMG_RE.exec(src);
  let ext, start, pad, urlFor;
  if (m0) {
    const [whole, letter, digits, , extRaw, query = ''] = m0;
    ext = extRaw.toLowerCase();
    start = parseInt(digits, 10);
    pad = Math.max(digits.length, String(start + total - 1).length);
    urlFor = (p) => src.slice(0, m0.index) + letter + String(p).padStart(pad, '0') + '.' + ext + query;
  } else {
    // Signed-CDN chapters (e.g. decimal chapters served from zjcdn's
    // "compressed/" dirs) embed a per-page signature in the filename, so
    // page numbers cannot be incremented into the next URL. The reader
    // serves each page as <chapter>/N.html and every such page carries its
    // own signed image URL (verified on #DRCL c007.5: r001-001b…,
    // r002-001e…, r003-abae… all differ), so walk those instead.
    const extM = /\.(jpe?g|png|webp|gif)/i.exec(src);
    if (!extM) throw new Error(`cannot derive page URLs from ${src}`);
    ext = extM[1].toLowerCase();
    start = 1;
    pad = Math.max(3, String(total).length);
    urlFor = async (p) => {
      const ph = await get(`${pageUrl}${p}.html`, { referer: pageUrl });
      if (!ph.ok) throw new Error(`page ${p}/${total}: reader page HTTP ${ph.status}`);
      const pimg = /<img\s+src="([^"]+)"\s+id="image"/.exec(await ph.text());
      if (!pimg) throw new Error(`page ${p}/${total}: no image in reader page`);
      const iu = pimg[1];
      return iu.startsWith('//') ? 'https:' + iu : iu;
    };
  }
  const cbzName = `${prefix} ${chapterNum}${suffix ? ' ' + suffix : ''}.cbz`;
  const dest = path.join(destDir, cbzName);
  if (fs.existsSync(dest)) {
    // An earlier attempt may have landed this chapter (a failed run
    // retried after a backoff) — check before spending a request on pages.
    console.log(`  – ${cbzName} already exists, skipping`);
    return { skipped: true };
  }
  const dir = fs.mkdtempSync(path.join(ROOT, '.mt-dl-'));
  const files = [];
  try {
    for (let p = start; p < start + total; p++) {
      const url = await urlFor(p);
      const imgOpts = {
        referer: pageUrl,
        headers: { Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
      };
      let r = await get(url, imgOpts);
      if (r.status === 403) {
        // The CDN occasionally lacks a page the site declares (most often the
        // very last one — declared counts run off by one). One retry in case
        // it was a transient block; a 403 on the final page is then accepted
        // as a site-side gap, a 403 mid-chapter stays a hard error.
        await new Promise((rr) => setTimeout(rr, 5000));
        r = await get(url, imgOpts);
      }
      if (!r.ok) {
        if (r.status === 403 && p === start + total - 1 && files.length) {
          console.log(
            `  ! declared ${total} pages but page ${p} is missing on the CDN — keeping ${files.length} page(s)`
          );
          break;
        }
        throw new Error(`page ${p}/${total}: HTTP ${r.status}`);
      }
      const buf = Buffer.from(await r.arrayBuffer());
      // name pages by zero-padded number so the CBZ entries sort in order
      const f = path.join(dir, `${String(p).padStart(pad, '0')}.${ext}`);
      fs.writeFileSync(f, buf);
      files.push(f);
      // images get their own (shorter) politeness gap
      const w = lastRequest + imgGap - Date.now();
      if (w > 0) await new Promise((rr) => setTimeout(rr, w));
    }
    if (!files.length) throw new Error('no pages downloaded');
    const zip = new AdmZip();
    for (const f of files) zip.addLocalFile(f, '', path.basename(f));
    if (fs.existsSync(dest)) {
      // race-safe second look: the file appeared while pages were downloading
      console.log(`  – ${cbzName} already exists, skipping`);
      return { skipped: true };
    }
    zip.writeZip(dest);
    console.log(`  ✓ ${cbzName} (${files.length} pages, ${(fs.statSync(dest).size / 1048576).toFixed(1)} MB)`);
    return { ok: true, name: cbzName };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function cmdDownload() {
  const titlesArg = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
  const allNew = has('all-new');
  if (!titlesArg && !allNew) {
    console.error('Usage: download <exact title> | download --all-new');
    process.exit(1);
  }
  let entries;
  if (allNew) {
    // Two match classes are too weak to bulk-download and stay in the report
    // as a review queue (download them explicitly by title if they check out):
    // token matches — substring hits on a single word ("things" matched an
    // unrelated title); fuzzy matches (score 0.5) — one distinctive word one
    // edit away, which is right for romaji drift ("Me & Roboco" -> "Boku to
    // Roboko") but also fires across different series ("Beauty and the Beast
    // Girl" -> "Beauty and the Beasts" via beast/beasts; four Bungo Stray
    // Dogs spin-offs -> one gaiden slug via bungo/bungou).
    const reviewable = (e) =>
      e.status === 'ok' &&
      e.newChapters?.length &&
      (e.matchVia === 'token' || (e.matchScore ?? 0) < 1);
    // Eligibility first, hold second: !reviewable alone also admits
    // notfound/gone/licensed/error entries, which carry no newChapters and
    // crash the download loop (regression from 3c7c64c, hit 2026-12-24).
    entries = Object.entries(state).filter(
      ([, e]) => e.status === 'ok' && e.newChapters?.length && !reviewable(e)
    );
    const vals = Object.values(state).filter(
      (e) => e.status === 'ok' && e.newChapters?.length
    );
    const heldToken = vals.filter((e) => e.matchVia === 'token').length;
    const heldFuzzy = vals.filter((e) => e.matchVia !== 'token' && (e.matchScore ?? 0) < 1).length;
    if (heldToken || heldFuzzy)
      console.log(
        `(held for review: ${heldToken} token-matched, ${heldFuzzy} fuzzy-matched title(s))`
      );
  } else {
    // exact DB title; check it first if unknown
    const row = db.prepare(`SELECT id, title, path FROM titles WHERE title = ?`).get(titlesArg);
    if (!row) {
      console.error(`No DB title "${titlesArg}" in category ${category}.`);
      db.close();
      process.exit(1);
    }
    if (!state[row.title] || !state[row.title].slug) {
      console.log(`"${row.title}" not in state — checking first…`);
      const mapped = await mapTitle(row);
      if (!mapped || mapped.licensed) {
        console.error('Cannot map title or series is licensed/removed.');
        db.close();
        process.exit(1);
      }
      const userLatest = userLatestChapter(row.id);
      state[row.title] = {
        slug: mapped.slug,
        siteTitle: mapped.siteTitle,
        matchScore: mapped.matchScore,
        matchVia: mapped.matchVia,
        status: 'ok',
        siteLatest: mapped.chapters[mapped.chapters.length - 1],
        userLatest,
        newChapters: userLatest ? mapped.chapters.filter((n) => n > userLatest) : mapped.chapters,
        downloaded: [],
        checkedAt: Date.now(),
      };
      saveState();
    }
    entries = [[titlesArg, state[titlesArg]]];
  }

  let downloaded = 0;
  for (const [title, entry] of entries) {
    // Belt-and-suspenders: never let one malformed state entry kill the pass.
    if (!entry || !Array.isArray(entry.newChapters)) {
      console.log(`– ${title}: no chapter list in state, skipping`);
      continue;
    }
    const row = db.prepare(`SELECT id, title, path FROM titles WHERE title = ?`).get(title);
    if (!row) continue;
    const destDir = path.join(libraryDir, row.path);
    if (!fs.existsSync(destDir)) {
      if (!stage) {
        console.log(`✗ ${title}: library folder missing (${row.path})`);
        continue;
      }
      // staging mode: mirror the library layout instead of requiring folders
      fs.mkdirSync(destDir, { recursive: true });
    }
    const { prefix, suffix } = chapterNaming(row.id, row.title);
    const todo = entry.newChapters
      .filter((n) => !entry.downloaded.includes(n))
      // Failed chapters are recorded in entry.failed and retried on a
      // growing cooldown; after MAX_CHAPTER_FAILS they are left alone
      // instead of being re-queried on every pass (removed chapters and
      // site-side takedowns answer 200 with a reader-less shell forever).
      .filter((n) => {
        const f = entry.failed && entry.failed[n];
        if (!f) return true;
        if (f.attempts >= MAX_CHAPTER_FAILS) return false;
        return Date.now() >= (f.nextRetryAt || 0);
      })
      .slice(0, maxChapters || undefined);
    if (!todo.length) {
      console.log(`✓ ${title}: nothing new to download`);
      continue;
    }
    console.log(`↓ ${title} (${entry.siteTitle}): ${todo.length} chapter(s)`);
    for (const n of todo) {
      try {
        const r = await downloadChapter(entry.slug, n, destDir, prefix, suffix);
        if (r.ok) {
          entry.downloaded.push(n);
          downloaded++;
          saveState();
        } else if (r.skipped) {
          entry.downloaded.push(n);
          saveState();
        }
      } catch (err) {
        console.error(`  ✗ chapter ${n}: ${err.message}`);
        // A chapter-page 404 can mean the whole series was removed: MangaTown
        // takedowns 404 every URL under the slug (#DRCL, Aliens Area, Agravity
        // Boys, Akane-banashi — probed 2026-12-24). Confirm once against the
        // series page; if that is gone too, stop retrying the rest instead of
        // burning the 5-round ladder per chapter on URLs that will not return.
        if (/HTTP 404/.test(err.message)) {
          try {
            const sp = await get(`${BASE}/manga/${entry.slug}/`, { referer: `${BASE}/` });
            if (!sp.ok) {
              entry.status = 'gone';
              entry.goneAt = Date.now();
              saveState();
              console.error(
                `  ⊘ ${title}: series removed from MangaTown (series page HTTP ${sp.status}) —` +
                  ` not retrying its remaining chapters`
              );
              break;
            }
          } catch {
            // probe itself failed (network); fall through to the retry ladder
          }
        }
        const failed = (entry.failed ||= {});
        const rec = (failed[n] ||= { attempts: 0, nextRetryAt: 0 });
        rec.attempts++;
        rec.nextRetryAt = Date.now() + 6 * 3600 * 1000 * 2 ** (rec.attempts - 1);
        saveState();
      }
    }
  }
  db.close();
  console.log(`\n${downloaded} chapter(s) downloaded. Rescan Shelfreader to index them.`);
}

// ---------- go ----------
if (mode === 'download') await cmdDownload();
else await cmdCheck();