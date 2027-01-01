#!/usr/bin/env node
/**
 * fanfox-top.js — download manga missing from the library, in fanfox.net
 * TOTAL-leaderboard order.
 *
 * Companion to mangatown-updates.js: same safety rules (create-only against
 * the library, skip-if-exists, never overwrite/unlink anything that is
 * already there, polite pacing with backoff), same state-file shape.
 *
 * What it does
 *   1. Fetches http://fanfox.net/totalranking/ (the TOTAL LEADERBOARD tab of
 *      /ranking/) — ~98 series, rank-ordered, no pagination.
 *   2. Matches each against the library (read-only DB snapshot if given,
 *      plus a live folder scan of <library>/Manga). Series already present
 *      (squashed-name match) are skipped; near-name matches are HELD for
 *      review instead of downloaded; a curated skip list covers same-series
 *      variants (romaji vs English release titles, spin-offs).
 *   3. For every remaining series, walks the full chapter list (the page
 *      pre-renders both the CHAPTER and VOL views — long series split
 *      across them, e.g. Martial Peak chapters 1-999 in one, 1000+ in the
 *      other — so links are collected by slug and unioned) and downloads
 *      every chapter from chapter 1 up: chapter page -> chapterfun.ashx
 *      (packed JS, eval'd in a vm context) -> image URLs -> CBZ. The handler
 *      serves a SLIDING WINDOW (page N -> images N..N+1 on most series; some
 *      batch ~10/page), so pages are walked until the chapter's own declared
 *      imagecount is collected or two consecutive pages add nothing new.
 *   4. New series land in <library>/Manga/Fanfox/<Title>/ as
 *      "<Title> <ch>.cbz" plus cover.jpg (the scanner treats a cover.* file
 *      in a series folder as the title cover, not a chapter).
 *
 * Pacing is deliberately human-like ("no big pulls"): images are fetched one
 * at a time with randomized 0.8-2s gaps, chapter pages with 1.5-3.5s gaps,
 * chapters with 2-5s gaps, a longer rest every 20 chapters and after every
 * series, and exponential backoff on 429/5xx. A full run takes days; it is
 * resumable — state + existing files are the source of truth.
 *
 * Usage:
 *   node scripts/fanfox-top.js rank      [--db <db>] [--state <json>] [--library <dir>]
 *   node scripts/fanfox-top.js status   [--state <json>]
 *   node scripts/fanfox-top.js download [--all-new | <slug>...]
 *                          [--db <db>] [--state <json>] [--library <dir>]
 *                          [--limit <n>] [--chapters <n>]
 *
 *   rank      fetch the leaderboard, report skip/held/new per series (no downloads)
 *   status    print the state file summary (no network)
 *   download  --all-new walks every new series in rank order (and resumes any
 *             series the state file has unfinished); explicit slugs download
 *             just those (held series included — you asked for them; --force
 *             overrides the skip list for a specific series); --limit caps
 *             series this run, --chapters caps chapters per series (both used
 *             for smoke tests); --redo-incomplete re-downloads (overwrites)
 *             existing CBZs that hold fewer images than the site exposes —
 *             repair for our own incomplete output; WITHOUT it an existing
 *             file is never touched (no-delete rule).
 *
 * The only deletions in the whole pipeline are the script's own per-chapter
 * image staging dirs under /tmp, removed after a successful CBZ write
 * (failed chapters keep their staging for inspection). The lock file is
 * never unlinked — it is overwritten by its owner and checked by pid.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import AdmZip from 'adm-zip';

const BASE = 'http://fanfox.net';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// ---------- pacing (human-like: no bursts, randomized gaps) ----------
const IMG_GAP = [800, 2000]; // ms between page images
const PAGE_GAP = [1500, 3500]; // ms between chapter-page / chapterfun fetches
const CHAPTER_GAP = [2000, 5000]; // ms between chapters
const REST_EVERY = 20; // chapters between longer rests
const REST_LONG = [60000, 150000];
const SERIES_REST = [120000, 240000]; // ms after each finished series
const jitter = ([lo, hi]) => lo + Math.random() * (hi - lo);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepJ = (range) => pause(Math.round(jitter(range)));

// ---------- HTTP with backoff ----------
async function get(url, opts = {}) {
  const { referer = BASE + '/', retries = 5, headers: extraHeaders, ...rest } = opts;
  let attempt = 0;
  for (;;) {
    let res;
    try {
      res = await fetch(url, {
        redirect: 'follow',
        ...rest,
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: referer,
          ...extraHeaders,
        },
      });
    } catch (err) {
      if (attempt++ < retries) {
        const wait = Math.min(15000 * 2 ** attempt, 300000) + Math.random() * 10000;
        process.stderr.write(`  (network error ${err.message}, retrying in ${Math.round(wait / 1000)}s)\n`);
        await pause(wait);
        continue;
      }
      throw err;
    }
    if ((res.status === 429 || res.status >= 500) && attempt++ < retries) {
      const wait = Math.min(60000 * 2 ** attempt, 900000) + Math.random() * 30000;
      process.stderr.write(`  (HTTP ${res.status}, backing off ${Math.round(wait / 1000)}s)\n`);
      await pause(wait);
      continue;
    }
    return res;
  }
}
async function getText(url, opts) {
  const res = await get(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// ---------- title normalization / library matching ----------
const stripParens = (s) => String(s || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
/** squash: lowercase alphanumerics only — "One-Punch Man" == "Onepunch-Man". */
const squash = (s) => stripParens(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const STOP = new Set([
  'the', 'and', 'with', 'that', 'this', 'from', 'into', 'about', 'over', 'under',
  'for', 'you', 'your', 'are', 'was', 'were', 'has', 'have', 'had', 'who', 'whom',
  'its', 'his', 'her', 'they', 'them', 'been', 'being', 'not', 'but', 'all', 'any',
]);
const tokens = (s) =>
  new Set(
    stripParens(s)
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
  );

/** Folder/title name as it will appear on disk. Colons become " - " (the
 *  library's own convention), characters SMB/Windows reject are dropped. */
function folderName(t) {
  return String(t)
    .replace(/:/g, ' - ')
    .replace(/[?*<>|"/\\]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 120);
}

/** Chapter number for filenames: "001"->"1", "000"->"0", "542.5" stays. */
function fmtCh(text) {
  const [i, d] = String(text).split('.');
  const ii = String(parseInt(i, 10));
  if (d == null) return ii;
  return d === '0' ? ii : `${ii}.${d}`;
}

// Same-series variants the user asked to skip for now (verified by hand
// against the library on 2026-12-23; "skip variations of same manga").
// Keyed by squashed fanfox title so a slug rotation can't defeat the skip;
// slug kept as a secondary match. User can override per-series with:
//   download <slug> --force
const VARIANT_SKIP = [
  { slug: 'onepunch_man_1', title: 'Onepunch-Man', reason: 'hyphen variant of "One-Punch Man" (also caught by squash match)' },
  { slug: 'boku_no_hero_academia', title: 'Boku no Hero Academia', reason: 'romaji of "My Hero Academia (2015-2025)"' },
  { slug: 'mairimashita_iruma_kun', title: 'Mairimashita! Iruma-kun', reason: 'romaji of "Welcome to Demon School! Iruma-kun"' },
  { slug: 'tomo_chan_wa_onna_no_ko', title: 'Tomo-chan wa Onna no ko!', reason: 'romaji of "Tomo-chan is a Girl!"' },
  { slug: 'please_don_t_bully_me_nagatoro', title: "Please don't bully me, Nagatoro", reason: 'alt title of "Don\'t Toy With Me, Miss Nagatoro"' },
  { slug: 'shokugeki_no_soma', title: 'Shokugeki no Soma', reason: 'romaji of "Food Wars! - Shokugeki no Soma"' },
  { slug: 'kaguya_sama_wa_kokurasetai_tensai_tachi_no_renai_zunousen', title: 'Kaguya-sama wa Kokurasetai - Tensai-tachi no Renai Zunousen', reason: 'romaji of "Kaguya-sama - Love Is War"' },
  { slug: 'kimetsu_no_yaiba', title: 'Kimetsu no Yaiba', reason: 'library has the Kimetsu no Yaiba spin-offs only' },
  { slug: 'fairy_tail', title: 'Fairy Tail', reason: 'library has "Fairy Tail - 100 Years Quest"' },
  { slug: 'hajime_no_ippo_1', title: 'Hajime no Ippo', reason: 'library has "Hajime no Ippo - Fighting Spirit!"' },
  { slug: 'world_s_end_harem', title: "World's End Harem", reason: 'library has "World\'s End Harem - Fantasia Academy"' },
  { slug: 'monster_musume_no_iru_nichijou', title: 'Monster Musume no Iru Nichijou', reason: 'library has "Monster Musume - I Heart Monster Girls"' },
  { slug: 'goblin_slayer_side_story_year_one', title: 'Goblin Slayer: Side Story Year One', reason: 'side story of "Goblin Slayer" (already in library)' },
  { slug: 'sousou_no_frieren', title: 'Sousou no Frieren', reason: 'English title "Frieren - Beyond Journey\'s End" (already in library)' },
  { slug: 'ao_no_exorcist', title: 'Ao no Exorcist', reason: 'romaji of "Blue Exorcist" (already in library)' },
  { slug: 'kage_no_jitsuryokusha_ni_naritakute', title: 'Kage no Jitsuryokusha ni Naritakute', reason: 'romaji of "The Eminence in Shadow" (already in library)' },
  // own-spin-off-only cases (same rule as Kimetsu no Yaiba above)
  { slug: 'naruto_1', title: 'Naruto', reason: 'library has only Naruto spin-offs (Sasuke\'s Story etc.), not the main series' },
  { slug: 'yakusoku_no_neverland', title: 'Yakusoku no Neverland', reason: 'library has only the "Beyond The Promised Neverland" spin-off' },
  { slug: 'dungeon_ni_deai_o_motomeru_no_wa_machigatte_iru_darou_ka', title: 'Dungeon ni Deai o Motomeru no wa Machigatte Iru Darou ka', reason: 'library has only DanMachi spin-offs (Familia Chronicle, Memoria Freese), not the main series' },
  { slug: 'kumo_desu_ga_nani_ka', title: 'Kumo desu ga, nani ka?', reason: 'library has only the "So I\'m a Spider, So What - Kumoko Sisters" spin-off' },
  // same series under the English release title (verified 2026-12-23)
  { slug: 'mato_seihei_no_slave', title: 'Mato Seihei no Slave', reason: 'English title "Chained Soldier" (already in library)' },
  { slug: 'isekai_nonbiri_nouka', title: 'Isekai Nonbiri Nouka', reason: 'English title "Farming Life in Another World" (already in library)' },
  { slug: 'komi_san_wa_komyushou_desu_1', title: 'Komi-san wa Komyushou Desu.', reason: 'English title "Komi Can\'t Communicate" (already in library)' },
  { slug: 'akatsuki_no_yona', title: 'Akatsuki no Yona', reason: 'English title "Yona of the Dawn" (already in library)' },
];
const variantSkipFor = (series) =>
  VARIANT_SKIP.find((v) => v.slug === series.slug || squash(v.title) === squash(series.title)) || null;

// ---------- state ----------
function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { updated: 0, series: {} };
  }
}
function saveState(file, state) {
  state.updated = Date.now();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file); // atomic; own scratch file, overwrite is the point
}

