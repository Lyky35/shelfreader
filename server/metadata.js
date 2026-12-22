import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { q } from './db.js';

/**
 * Metadata lookup for titles: description + cover, from free public APIs
 * (no keys needed). Once fetched, everything is stored in the SQLite DB and
 * covers in DATA_DIR/covers/, so the shelf works offline afterwards.
 *
 * Sources, in order:
 *   books (pdf/epub/txt)      -> Open Library
 *   comics/manga (cbz/folder) -> AniList -> MangaDex -> Open Library
 */

const UA = 'Shelfreader/1.0 (self-hosted; personal use)';
const TIMEOUT = 15000;
const BOOK_KINDS = new Set(['pdf', 'epub', 'txt']);

// ---------------------------------------------------------------- matching

/** Lowercase, punctuation-free form used for comparing titles. */
function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strip a leading "the " so "The Hobbit" matches "hobbit"-style queries. */
const stripThe = (s) => s.replace(/^the +/, '');

/** 3 = exact, 2 = starts with, 1 = contains, 0 = unrelated. */
function matchScore(query, candidate) {
  const a = stripThe(normalizeTitle(query));
  const b = stripThe(normalizeTitle(candidate));
  if (!a || !b) return 0;
  if (a === b) return 3;
  if (b.startsWith(a)) return 2;
  if (b.includes(a)) return 1;
  return 0;
}

/** Pick the best-scoring candidate from a list of { title, ... } results. */
function pickBest(query, results) {
  let best = null;
  let bestScore = 0;
  for (const r of results) {
    const s = matchScore(query, r.matchTitle);
    if (s > bestScore) {
      best = r;
      bestScore = s;
    }
  }
  return best; // null when nothing even contains the query
}

/** Title as stored, with separator runs turned into spaces, as a retry query. */
const spacedTitle = (t) => t.replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim();

/** AniList/MangaDex descriptions can carry HTML; keep the text only. */
function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// ---------------------------------------------------------------- sources

/** AniList GraphQL (manga). Returns one scored result set. */
async function searchAnilist(query) {
  const data = await fetchJson('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: `query ($search: String) {
        Page(perPage: 10) {
          media(search: $search, type: MANGA, sort: SEARCH_MATCH) {
            id
            title { romaji english native }
            description(asHtml: false)
            coverImage { extraLarge large }
          }
        }
      }`,
      variables: { search: query },
    }),
  });
  const media = data?.data?.Page?.media || [];
  const results = media.map((m) => ({
    matchTitle: m.title?.english || m.title?.romaji || m.title?.native || '',
    otherTitles: [m.title?.romaji, m.title?.native].filter(Boolean),
    description: stripHtml(m.description) || null,
    coverUrl: m.coverImage?.extraLarge || m.coverImage?.large || null,
    source: 'anilist',
    ref: String(m.id),
  }));
  // AniList searches against all title fields; matchScore only sees one, so
  // score against every title variant and keep the best per entry.
  for (const r of results) {
    r.score = Math.max(matchScore(query, r.matchTitle), ...r.otherTitles.map((t) => matchScore(query, t)));
  }
  results.sort((a, b) => b.score - a.score);
  return results[0]?.score > 0 ? results[0] : null;
}

/** MangaDex search (manga). Cover host is covers.mangadex.org. */
async function searchMangaDex(query) {
  const data = await fetchJson(
    `https://api.mangadex.org/manga?title=${encodeURIComponent(query)}&limit=25&includes[]=cover_art`
  );
  const results = (data?.data || []).map((m) => {
    const titles = m.attributes?.title || {};
    const descMap = m.attributes?.description || {};
    const coverRel = (m.relationships || []).find((r) => r.type === 'cover_art');
    return {
      matchTitle: titles.en || Object.values(titles)[0] || '',
      otherTitles: Object.values(titles).filter(Boolean),
      description: stripHtml(descMap.en || Object.values(descMap)[0]) || null,
      coverUrl:
        coverRel?.attributes?.fileName && coverRel.id
          ? `https://covers.mangadex.org/cover/${coverRel.id}/${coverRel.attributes.fileName}`
          : null,
      source: 'mangadex',
      ref: String(m.id),
    };
  });
  for (const r of results) {
    r.score = Math.max(matchScore(query, r.matchTitle), ...r.otherTitles.map((t) => matchScore(query, t)));
  }
  results.sort((a, b) => b.score - a.score);
  return results[0]?.score > 0 ? results[0] : null;
}