/** Single-writer lock: overwrite with our pid, refuse if another live owner. */
function takeLock(stateFile) {
  const lock = `${stateFile}.lock`;
  try {
    const other = Number(fs.readFileSync(lock, 'utf8'));
    if (other && other !== process.pid) {
      try {
        process.kill(other, 0); // throws if gone
        console.error(`another fanfox-top instance is running (pid ${other}); refusing to start.`);
        process.exit(1);
      } catch {
        /* stale lock — take it over */
      }
    }
  } catch {
    /* no lock file yet */
  }
  fs.writeFileSync(lock, String(process.pid));
}

// ---------- library title set ----------
function libraryTitles({ db, libraryDir }) {
  const titles = new Map(); // squashed -> display title
  const add = (t) => {
    const k = squash(t);
    if (k && !titles.has(k)) titles.set(k, t);
  };
  if (db) {
    try {
      const d = new DatabaseSync(db, { readOnly: true });
      for (const r of d.prepare("SELECT title FROM titles WHERE category = 'Manga'").all()) add(r.title);
      d.close();
    } catch (err) {
      process.stderr.write(`(db read failed: ${err.message} — falling back to folder scan)\n`);
    }
  }
  // live folder scan is the freshest source: every directory under Manga
  const mangaRoot = libraryDir ? path.join(libraryDir, 'Manga') : null;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      // Fanfox/ is this pipeline's OWN output namespace — tracked by the state
      // file, not counted as "already in library" (otherwise an in-progress
      // series would match its own partial output and never resume)
      if (dir === mangaRoot && e.name === 'Fanfox') continue;
      add(e.name);
      if (depth > 0) walk(path.join(dir, e.name), depth - 1);
    }
  };
  if (libraryDir) walk(path.join(libraryDir, 'Manga'), 2);
  return titles;
}

/** Near-name candidates worth holding instead of downloading. */
function heldCandidate(title, libTitles) {
  const toks = tokens(title);
  if (toks.size < 2) return null;
  let best = null;
  let bestJ = 0;
  for (const [k, display] of libTitles) {
    if (k.length < 4) continue;
    const other = tokens(display);
    if (other.size < 2) continue;
    let shared = 0;
    for (const w of toks) if (other.has(w)) shared++;
    if (shared < 2) continue;
    const j = shared / (toks.size + other.size - shared);
    if (j > bestJ) {
      bestJ = j;
      best = display;
    }
  }
  return bestJ >= 0.4 ? { title: best, jaccard: Number(bestJ.toFixed(2)) } : null;
}

// ---------- leaderboard ----------
async function fetchLeaderboard() {
  const html = await getText(`${BASE}/totalranking/`, { referer: `${BASE}/ranking/` });
  const seen = new Map();
  let rank = 0;
  // each series appears twice (cover link + title link); first sighting = rank
  for (const m of html.matchAll(/<a[^>]*href="(\/manga\/([^"/]+)\/)"\s+title="([^"]+)"/g)) {
    if (!seen.has(m[2])) seen.set(m[2], { rank: ++rank, slug: m[2], title: m[3].replace(/&amp;/g, '&') });
  }
  if (!seen.size) throw new Error('leaderboard parsed to 0 series — markup changed?');
  return [...seen.values()];
}