/** Open Library search (books). Two steps: search, then the work's JSON. */
async function searchOpenLibrary(query) {
  const data = await fetchJson(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=20&fields=key,title,cover_i`
  );
  const docs = (data?.docs || []).map((d) => ({
    matchTitle: d.title || '',
    otherTitles: [],
    key: d.key,
    coverId: d.cover_i || null,
    score: matchScore(query, d.title || ''),
  }));
  docs.sort((a, b) => b.score - a.score);
  const best = docs[0];
  if (!best || best.score <= 0) return null;

  // description lives on the work document
  let description = null;
  try {
    const work = await fetchJson(`https://openlibrary.org${best.key}.json`);
    description = stripHtml(
      typeof work.description === 'string' ? work.description : work.description?.value
    ) || null;
  } catch {
    // description is optional — cover alone is still useful
  }

  // prefer a result that actually has a cover
  const withCover = docs.find((d) => d.coverId) || best;
  return {
    matchTitle: best.matchTitle,
    otherTitles: [],
    description,
    coverUrl: withCover.coverId ? `https://covers.openlibrary.org/b/id/${withCover.coverId}-L.jpg` : null,
    source: 'openlibrary',
    ref: best.key,
  };
}

// ---------------------------------------------------------------- covers

const COVER_EXTS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

/**
 * Download a cover into DATA_DIR/covers/ (the library mount is read-only).
 * Replaces any previous downloaded cover for the same title. Returns the
 * cover-spec JSON string, or null on failure.
 */
async function downloadCover(titleId, coverUrl) {
  let res;
  try {
    res = await fetch(coverUrl, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim();
  const ext = COVER_EXTS[ct];
  if (!ext) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) return null;

  const dir = path.join(config.dataDir, 'covers');
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir)) {
    if (old.startsWith(`title-${titleId}.`)) {
      try {
        fs.unlinkSync(path.join(dir, old));
      } catch {
        // ignore
      }
    }
  }
  const file = `title-${titleId}${ext}`;
  fs.writeFileSync(path.join(dir, file), buf);
  return JSON.stringify({ data: `covers/${file}` });
}

// ---------------------------------------------------------------- public API

/**
 * Fetch description + cover for one title. Updates the DB and returns
 * { description, has_cover, meta_source } — or null when no source had a
 * plausible match. Existing covers are never overwritten; a fetched cover
 * only fills in titles that have none.
 */
export async function fetchMetadata(titleId) {
  const t = q.get('SELECT * FROM titles WHERE id = ?', Number(titleId));
  if (!t) throw new Error('Title not found.');

  const queries = [t.title, spacedTitle(t.title)].filter(Boolean);
  const sources = BOOK_KINDS.has(t.kind)
    ? [searchOpenLibrary]
    : [searchAnilist, searchMangaDex, searchOpenLibrary];

  let found = null;
  for (const search of sources) {
    for (const query of queries) {
      try {
        found = await search(query);
      } catch (err) {
        // source unreachable or erroring — fall through to the next one
        console.warn(`metadata: ${search.name} failed for "${query}": ${err.message}`);
      }
      if (found) break;
    }
    if (found) break;
  }
  if (!found) return null;

  q.run(
    'UPDATE titles SET description=?, meta_source=?, meta_ref=?, meta_fetched_at=? WHERE id=?',
    found.description,
    found.source,
    found.ref,
    Date.now(),
    t.id
  );

  let coverSpec = t.cover;
  if (!coverSpec && found.coverUrl) {
    coverSpec = await downloadCover(t.id, found.coverUrl);
    if (coverSpec) q.run('UPDATE titles SET cover=? WHERE id=?', coverSpec, t.id);
  }

  return {
    description: found.description,
    has_cover: !!coverSpec,
    meta_source: found.source,
    matched: found.matchTitle,
  };
}