// ---------- chapter list ----------
async function fetchChapterList(slug) {
  const html = await getText(`${BASE}/manga/${slug}/`);
  // Collect this series' chapter links wherever they appear: the CHAPTER view
  // (#list-1), the VOL view (#list-2, which long series split overflow into,
  // and which volume-grouped series use exclusively with /vNN/ URL segments).
  // The slug filter excludes "Similar Manga" recommendation links.
  const re = new RegExp(`href="(/manga/${slug}/(?:v\\d+/)?c([0-9.]+)/1\\.html)"`, 'g');
  const byHref = new Map();
  for (const m of html.matchAll(re)) {
    const chText = m[2];
    const ch = parseFloat(chText);
    if (!Number.isFinite(ch)) continue;
    if (!byHref.has(m[1])) byHref.set(m[1], { href: m[1], ch, chText });
  }
  const tabs = [...html.matchAll(/id="tab-[12]"[^>]*>(?:CHAPTER|VOL)<span>（(\d+)）/g)].map((m) => Number(m[1]));
  const expected = Math.max(0, ...tabs);
  const chapters = [...byHref.values()].sort((a, b) => a.ch - b.ch || (a.href < b.href ? -1 : 1));
  if (expected && chapters.length < expected) {
    process.stderr.write(`  (warning: ${chapters.length} chapter links vs tab count ${expected})\n`);
  }
  return chapters;
}

// ---------- one chapter ----------
function unpackImages(msg) {
  // chapterfun.ashx answers with packed JS that assigns the URL array to `d`
  const ctx = vm.createContext({});
  vm.runInContext(msg, ctx);
  const arr = ctx.d;
  if (!Array.isArray(arr)) return null;
  return arr.filter((u) => typeof u === 'string' && /^(\/\/|https?:)/.test(u));
}

// chapterfun.ashx?cid=&page=N serves a SLIDING WINDOW of the chapter's
// images: on most series page N returns [imgN, imgN+1] (each page adds
// exactly one new URL after the first), some series batch ~10/page. So walk
// pages until the chapter's own declared imagecount is collected, or two
// consecutive pages add nothing new, or the payload goes empty. (The first
// version of this script stopped at the first "short" page and silently
// grabbed only the first 2 images of every chapter — found via imagecount
// mismatch on 2026-12-23.)
async function fetchChapterImages(chapterUrl, chapterid, mkey, imagecount) {
  const dir = chapterUrl.replace(/\/1\.html$/, '/');
  const slug = chapterUrl.split('/')[4];
  const urls = [];
  const maxPages = Math.min(500, Math.max(30, (imagecount || 0) + 6));
  let stale = 0;
  for (let page = 1; page <= maxPages; page++) {
    const api = `${dir}chapterfun.ashx?cid=${chapterid}&page=${page}&key=${encodeURIComponent(mkey || '')}`;
    let msg;
    try {
      msg = await getText(api, { referer: chapterUrl, headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    } catch (err) {
      if (page === 1) throw err;
      // series-level fallback (the handler also answers from /manga/<slug>/)
      const alt = `${BASE}/manga/${slug}/chapterfun.ashx?cid=${chapterid}&page=${page}&key=${encodeURIComponent(mkey || '')}`;
      msg = await getText(alt, { referer: chapterUrl });
    }
    if (!msg.trim()) break; // end of chapter
    const arr = unpackImages(msg);
    if (!arr) {
      if (page === 1) throw new Error(`chapterfun.ashx returned unpackable payload for ${chapterUrl}`);
      break; // challenge page mid-walk: keep what we have; mismatch noted below
    }
    const before = urls.length;
    for (const u of arr) if (!urls.includes(u)) urls.push(u);
    stale = urls.length === before ? stale + 1 : 0;
    if (imagecount && urls.length >= imagecount) break;
    if (stale >= 2) break; // two pages in a row added nothing new
    await sleepJ(PAGE_GAP);
  }
  if (imagecount && urls.length !== imagecount) {
    process.stderr.write(`  (note: ${chapterUrl} declares ${imagecount} image(s), chapterfun exposed ${urls.length})\n`);
  }
  return urls;
}

/** Chapter page + full chapterfun walk: the image URLs the site exposes for
 *  this chapter, plus the imagecount the chapter page declares. */
async function loadChapterImages(chapterUrl) {
  const page = await getText(chapterUrl);
  const chapterid = /var\s+chapterid\s*=\s*(\d+)/.exec(page)?.[1];
  const imagecount = Number(/var\s+imagecount\s*=\s*(\d+)/.exec(page)?.[1] || 0);
  const mkey = /id="dm5_key"\s+value="([^"]*)"/.exec(page)?.[1] || '';
  if (!chapterid) throw new Error(`no chapterid on ${chapterUrl}`);
  await sleepJ(PAGE_GAP);
  const urls = await fetchChapterImages(chapterUrl, chapterid, mkey, imagecount);
  return { urls, imagecount };
}

async function downloadChapter(series, ch, libraryDir, stateFile, state, opts) {
  const folder = path.join(libraryDir, 'Manga', 'Fanfox', series.folder);
  const dest = path.join(folder, `${series.folder} ${fmtCh(ch.chText)}.cbz`);
  // default (no-delete rule): an existing file is never touched
  if (fs.existsSync(dest) && !opts.redoIncomplete) return { skipped: true, dest };

  const chapterUrl = BASE + ch.href;
  const { urls, imagecount } = await loadChapterImages(chapterUrl);
  if (!urls.length) throw new Error(`chapter ${ch.chText} exposed no images`);

  if (fs.existsSync(dest)) {
    // --redo-incomplete: overwrite an existing file ONLY when it holds fewer
    // images than the site currently exposes (repair for our own incomplete
    // output from the 2-images-per-chapter bug era; user-sanctioned).
    const expect = series.pages?.[fmtCh(ch.chText)] ?? urls.length;
    let have = 0;
    try {
      have = new AdmZip(dest).getEntries().filter((e) => !e.isDirectory).length;
    } catch {
      /* unreadable — treat as incomplete */
    }
    if (have >= expect) return { skipped: true, dest };
    console.log(`  ↻ ${fmtCh(ch.chText)}: existing file holds ${have}/${expect} images — re-downloading`);
  }
  fs.mkdirSync(folder, { recursive: true });

  // stage images one at a time (never a burst), then zip
  const staging = path.join('/tmp/opencode/ff-staging', series.slug, `${fmtCh(ch.chText)}-${Date.now()}`);
  fs.mkdirSync(staging, { recursive: true });
  const files = [];
  const missing = [];
  for (let i = 0; i < urls.length; i++) {
    let u = urls[i];
    if (u.startsWith('//')) u = 'http:' + u;
    const res = await get(u, { referer: chapterUrl, retries: 5 });
    if (!res.ok) {
      // site data inconsistency (a declared image 403/404s): skip it visibly
      // instead of losing the whole chapter — counted and reported below
      if (res.status === 403 || res.status === 404) {
        missing.push(`${path.basename(u.split('?')[0])} (HTTP ${res.status})`);
        await sleepJ(IMG_GAP);
        continue;
      }
      throw new Error(`image ${i + 1}/${urls.length} HTTP ${res.status}`);
    }
    const ct = res.headers.get('content-type') || '';
    if (!/image\//.test(ct)) throw new Error(`image ${i + 1} not an image (${ct})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100) throw new Error(`image ${i + 1} suspiciously small (${buf.length}b)`);
    const ext = /png/.test(ct) ? '.png' : /webp/.test(ct) ? '.webp' : '.jpg';
    const f = path.join(staging, `img_${String(i + 1).padStart(4, '0')}${ext}`);
    fs.writeFileSync(f, buf);
    files.push(f);
    if (i < urls.length - 1) await sleepJ(IMG_GAP);
  }
  if (!files.length) throw new Error(`chapter ${ch.chText}: no image could be fetched (${missing.join(', ')})`);

  const zip = new AdmZip();
  for (const f of files) zip.addLocalFile(f, '', path.basename(f));
  // write via a unique temp name then rename: atomic even on the CIFS mount,
  // never a half-written .cbz. (Rename-over only happens under
  // --redo-incomplete; by default dest did not exist.)
  const tmpDest = `${dest}.${process.pid}.tmp`;
  zip.writeZip(tmpDest);
  fs.renameSync(tmpDest, dest);

  // the only deletion in the pipeline: our own staging dir, post-zip
  fs.rmSync(staging, { recursive: true, force: true });

  const mb = (fs.statSync(dest).size / 1048576).toFixed(1);
  console.log(
    `  ✓ ${path.basename(dest)} (${files.length} pages, ${mb} MB)` +
      (missing.length ? ` — ${missing.length} image(s) unavailable: ${missing.join(', ')}` : '')
  );
  return { dest, pages: files.length, missing, shortOfCount: imagecount > 0 && urls.length < imagecount };
}

// ---------- series ----------
async function downloadSeries(series, libraryDir, stateFile, state, opts) {
  const s = (state.series[series.slug] ||= {
    slug: series.slug,
    rank: series.rank,
    title: series.title,
    folder: folderName(series.title),
    status: 'new',
  });
  s.slug = series.slug;
  s.status = 'downloading';
  saveState(stateFile, state);

  // cover first (scanner picks cover.* up as the title cover)
  try {
    const html = await getText(`${BASE}/manga/${series.slug}/`);
    const cover = /<meta\s+name="og:image"\s+content="([^"]+)"/.exec(html)?.[1];
    const coverPath = path.join(libraryDir, 'Manga', 'Fanfox', s.folder, 'cover.jpg');
    if (cover && !fs.existsSync(coverPath)) {
      fs.mkdirSync(path.dirname(coverPath), { recursive: true });
      let cu = cover;
      if (cu.startsWith('//')) cu = 'http:' + cu;
      const res = await get(cu, { referer: `${BASE}/manga/${series.slug}/` });
      if (res.ok && /image\//.test(res.headers.get('content-type') || '')) {
        fs.writeFileSync(coverPath, Buffer.from(await res.arrayBuffer()));
        console.log(`  cover.jpg saved`);
      } else {
        console.log(`  (cover fetch HTTP ${res.status} — skipped)`);
      }
    }
  } catch (err) {
    console.log(`  (cover failed: ${err.message} — continuing)`);
  }

  const chapters = await fetchChapterList(series.slug);
  s.chaptersTotal = chapters.length;
  s.failed ||= [];
  console.log(`↓ [rank ${series.rank}] ${series.title} — ${chapters.length} chapter(s) → Manga/Fanfox/${s.folder}/`);

  let done = 0;
  let sinceRest = 0;
  for (const ch of chapters) {
    if (opts.chapters && done >= opts.chapters) {
      s.status = 'partial';
      saveState(stateFile, state);
      return s;
    }
    if (s.failed.includes(ch.chText)) continue; // failed before; reported at end
    try {
      const r = await downloadChapter(s, ch, libraryDir, stateFile, state, opts);
      if (!r.skipped) {
        done++;
        sinceRest++;
        s.chaptersDone = (s.chaptersDone || 0) + 1;
        s.pages ||= {};
        s.pages[fmtCh(ch.chText)] = r.pages; // remember what a complete chapter looks like
        if (r.missing?.length) s.imageMissing = (s.imageMissing || 0) + r.missing.length;
        if (r.shortOfCount) s.countMismatch = (s.countMismatch || 0) + 1;
        saveState(stateFile, state);
        if (sinceRest >= REST_EVERY) {
          const rest = Math.round(jitter(REST_LONG) / 1000);
          console.log(`  (resting ${rest}s …)`);
          await pause(jitter(REST_LONG));
          sinceRest = 0;
        }
      } else {
        continue; // exists on disk — nothing fetched, no pacing needed
      }
    } catch (err) {
      console.log(`  ✗ ${series.folder} ${fmtCh(ch.chText)}: ${err.message} — skipping chapter`);
      if (!s.failed.includes(ch.chText)) s.failed.push(ch.chText);
      saveState(stateFile, state);
    }
    await sleepJ(CHAPTER_GAP);
  }

  s.chaptersDone = s.chaptersDone || 0;
  s.status = s.failed.length ? 'partial' : 'done';
  s.finishedAt = Date.now();
  saveState(stateFile, state);
  console.log(
    `  — ${series.title}: ${s.chaptersDone}/${chapters.length} done` +
      (s.failed.length ? `, ${s.failed.length} failed (${s.failed.slice(0, 5).join(', ')}${s.failed.length > 5 ? '…' : ''})` : '') +
      (s.imageMissing ? `, ${s.imageMissing} image(s) unavailable site-side` : '') +
      (s.countMismatch ? `, ${s.countMismatch} chapter(s) exposed fewer images than declared` : '')
  );
  return s;
}

// ---------- classification ----------
function classify(series, libTitles) {
  const vs = variantSkipFor(series);
  if (vs) return { kind: 'skip', reason: vs.reason };
  const k = squash(series.title);
  if (libTitles.has(k)) return { kind: 'in-library', reason: `matches "${libTitles.get(k)}"` };
  const held = heldCandidate(series.title, libTitles);
  if (held) return { kind: 'held', reason: `near "${held.title}" (j=${held.jaccard})` };
  return { kind: 'new' };
}

// ---------- CLI ----------
function parseArgs(argv) {
  const args = { _: [] };
  const bools = new Set(['all-new', 'force', 'redo-incomplete']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (bools.has(key)) {
        // kebab-case -> camelCase: all-new -> allNew, redo-incomplete -> redoIncomplete
        args[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
      } else args[key] = argv[++i];
    } else args._.push(a);
  }
  return args;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  const stateFile = args.state || '/tmp/opencode/ff-state.json';
  const libraryDir = args.library || '/home/cyklon/Work/Books';
  const db = args.db || null;

  if (cmd === 'status') {
    const state = loadState(stateFile);
    const by = {};
    for (const s of Object.values(state.series)) by[s.status] = (by[s.status] || 0) + 1;
    console.log(JSON.stringify({ updated: new Date(state.updated).toISOString(), by, series: state.series }, null, 2));
    return;
  }

  if (cmd !== 'rank' && cmd !== 'download') {
    console.error('usage: fanfox-top.js <rank|status|download> [options]');
    process.exit(2);
  }

  takeLock(stateFile);
  const state = loadState(stateFile);
  const libTitles = libraryTitles({ db, libraryDir });
  console.log(`fanfox-top: library has ${libTitles.size} manga titles (db${db ? '+folders' : ' scan only'})`);

  const board = await fetchLeaderboard();
  console.log(`fanfox-top: TOTAL leaderboard has ${board.length} series`);

  const plan = [];
  for (const series of board) {
    const prev = state.series[series.slug];
    const cls = classify(series, libTitles);
    const entry = { series, cls, prevStatus: prev?.status };
    plan.push(entry);
    if (cmd === 'rank') {
      const mark = { new: 'NEW ', held: 'HELD', skip: 'SKIP', 'in-library': 'HAVE' }[cls.kind];
      console.log(`  ${String(series.rank).padStart(3)}. [${mark}] ${series.title}${cls.reason ? ` — ${cls.reason}` : ''}`);
    }
  }
  if (cmd === 'rank') {
    const counts = plan.reduce((m, p) => ((m[p.cls.kind] = (m[p.cls.kind] || 0) + 1), m), {});
    console.log(`\nsummary: ${JSON.stringify(counts)}`);
    return;
  }

  // download
  let targets;
  if (args.allNew) {
    // 'new' = not in library yet; PLUS resume anything the state file has an
    // unfinished entry for (even if classification now says in-library/held —
    // e.g. our own partial output leaked into a newer DB snapshot). Never
    // re-touch a series the state file says is done, or a curated skip.
    targets = plan.filter((p) => {
      if (p.prevStatus === 'done') return false;
      if (p.cls.kind === 'skip') return false;
      if (p.cls.kind === 'new') return true;
      return Boolean(p.prevStatus);
    });
    const held = plan.filter((p) => p.cls.kind === 'held' && !p.prevStatus);
    if (held.length) {
      console.log(`held for review (not downloading): ${held.map((p) => `${p.series.title} [${p.cls.reason}]`).join('; ') || 'none'}`);
    }
  } else {
    const names = args._;
    if (!names.length) {
      console.error('download needs --all-new or explicit slug(s)');
      process.exit(2);
    }
    targets = plan.filter((p) => names.includes(p.series.slug) || p.series.title.toLowerCase() === names.join(' ').toLowerCase());
    for (const p of targets) {
      if (p.cls.kind === 'skip' || p.cls.kind === 'in-library') {
        if (!args.force) {
          console.log(`refusing "${p.series.title}": ${p.cls.kind} (${p.cls.reason}) — use --force to download anyway`);
          targets = targets.filter((t) => t !== p);
        } else {
          console.log(`NOTE: forcing "${p.series.title}" despite ${p.cls.kind} (${p.cls.reason})`);
        }
      } else if (p.cls.kind === 'held') {
        console.log(`NOTE: "${p.series.title}" is held (${p.cls.reason}) — downloading anyway because you asked.`);
      }
    }
  }

  const limit = args.limit ? Number(args.limit) : Infinity;
  targets = targets.slice(0, limit);
  console.log(`fanfox-top: downloading ${targets.length} series in rank order`);

  let i = 0;
  for (const p of targets) {
    i++;
    console.log(`\n=== series ${i}/${targets.length}: ${p.series.title} (rank ${p.series.rank})`);
    await sleepJ([5000, 15000]); // think before starting a series
    try {
      await downloadSeries(p.series, libraryDir, stateFile, state, args);
    } catch (err) {
      console.error(`  ✗ series failed: ${err.message}`);
      const s = (state.series[p.series.slug] ||= {});
      s.status = 'error';
      s.error = err.message;
      saveState(stateFile, state);
    }
    await sleepJ(SERIES_REST);
  }

  const done = targets.filter((p) => state.series[p.series.slug]?.status === 'done').length;
  const errs = targets.filter((p) => state.series[p.series.slug]?.status === 'error');
  console.log(`\nfanfox-top: run complete — ${done}/${targets.length} series fully done`);
  if (errs.length) {
    // exit 3 = "some series errored, retry may help" (driver backs off longer)
    console.log(`error series (will be retried): ${errs.map((p) => p.series.title).join('; ')}`);
    process.exitCode = 3;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});