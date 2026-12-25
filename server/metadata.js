import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { q } from './db.js';

/**
 * Metadata lookup for titles: description, cover, genres and — where the
 * source carries one — a rating, from free public APIs
 * (no keys needed, except optional ComicVine). Once fetched, everything is
 * stored in the SQLite DB and covers in DATA_DIR/covers/, so the shelf works
 * offline afterwards.
 *
 * Sources, in order (the category decides, not the file format — a manhwa
 * PDF in Manga still goes to the manga databases):
 *   books (Books category, or book formats elsewhere) -> Open Library -> Wikipedia
 *   comics (Comics category)         -> ComicVine (optional key) -> Wikipedia
 *                                       -> Open Library -> MangaDex -> AniList
 *   magazines (Mags category)        -> Wikipedia
 *   manga (Manga category)           -> AniList -> MangaDex -> MangaTown
 *                                       -> MyAnimeList -> Fanfox -> Wikipedia*
 *   unclassified folders             -> AniList -> MangaDex -> Wikipedia
 *                                       -> Open Library
 *
 * Wikipedia (search + REST summary) is the universal fallback for books,
 * comics and magazines. In the Manga chain it only counts when the article
 * really reads like the work (score >= 2 and the summary mentions manga /
 * manhwa / webtoon / anime / …): unrelated subjects whose titles collide with
 * manga ("Superior" the book, "Demon" the concept, cities, bands) are exactly
 * the wrong-metadata failure this prevents. Open Library is never in the
 * Manga chain at all — a wrong synopsis is worse than none, so a manga none
 * of those sources can vouch for stays without metadata. MangaTown (the site
 * the download driver reads from) joins after the databases under the same
 * exact/starts-with rule: it carries full synopses and covers under the
 * titles the shelf files actually use, for works the databases don't know.
 * MyAnimeList and Fanfox are later fallbacks with the same strict matching:
 * MAL accepts manga formats only and Fanfox verifies its series page. Neither
 * supplies a rating, so AniList remains the sole source of meta_score.
 */

const UA =
  'Shelfreader/1.1 (self-hosted book/comic/manga reader; https://github.com/Lyky35/shelfreader)';
// The website scrape sources are not APIs. A browser-like identity keeps
// their search/series pages from being treated as bot traffic;
// the JSON APIs below continue to identify Shelfreader itself.
const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TIMEOUT = 15000;
const BOOK_KINDS = new Set(['pdf', 'epub', 'txt']);

// ---------------------------------------------------------------- matching

/** Lowercase, punctuation-free form used for comparing titles. */
function normalizeTitle(s) {
  return String(s || '')
    .toLowerCase()
    // "&" reads as "and" in titles: "A Man & His Cat" is "A Man and His Cat"
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strip a leading "the " so "The Hobbit" matches "hobbit"-style queries. */
const stripThe = (s) => s.replace(/^the +/, '');

/** Stop words ignored when comparing a query's content words to a candidate's. */
const STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'and', 'for', 'with']);

/** 3 = exact, 2 = starts with, 1 = contains, 0 = unrelated. */
function matchScore(query, candidate) {
  const a = stripThe(normalizeTitle(query));
  const b = stripThe(normalizeTitle(candidate));
  if (!a || !b) return 0;
  if (a === b) return 3;
  if (b.startsWith(a)) return 2;
  if (b.includes(a)) return 1;
  // The query carries words the database drops — "Black and White — Tough Love
  // at the Office" is filed as just "Tough Love at the Office". A candidate that
  // is the core of the query is the same work, at the weakest tier. The core has
  // to be substantial: two words at least and a real chunk of the query. A lone
  // generic word ("Demon" inside "Tales of Demons and Gods") is a topic, not a
  // title, and must never match.
  if (a.includes(b) && b.split(' ').length >= 2 && b.length >= 10) return 1;
  // Content-word set equality, stop words and order aside: "Girl the Wild's"
  // against "Girl of the Wild's" is the same work filed slightly differently.
  // The search APIs already do the fuzzy part; this keeps our scorer from
  // throwing away their hits over a dropped or added stop word. Two different
  // works sharing every content word are rare, hence the weakest tier.
  const qa = a.split(' ').filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  const qb = b.split(' ').filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  if (qa.length && qa.every((w) => qb.includes(w)) && qb.every((w) => qa.includes(w))) return 1;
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

/**
 * Title with the noise a scanlation/dump leaves behind removed — parenthetical
 * tails, volume/chapter markers — which is what the databases actually index:
 * "Kaiju No. 8 - B-Side v01 (2025) (Digital) (1r0n)" -> "Kaiju No 8 B-Side".
 * Trailing repackaging descriptors ("Parasyte — Full Color Collection",
 * "Love Hina Omnibus") are dropped too, since the databases file those under
 * the base title. Content words like "Anthology" are left alone on purpose —
 * an anthology is a different work from the series it collects.
 */
function cleanTitle(t) {
  return String(t || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(?:v\d+|vol\.?\s*\d+|ch(?:apter)?\.?\s*\d+|ep\.?\s*\d+|#\d+)\b.*$/i, '')
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b(?:(?:the|a|an)\s+)?(?:(?:complete|deluxe|new|full[ -]?color|brilliant|collector(?:'s|s)?)\s+)+(?:edition|collection|version)\b.*$/i, '')
    .replace(/\bomnibus\b.*$/i, '')
    .replace(/\b(?:(?:official|anime)\s+)*fan[ -]?book\b.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The series name behind a dumped single issue. Digital comic dumps name files
 * by release code, issue number and cover count rather than by the series they
 * belong to — "200511 New Avengers 011", "199806 Deadpool v1 017", "200810
 * Wolverine 068 03 of 03 covers". Stripping that scaffolding leaves the series
 * ("New Avengers", "Deadpool", "Wolverine"), which is what the encyclopedias
 * actually have an article about. Subtitle-heavy or one-off titles survive as
 * long strings and simply fail to match, so they are left untouched.
 */
function parseSeries(t) {
  return String(t || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ') // (TPB), (Digital), [theCMC] …
    .replace(/^\s*\d{6}\b/, ' ') // leading six-digit release code
    .replace(/\bfc only\b/gi, ' ') // "front cover only" dumps
    .replace(/\b\d{1,2} of \d{1,2} covers?\b/gi, ' ') // "03 of 03 covers"
    .replace(/\b(?:v|vol\.?|volume)\s*\d+\b/gi, ' ') // v1, Vol. 2, Volume 19
    .replace(/(\s+\d{1,3})+\s*$/, '') // trailing issue numbers
    .replace(/[-_.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** AniList/MangaDex descriptions can carry HTML; keep the text only. */
function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    // Numeric character references first (MangaTown synopses carry &#39;,
    // &#8217; …); an invalid code point is dropped, never thrown.
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(Number(d));
      } catch {
        return '';
      }
    })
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

/** Read one double-quoted HTML attribute and decode its entities. */
function htmlAttr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`, 'i').exec(attrs);
  return m ? stripHtml(m[1]) : '';
}

/** Read a meta tag's content by either its name or property attribute. */
function metaContent(html, name) {
  for (const m of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = m[1];
    const key = htmlAttr(attrs, 'property') || htmlAttr(attrs, 'name');
    if (key.toLowerCase() === name.toLowerCase()) return htmlAttr(attrs, 'content');
  }
  return '';
}

/** Small anchor parser for the HTML search/series pages used below. */
function htmlAnchors(html) {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => ({
    attrs: m[1],
    text: stripHtml(m[2]),
    href: htmlAttr(m[1], 'href'),
    title: htmlAttr(m[1], 'title'),
    className: htmlAttr(m[1], 'class'),
  }));
}

function isBotChallenge(html) {
  // Fanfox/MAL pages can load Cloudflare's ordinary static scripts; only a
  // challenge page is a reason to stop, not the mere presence of “cloudflare”.
  return /just a moment|attention required|cf-challenge|cloudflare ray id|checking your browser/i.test(html);
}

function retryAfterMs(value) {
  if (value == null || value.trim() === '') return NaN;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.min(Math.max(0, date - Date.now()), 30000) : NaN;
}

async function fetchJson(url, opts = {}, attempt = 0) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  // A 429 means "slow down", not "give up": wait and try once more before
  // falling through to the next source — the Wikipedia fallback especially
  // should not be lost to a momentary burst.
  if (res.status === 429 && attempt < 1) {
    await new Promise((r) => setTimeout(r, 2500));
    return fetchJson(url, opts, attempt + 1);
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

/**
 * Plain-HTML fetch with bounded backoff for throttling, server errors and
 * transient network failures. `ua` lets the website scrapers use a browser
 * identity while the rest of the app keeps its own identity. `source` applies
 * the per-source gate to every attempt, including retries. Retry-After is
 * honored when present; otherwise a small jitter avoids synchronized retries.
 */
async function fetchHtml(url, opts = {}) {
  const { referer, ua = UA, retries = 1, source = null } = opts;
  for (let attempt = 0; ; attempt++) {
    if (source) await gate(source);
    let res;
    try {
      res = await fetch(url, {
        headers: {
          'User-Agent': ua,
          'Accept-Language': 'en-US,en;q=0.9',
          ...(referer ? { Referer: referer } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT),
      });
    } catch (err) {
      if (attempt >= retries) throw err;
      const wait = Math.min(2500 * 2 ** attempt, 30000) + Math.random() * 500;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const retryAfter = retryAfterMs(res.headers.get('retry-after'));
      const wait = Number.isFinite(retryAfter)
        ? retryAfter
        : Math.min(2500 * 2 ** attempt, 30000) + Math.random() * 500;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return res.text();
  }
}

// ---------------------------------------------------------------- rate limits

/**
 * Per-source token buckets: the minimum gap between two calls to one API,
 * shared across every concurrent lookup running in this worker. Politeness
 * no longer depends on one slow queue — several titles are fetched at once
 * (METADATA_CONCURRENCY), but each public service still sees its own calls
 * spaced out: AniList stays under its 90 req/min, MangaDex under 5 req/s.
 */
const SOURCE_MIN_GAP_MS = {
  anilist: 700,
  mangadex: 300,
  openlibrary: 200,
  mangatown: 2500, // a scrape site, not an API: mirror the download driver's pacing
  myanimelist: 2500, // HTML scraping: stay well below its anonymous rate limit
  fanfox: 2500,
  wikipedia: 1000, // their API throttles aggressive anonymous clients hard
  comicvine: 1100,
};

const buckets = new Map(); // source -> { last, tail }

/**
 * Space calls per source, including calls from concurrent worker lanes. The
 * promise tail serializes the wait/update section; a little jitter prevents
 * clients from retrying or starting in lockstep.
 */
async function gate(source) {
  const gap = SOURCE_MIN_GAP_MS[source] ?? 250;
  const b = buckets.get(source) || { last: 0, tail: Promise.resolve() };
  const run = b.tail.then(async () => {
    const jitter = Math.random() * Math.min(500, Math.max(100, gap * 0.2));
    const wait = b.last + gap + jitter - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    b.last = Date.now();
  });
  b.tail = run.catch(() => {});
  buckets.set(source, b);
  return run;
}

// ---------------------------------------------------------------- sources

/** AniList GraphQL (manga). Returns one scored result set. */
async function searchAnilist(query) {
  await gate('anilist');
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
            genres
            meanScore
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
    genres: Array.isArray(m.genres) ? m.genres : [],
    // `rating`, not `score` — `score` is the internal 0-3 title-match score
    // used for ranking below; this is AniList's mean user rating, 0-100.
    rating: Number.isFinite(m.meanScore) ? m.meanScore : null,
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
  await gate('mangadex');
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
      genres: (m.attributes?.tags || [])
        .filter((t) => t.type === 'genre')
        .map((t) => t.attributes?.name?.en)
        .filter(Boolean),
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

/**
 * MangaTown (manga) — the manga-native site the download driver reads from.
 * Two steps: keyword search, then the series page, which carries the full
 * synopsis (og:description), a tokenized cover (og:image) and a genre list.
 * Not an official database, so it is held to the Wikipedia-manga rule: only
 * exact/starts-with hits (score >= 2) count — a "contains" hit is a different
 * work more often than not. The cover URL is tokenized and expires, so it
 * must be downloaded at match time (downloadCover does exactly that).
 */
const MT_BASE = 'https://www.mangatown.com';

async function searchMangaTown(query) {
  const html = await fetchHtml(
    `${MT_BASE}/search?name=${encodeURIComponent(query)}&name_method=cw&advopts=1`,
    { ua: BROWSER_UA, source: 'mangatown' }
  );
  const hits = [];
  for (const m of html.matchAll(
    /<a[^>]*class="manga_cover"[^>]*href="\/manga\/([^"/]+)\/"[^>]*title="([^"]*)"/g
  )) {
    hits.push({ slug: m[1], matchTitle: stripHtml(m[2]) });
  }
  for (const h of hits) h.score = matchScore(query, h.matchTitle);
  hits.sort((a, b) => b.score - a.score);
  const best = hits[0];
  if (!best || best.score < 2) return null;

  const page = await fetchHtml(`${MT_BASE}/manga/${best.slug}/`, {
    ua: BROWSER_UA,
    referer: `${MT_BASE}/`,
    source: 'mangatown',
  });
  // An unknown slug redirects to /search; a real series page always carries
  // the chapter-list block (the download driver's isMangaPage signal).
  if (!page.includes('chapter_content')) return null;

  const descM = /<meta (?:name|property)="og:description" content="([^"]*)"/.exec(page);
  const imgM = /<meta (?:name|property)="og:image" content="([^"]*)"/.exec(page);
  const genreM = /<b>Genre\(s\):<\/b>([\s\S]*?)<\/li>/.exec(page);
  let coverUrl = imgM ? imgM[1] : null;
  if (coverUrl && coverUrl.startsWith('//')) coverUrl = 'https:' + coverUrl;
  return {
    matchTitle: best.matchTitle,
    otherTitles: [],
    description: stripHtml(descM ? descM[1] : '') || null,
    coverUrl,
    genres: genreM
      ? [...genreM[1].matchAll(/<a[^>]*>([^<]+)<\/a>/g)]
          .map((m) => m[1].trim())
          .filter(Boolean)
          .slice(0, 8)
      : [],
    source: 'mangatown',
    ref: best.slug,
    score: best.score,
    // fmcdn 403s cover requests without the site's Referer (verified: UA and
    // Accept are irrelevant, the Referer alone decides).
    coverReferer: `${MT_BASE}/`,
  };
}

/**
 * MyAnimeList (manga) — a fallback for works the other databases do not know.
 * MAL's search results show the romanized title, while the English title is
 * on the series page. Inspect the small result set and score every title
 * variant, but accept only exact/starts-with matches. If two different entries
 * tie at the best score, return no match rather than guessing between them.
 *
 * MAL also has a user score, but this project deliberately keeps meta_score
 * AniList-only; the score is parsed by neither this source nor the UI.
 */
const MAL_BASE = 'https://myanimelist.net';

function malAlternativeTitle(page, label) {
  const m = new RegExp(
    `<span\\b[^>]*class="[^"]*dark_text[^"]*"[^>]*>\\s*${label}:\\s*</span>([\\s\\S]*?)</div>`,
    'i'
  ).exec(page);
  return m ? stripHtml(m[1]).trim() : '';
}

function malSeriesCandidate(page, hit, query) {
  // A redirected/error page must not be mistaken for the requested series.
  // Check both the canonical host and the id, rather than trusting a substring
  // in an arbitrary URL. MAL may append the romanized slug after the id.
  let pageUrl;
  try {
    pageUrl = new URL(metaContent(page, 'og:url'));
  } catch {
    return null;
  }
  const expectedPath = `/manga/${hit.id}`;
  if (
    !['http:', 'https:'].includes(pageUrl.protocol) ||
    !['myanimelist.net', 'www.myanimelist.net'].includes(pageUrl.hostname) ||
    !(pageUrl.pathname === expectedPath || pageUrl.pathname.startsWith(`${expectedPath}/`))
  ) {
    return null;
  }

  const typeM = /<span\b[^>]*class="[^"]*dark_text[^"]*"[^>]*>\s*Type:\s*<\/span>([\s\S]*?)<\/div>/i.exec(
    page
  );
  const type = stripHtml(typeM ? typeM[1] : '').trim();
  // A same-named light novel is not a manga match. This also disambiguates
  // MAL's separate manga/novel entries instead of guessing between them.
  if (!/^(manga|manhwa|manhua|webtoon|web ?comic|doujinshi|one shot)$/i.test(type)) return null;

  const romanized = metaContent(page, 'og:title');
  const english = malAlternativeTitle(page, 'English');
  const japanese = malAlternativeTitle(page, 'Japanese');
  const titles = [...new Set([english, romanized, japanese, hit.matchTitle].filter(Boolean))];
  let matchTitle = '';
  let score = 0;
  for (const title of titles) {
    const s = matchScore(query, title);
    if (s > score) {
      matchTitle = title;
      score = s;
    }
  }

  const descM = /<span\b[^>]*itemprop="description"[^>]*>([\s\S]*?)<\/span>/i.exec(page);
  const description =
    stripHtml(descM ? descM[1] : '') || stripHtml(metaContent(page, 'og:description')) || null;

  // Restrict genre extraction to the Genres information block: MAL also has
  // a separate Theme block whose itemprop is the same.
  const genreBlock =
    /<span\b[^>]*class="[^"]*dark_text[^"]*"[^>]*>\s*Genres:\s*<\/span>([\s\S]*?)<\/div>/i.exec(
      page
    )?.[1] || '';
  const genreNames = [];
  for (const m of genreBlock.matchAll(/<span\b([^>]*)>([\s\S]*?)<\/span>/gi)) {
    if (htmlAttr(m[1], 'itemprop').toLowerCase() === 'genre') {
      const name = stripHtml(m[2]).trim();
      if (name) genreNames.push(name);
    }
  }
  if (!genreNames.length) {
    for (const a of htmlAnchors(genreBlock)) {
      if (!a.href.includes('/manga/genre/')) continue;
      const name = (a.title || a.text).trim();
      if (name) genreNames.push(name);
    }
  }

  let coverUrl = metaContent(page, 'og:image') || null;
  if (coverUrl?.startsWith('//')) coverUrl = 'https:' + coverUrl;
  return {
    matchTitle,
    otherTitles: titles.filter((t) => t !== matchTitle),
    description,
    coverUrl,
    genres: [...new Set(genreNames)].slice(0, 8),
    source: 'myanimelist',
    ref: hit.id,
    score,
  };
}

async function searchMyAnimeList(query) {
  const html = await fetchHtml(`${MAL_BASE}/manga.php?q=${encodeURIComponent(query)}`, {
    ua: BROWSER_UA,
    retries: 2,
    referer: `${MAL_BASE}/`,
    source: 'myanimelist',
  });
  const hits = [];
  const seen = new Set();
  for (const a of htmlAnchors(html)) {
    const classes = a.className.split(/\s+/);
    if (!classes.includes('hoverinfo_trigger') || !classes.includes('fw-b')) continue;
    const id = /\/manga\/(\d+)(?:\/|$)/.exec(a.href)?.[1];
    if (!id || seen.has(id) || !a.text.trim()) continue;
    seen.add(id);
    hits.push({ id, matchTitle: a.text.trim(), score: matchScore(query, a.text) });
  }
  if (isBotChallenge(html)) throw new Error('MyAnimeList returned a bot challenge');
  if (!hits.length) return null;
  hits.sort((a, b) => b.score - a.score);

  // Search results usually show only the romanized title, so an English-title
  // match can be hiding behind a lower-scoring hit. Check every hit when the
  // result set is small. For a large set, hold it rather than guessing while
  // leaving an uninspected entry that could tie the best match.
  const MAX_MAL_CHECKS = 8;
  if (hits.length > MAX_MAL_CHECKS) return null;
  const accepted = [];
  let lastError = null;
  for (const hit of hits) {
    let page;
    try {
      page = await fetchHtml(`${MAL_BASE}/manga/${hit.id}/`, {
        ua: BROWSER_UA,
        retries: 2,
        referer: `${MAL_BASE}/`,
        source: 'myanimelist',
      });
      if (isBotChallenge(page)) throw new Error('MyAnimeList returned a bot challenge');
    } catch (err) {
      lastError = err;
      continue;
    }
    const candidate = malSeriesCandidate(page, hit, query);
    if (candidate?.score >= 2) accepted.push(candidate);
  }
  // An uninspected/unreadable entry could be an equal-best match. Do not turn
  // a partial lookup into a confident no-match or choose between the hits we
  // happened to read successfully.
  if (lastError) throw lastError;
  if (!accepted.length) return null;
  accepted.sort((a, b) => b.score - a.score);
  const bestScore = accepted[0].score;
  // Equal best scores from different MAL entries are ambiguous, even if one
  // happens to be listed first. Leave the title for a human review.
  if (accepted.filter((c) => c.score === bestScore).length > 1) return null;
  return accepted[0];
}

/**
 * Fanfox (manga) — cover, genres and the full `.fullcontent` synopsis. Its
 * fast search is server-rendered through the `title` parameter (the `name`
 * parameter is the advanced form). Unknown slugs redirect to search, so the
 * series page is verified through og:url and its "… Manga" og:title.
 * Fanfox has no rating field used here; meta_score remains AniList-only.
 */
const FF_BASE = 'https://fanfox.net';

function fanfoxExcluded(slug, title) {
  return (
    /\b(?:delete|deleted|novel)\b/i.test(title) ||
    /(?:^|_)(?:delete|deleted|novel)(?:_|$)/i.test(slug)
  );
}

async function searchFanfox(query) {
  const html = await fetchHtml(
    `${FF_BASE}/search?title=${encodeURIComponent(query)}&name_method=cw&sort=views&order=za`,
    { ua: BROWSER_UA, retries: 2, referer: `${FF_BASE}/`, source: 'fanfox' }
  );
  const bySlug = new Map();
  for (const a of htmlAnchors(html)) {
    const slug = /^\/manga\/([^"/]+)\/$/.exec(a.href)?.[1];
    const title = a.title.trim();
    if (!slug || !title || fanfoxExcluded(slug, title)) continue;
    if (!bySlug.has(slug)) {
      bySlug.set(slug, { slug, matchTitle: title, score: matchScore(query, title) });
    }
  }
  if (isBotChallenge(html)) throw new Error('Fanfox returned a bot challenge');
  if (!bySlug.size) return null;
  const hits = [...bySlug.values()].sort((a, b) => b.score - a.score);
  if (hits[0].score < 2) return null;
  // Do not choose between two equally good, different series.
  if (hits.filter((h) => h.score === hits[0].score).length > 1) return null;
  const best = hits[0];

  const page = await fetchHtml(`${FF_BASE}/manga/${best.slug}/`, {
    ua: BROWSER_UA,
    retries: 2,
    referer: `${FF_BASE}/`,
    source: 'fanfox',
  });
  if (isBotChallenge(page)) throw new Error('Fanfox returned a bot challenge');
  let pageUrl;
  try {
    pageUrl = new URL(metaContent(page, 'og:url'));
  } catch {
    return null;
  }
  const pageTitle = metaContent(page, 'og:title');
  if (fanfoxExcluded(best.slug, pageTitle)) return null;
  // Fanfox's canonical og:url can still use the legacy mangafox.me host.
  // Accept either canonical host, but require the exact series path and a
  // matching “… Manga” title; a search-result slug alone is not enough.
  const expectedPath = `/manga/${best.slug}`;
  if (
    !['http:', 'https:'].includes(pageUrl.protocol) ||
    !['fanfox.net', 'www.fanfox.net', 'mangafox.me', 'www.mangafox.me'].includes(pageUrl.hostname) ||
    pageUrl.pathname.replace(/\/+$/, '') !== expectedPath ||
    !/\bManga$/i.test(pageTitle)
  ) {
    return null;
  }
  const title = pageTitle.replace(/\s+Manga$/i, '').trim();
  // The page title, not merely the search-result title, must vouch for the
  // match. Otherwise a redirect or a reused slug could import the wrong work.
  const score = matchScore(query, title);
  if (score < 2) return null;

  const fullM = /<p\b[^>]*class="[^"]*fullcontent[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(page);
  const detailM = /<p\b[^>]*class="[^"]*detail-info-right-content[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(page);
  const description =
    stripHtml(fullM ? fullM[1] : detailM ? detailM[1] : '')
      .replace(/\s*more$/i, '')
      .trim() || null;

  const genreBlock =
    /<p\b[^>]*class="[^"]*detail-info-right-tag-list[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(page)?.[1] ||
    '';
  const genres = [
    ...new Set(
      htmlAnchors(genreBlock)
        .map((a) => (a.title || a.text).trim())
        .filter(Boolean)
    ),
  ].slice(0, 8);

  let coverUrl = metaContent(page, 'og:image') || null;
  if (coverUrl?.startsWith('//')) coverUrl = 'https:' + coverUrl;
  return {
    matchTitle: title || best.matchTitle,
    otherTitles: best.matchTitle !== title ? [best.matchTitle] : [],
    description,
    coverUrl,
    genres,
    source: 'fanfox',
    ref: best.slug,
    score,
    coverReferer: `${FF_BASE}/`,
  };
}

/** Open Library subject tags that are library plumbing, not genres. */
const OL_SUBJECT_NOISE =
  /^(overdrive|protected day|large type books|in library|authors|first books|this is for|condition description|my reading|check marks|please send|accessible book|bookshare|no print|open library|staff picks|reading level|young adult|childrens|juvenile|science fiction and fantasy|fiction|general)/i;

/** Open Library search (books). Two steps: search, then the work's JSON. */
async function searchOpenLibrary(query) {
  await gate('openlibrary');
  const data = await fetchJson(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=20&fields=key,title,cover_i,subjects`
  );
  const docs = (data?.docs || []).map((d) => ({
    matchTitle: d.title || '',
    otherTitles: [],
    key: d.key,
    coverId: d.cover_i || null,
    // subjects are the book-world's genres — keep the readable ones
    genres: (Array.isArray(d.subjects) ? d.subjects : [])
      .map((s) => (typeof s === 'string' ? s : s?.name))
      .filter((s) => typeof s === 'string' && s.length <= 40 && !OL_SUBJECT_NOISE.test(s))
      .slice(0, 6),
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
    genres: withCover.genres?.length ? withCover.genres : best.genres || [],
    source: 'openlibrary',
    ref: best.key,
    score: best.score,
  };
}

/**
 * ComicVine (comics). Optional — only used when COMICVINE_API_KEY is set.
 * Searches volumes; the volume `deck` is a short description and its image
 * works as a cover.
 */
async function searchComicVine(query) {
  await gate('comicvine');
  const data = await fetchJson(
    `https://comicvine.gamespot.com/api/search/?api_key=${encodeURIComponent(config.comicvineApiKey)}` +
      `&format=json&resources=volume&query=${encodeURIComponent(query)}`
  );
  // status_code 1 = OK; errors ("Invalid API Key", rate limits, …) come with
  // a non-1 code AND HTTP 200, and `error` reads "OK" on success — hence the
  // status_code check instead of looking at `error`.
  if (data?.status_code !== 1) throw new Error(String(data?.error || `status ${data?.status_code}`));
  const results = (Array.isArray(data?.results) ? data.results : []).map((v) => ({
    matchTitle: v.name || '',
    otherTitles: [],
    description: v.deck || null,
    coverUrl: v.image?.medium_url || v.image?.small_url || v.image?.icon_url || null,
    source: 'comicvine',
    ref: `volume-${v.id}`,
    score: matchScore(query, v.name || ''),
  }));
  results.sort((a, b) => b.score - a.score);
  return results[0]?.score > 0 ? results[0] : null;
}

/**
 * Wikipedia — the universal fallback for anything the book/comic databases
 * don't know. Two steps: MediaWiki search (scored like every other source),
 * then the REST summary endpoint, whose `extract` is exactly a short
 * description of the subject. No key needed.
 */
async function searchWikipedia(query) {
  await gate('wikipedia');
  const search = await fetchJson(
    `https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2` +
      `&list=search&srsearch=${encodeURIComponent(query)}&srlimit=8`
  );
  // A disambiguation page ("Spider-Man (disambiguation)") is a list of
  // subjects, not one — its "summary" is useless, so skip those outright.
  const hits = (search?.query?.search || [])
    .filter((h) => !/\(disambiguation\)$/i.test(h.title))
    .map((h) => ({
      matchTitle: h.title,
      otherTitles: [],
      score: matchScore(query, h.title),
    }));
  hits.sort((a, b) => b.score - a.score);
  const best = hits[0];
  if (!best || best.score <= 0) return null;

  const sum = await fetchJson(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(best.matchTitle)}`
  );
  // Backstop for disambiguation pages whose title does not say so.
  if (sum?.type === 'disambiguation') return null;
  const canonical = sum?.titles?.canonical || best.matchTitle;
  return {
    matchTitle: canonical,
    otherTitles: [],
    description: stripHtml(sum?.extract) || null,
    coverUrl: sum?.originalimage?.source || sum?.thumbnail?.source || null,
    source: 'wikipedia',
    ref: canonical,
    score: best.score,
  };
}

/**
 * Wikipedia for Manga: the article must score >= 2 (exact or starts-with) and
 * its summary has to read like the work — mention manga, manhwa, manhua,
 * webtoon, comic, anime, graphic novel… A title-matching article about
 * something else (a city, a band, a concept) is exactly the wrong-metadata
 * failure this prevents.
 */
async function searchWikipediaManga(query) {
  const r = await searchWikipedia(query);
  if (!r || r.score < 2) return null;
  if (!/\b(manga|manhwa|manhua|webtoon|web ?comic|comic|anime|graphic novel|light novel)\b/i.test(r.description || '')) return null;
  return r;
}

// ---------------------------------------------------------------- covers

const COVER_EXTS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

/**
 * Download a cover into DATA_DIR/covers/ (the library mount is read-only).
 * Replaces any previous downloaded cover for the same title. The spec records
 * which match put the image there (src/ref), so a later match from a
 * different source replaces an outdated or wrong picture. `opts.referer` is
 * forwarded when the image host gates on it (MangaTown's tokenized fmcdn
 * 403s any request without the site's Referer). Returns the cover-spec JSON
 * string, or null on failure.
 */
async function downloadCover(titleId, coverUrl, src, ref, opts = {}) {
  let res;
  try {
    res = await fetch(coverUrl, {
      headers: {
        'User-Agent': UA,
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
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
  return JSON.stringify({ data: `covers/${file}`, src, ref });
}

// ---------------------------------------------------------------- public API

/**
 * Source order for one title. The category wins over the file format: a
 * manhwa PDF in the Manga folder is still manga, so it goes to the manga
 * databases, not to Open Library. Only the Books category and book-format
 * titles in an unclassified folder are treated as books. The Comics category
 * prefers comic-specific sources (manga-flavoured CBZs still fall through to
 * MangaDex / AniList at the end); magazines live on Wikipedia and Open
 * Library. Wikipedia is the universal fallback everywhere except Manga — see
 * the chain comment at the top of the file for why the manga chain stops at
 * the manga databases.
 */
function sourcesFor(t) {
  if (t.category === 'Mags') {
    // Magazines live on Wikipedia. Open Library is not in the chain: it has
    // plenty of books whose titles start with a magazine's name (or with a
    // pack folder's name), and a wrong synopsis is worse than none.
    return [searchWikipedia];
  }
  if (t.category === 'Manga') {
    // Any format — image folders, CBZ, or a PDF/EPUB manhwa dump. MangaTown,
    // MyAnimeList and Fanfox join after the databases: they carry synopses and
    // covers under the titles the shelf files actually use, for works the
    // databases don't know. All three require exact/starts-with matches (and
    // MAL additionally requires a manga format); ambiguous ties stay empty.
    // Wikipedia only joins when its article reads like the work (see
    // searchWikipedia-Manga); Open Library never joins: a book titled like a
    // manga is far more often an unrelated book than the print edition, and no
    // description beats a wrong one.
    return [
      searchAnilist,
      searchMangaDex,
      searchMangaTown,
      searchMyAnimeList,
      searchFanfox,
      searchWikipediaManga,
    ];
  }
  if (t.category === 'Comics') {
    const comicFirst = [];
    if (config.comicvineApiKey) comicFirst.push(searchComicVine);
    return [...comicFirst, searchWikipedia, searchOpenLibrary, searchMangaDex, searchAnilist];
  }
  if (t.category === 'Books' || BOOK_KINDS.has(t.kind)) {
    return [searchOpenLibrary, searchWikipedia];
  }
  return [searchAnilist, searchMangaDex, searchWikipedia, searchOpenLibrary];
}

/** The source ids the current chain queries for a category/kind — used to
 *  decide whether stored metadata is stale, i.e. its source is no longer
 *  asked for by that category's chain. */
const CHAIN_IDS = new Map([
  [searchAnilist, 'anilist'],
  [searchMangaDex, 'mangadex'],
  [searchMangaTown, 'mangatown'],
  [searchMyAnimeList, 'myanimelist'],
  [searchFanfox, 'fanfox'],
  [searchWikipedia, 'wikipedia'],
  [searchWikipediaManga, 'wikipedia'],
  [searchOpenLibrary, 'openlibrary'],
  [searchComicVine, 'comicvine'],
]);
export function chainSourcesFor(category, kind) {
  return sourcesFor({ category, kind }).map((f) => CHAIN_IDS.get(f));
}

/**
 * Candidate search for hand-fixing metadata (GET /api/metadata/search): runs
 * the category's chain and returns each source's best hit — the automatic
 * chain collapses to a single winner, but here one result per source lets a
 * human compare them side by side. `category` null uses the generic fallback
 * chain. A source that errors is reported in `errors`, never thrown: one dead
 * database must not hide the others. Results carry everything setManualMetadata
 * accepts (coverUrl + coverReferer included, so a hit can be applied as-is).
 */
export async function searchCandidates(query, category = null, kind = null) {
  const sources = category
    ? sourcesFor({ category, kind })
    : [searchAnilist, searchMangaDex, searchWikipedia, searchOpenLibrary];
  const results = [];
  const errors = [];
  for (const search of sources) {
    try {
      const hit = await search(query);
      if (hit) {
        results.push({
          source: hit.source,
          ref: hit.ref,
          title: hit.matchTitle,
          otherTitles: hit.otherTitles || [],
          score: Number.isFinite(hit.score) ? hit.score : null,
          description: hit.description || null,
          coverUrl: hit.coverUrl || null,
          coverReferer: hit.coverReferer || null,
          genres: hit.genres || [],
          rating: hit.rating ?? null,
        });
      }
    } catch (err) {
      errors.push({ source: search.name.replace(/^search/, '').toLowerCase(), error: err.message });
    }
  }
  results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return { results, errors };
}

/**
 * Manual metadata override (PUT /api/title/:id/metadata) — the repair path
 * when the automatic chain matched the wrong work or found nothing. Every
 * field is optional; only the ones present are written, and any edit locks
 * the title (`meta_manual_at`) so no automatic chain or fetch-all run can
 * overwrite it until it is unlocked with {"manual": false}. This endpoint is
 * the one place metadata is allowed to change by decree: the no-silent-loss
 * rule is about the pipeline guessing, not about a human correcting a record.
 * A coverUrl is downloaded through the same path as a fetch (DATA_DIR/covers,
 * old downloaded image replaced only after the new one is in hand); library
 * covers (file/zip) are left alone — point coverUrl at the right image.
 */
export async function setManualMetadata(titleId, body) {
  const t = q.get('SELECT * FROM titles WHERE id = ?', Number(titleId));
  if (!t) return { status: 404, error: 'Title not found.' };
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 400, error: 'Body must be a JSON object.' };
  }
  const allowed = ['description', 'genres', 'meta_source', 'meta_ref', 'meta_score', 'coverUrl', 'coverReferer', 'manual'];
  for (const k of Object.keys(body)) {
    if (!allowed.includes(k)) {
      return { status: 400, error: `Unknown field "${k}". Allowed: ${allowed.join(', ')}.` };
    }
  }

  let manualAt;
  if (body.manual !== undefined) {
    if (typeof body.manual !== 'boolean') return { status: 400, error: '"manual" must be a boolean.' };
    manualAt = body.manual ? Date.now() : null;
  } else {
    manualAt = Date.now(); // editing a field implies locking, unless unlocked explicitly
  }

  const sets = [];
  const params = [];
  const str = (v, max, field) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) {
      throw { status: 400, error: `"${field}" must be a non-empty string (≤${max} chars).` };
    }
    return v.trim();
  };
  try {
    if (body.description !== undefined) {
      sets.push('description=?');
      params.push(str(body.description, 20000, 'description'));
    }
    if (body.genres !== undefined) {
      if (
        !Array.isArray(body.genres) ||
        body.genres.length > 12 ||
        body.genres.some((g) => typeof g !== 'string' || !g.trim() || g.length > 60)
      ) {
        throw { status: 400, error: '"genres" must be 1-12 non-empty strings (≤60 chars each).' };
      }
      sets.push('genres=?');
      params.push(JSON.stringify(body.genres.map((g) => g.trim())));
    }
    if (body.meta_source !== undefined) {
      sets.push('meta_source=?');
      params.push(str(body.meta_source, 200, 'meta_source'));
    }
    if (body.meta_ref !== undefined) {
      sets.push('meta_ref=?');
      params.push(str(body.meta_ref, 500, 'meta_ref'));
    }
    if (body.meta_score !== undefined) {
      if (!Number.isInteger(body.meta_score) || body.meta_score < 0 || body.meta_score > 100) {
        throw { status: 400, error: '"meta_score" must be an integer 0-100.' };
      }
      sets.push('meta_score=?');
      params.push(body.meta_score);
    }
    if (body.coverReferer !== undefined && typeof body.coverReferer !== 'string') {
      throw { status: 400, error: '"coverReferer" must be a string.' };
    }
  } catch (e) {
    return { status: e.status || 400, error: e.error };
  }

  // Cover: downloaded first, DB written only once the image is in hand — a
  // failed download changes nothing. downloadCover replaces the previous
  // downloaded cover (title-<id>.* files) but never library covers.
  let coverSpec = t.cover;
  let coverUpdated = false;
  if (body.coverUrl !== undefined) {
    if (typeof body.coverUrl !== 'string' || !/^https?:\/\//.test(body.coverUrl) || body.coverUrl.length > 2000) {
      return { status: 400, error: '"coverUrl" must be an http(s) URL (≤2000 chars).' };
    }
    const ref = typeof body.meta_ref === 'string' && body.meta_ref.trim() ? body.meta_ref.trim() : body.coverUrl;
    const fresh = await downloadCover(t.id, body.coverUrl, 'manual', ref, {
      referer: typeof body.coverReferer === 'string' ? body.coverReferer : undefined,
    });
    if (!fresh) {
      return {
        status: 422,
        error: 'Cover download failed (unreachable host, non-image response, or expired URL). Nothing was changed — try a coverReferer if the host gates on it (e.g. MangaTown/Fanfox).',
      };
    }
    coverSpec = fresh;
    coverUpdated = true;
  }

  if (sets.length || coverUpdated) {
    if (coverUpdated) {
      sets.push('cover=?');
      params.push(coverSpec);
    }
    sets.push('meta_manual_at=?');
    params.push(manualAt);
    q.run(`UPDATE titles SET ${sets.join(', ')} WHERE id=?`, ...params, t.id);
  } else if (body.manual !== undefined) {
    // unlock-only request
    q.run('UPDATE titles SET meta_manual_at=? WHERE id=?', manualAt, t.id);
  } else {
    return { status: 400, error: 'Nothing to update — send at least one field.' };
  }

  const row = q.get(
    'SELECT id, title, description, meta_source, meta_ref, meta_fetched_at, genres, meta_score, cover, meta_manual_at FROM titles WHERE id=?',
    t.id
  );
  return { status: 200, title: { ...row, has_cover: !!row.cover, manual: !!row.meta_manual_at } };
}

/**
 * Fetch description, cover, genres and rating for one title. Updates the DB
 * and returns { description, has_cover, meta_source, genres, rating } — or
 * null when no source had a plausible match. Existing covers are never
 * overwritten; a fetched cover only fills in titles that have none.
 *
 * The first plausible match wins, but when it has no description the chain
 * continues looking for one: a short synopsis from a later source beats
 * nothing (it is only accepted when its title really matches — exact or
 * starts-with, never a fuzzy "contains" hit).
 */
export async function fetchMetadata(titleId) {
  const t = q.get('SELECT * FROM titles WHERE id = ?', Number(titleId));
  if (!t) throw new Error('Title not found.');

  // Manually edited metadata is law: a title locked through
  // PUT /api/title/:id/metadata keeps its hand-corrected record until the
  // lock is lifted there. No chain, no clear rule, no bulk run touches it.
  if (t.meta_manual_at) return null;

  // Try the title as stored first, then progressively cleaner forms — dump
  // filenames and scanlation tags defeat exact search otherwise. Comics dumps
  // are named by release code and issue number, so the series name behind them
  // is tried last; it is what the encyclopedias have an article about.
  const queries = [...new Set([t.title, spacedTitle(t.title), cleanTitle(t.title)])].filter(
    Boolean
  );
  if (t.category === 'Comics') {
    const series = parseSeries(t.title);
    if (series && !queries.includes(series)) queries.push(series);
  }

  const candidates = [];
  let sourceErr = false;
  for (const search of sourcesFor(t)) {
    let found = null;
    for (const query of queries) {
      try {
        found = await search(query);
      } catch (err) {
        // source unreachable or erroring — fall through to the next one
        sourceErr = true;
        console.warn(`metadata: ${search.name} failed for "${query}": ${err.message}`);
      }
      if (found) break;
    }
    if (found) candidates.push(found);
    if (candidates[0]?.description) break; // have a synopsis — stop here
  }
  if (!candidates.length) {
    // Nothing matched. If the stored metadata came from a source the title's
    // current chain no longer queries — a book-source synopsis on a manga or
    // magazine, left over from before those chains dropped Open Library — it
    // is stale by construction: clear it (and record the try) instead of
    // keeping a synopsis about something else on display. Metadata from a
    // source still in the chain is kept, including during an outage of that
    // source, so nothing is lost here.
    const chain = sourcesFor(t).map((f) => f.name.replace(/^search/, '').toLowerCase());
    const stored = String(t.meta_source || '');
    if (t.description && stored && !stored.split('+').some((s) => chain.includes(s))) {
      q.run(
        'UPDATE titles SET description=NULL, meta_source=NULL, meta_ref=NULL, meta_fetched_at=NULL, genres=NULL, meta_tried_at=? WHERE id=?',
        Date.now(),
        t.id
      );
      return null;
    }
    // Nothing matched. If the title still has no synopsis, record that we
    // looked, so a bulk re-fetch skips it until the retry window lapses
    // instead of re-querying the same dead ends on every click. A chain that
    // only ever errored (a source blocking us) has looked at nothing: the
    // title stays untried so the next run retries it.
    if (!t.description && !sourceErr) q.run('UPDATE titles SET meta_tried_at=? WHERE id=?', Date.now(), t.id);
    return null;
  }

  let { description, coverUrl, source } = candidates[0];
  let coverSrc = candidates[0].source;
  let coverRef = candidates[0].ref;
  let coverReferer = candidates[0].coverReferer || null;
  if (!description) {
    const filler = candidates.find((c) => c.description && c.score >= 2);
    if (filler) {
      description = filler.description;
      if (!coverUrl) {
        coverUrl = filler.coverUrl;
        coverSrc = filler.source;
        coverRef = filler.ref;
        coverReferer = filler.coverReferer || null;
      }
      source = `${candidates[0].source}+${filler.source}`;
    }
  }

  // Genres: the match's own tags win; keep whatever an earlier fetch stored
  // when this one found none, so a re-fetch never erases the shelf's genres.
  const foundGenres =
    candidates[0].genres?.length ? candidates[0].genres : candidates.find((c) => c.genres?.length)?.genres;
  let genresJson = t.genres || null;
  if (foundGenres?.length) genresJson = JSON.stringify(foundGenres.slice(0, 8));

  // Rating: same rule as genres — the match's own rating wins, and a fetch
  // that found none keeps what was stored before. AniList is the only source
  // with a user rating today, so non-manga titles usually just keep null.
  const foundRating = candidates.find((c) => c.rating != null)?.rating ?? null;
  let rating = Number.isFinite(t.meta_score) ? t.meta_score : null;
  if (foundRating != null) rating = foundRating;

  // Ending with no synopsis marks the title as tried (see above); ending with
  // one clears any earlier try, so it is never skipped while it has a synopsis.
  const triedAt = description ? null : Date.now();
  q.run(
    'UPDATE titles SET description=?, meta_source=?, meta_ref=?, meta_fetched_at=?, genres=?, meta_score=?, meta_tried_at=? WHERE id=?',
    description,
    source,
    candidates[0].ref,
    Date.now(),
    genresJson,
    rating,
    triedAt,
    t.id
  );

  // Covers: library-file covers (scanned images, or a cover inside a CBZ) are
  // the shelf's own and are never replaced. Downloaded covers record which
  // match put them there; a match from a different source/ref replaces the
  // image, and specs from before source tracking — exactly the wrong or
  // outdated pictures this refresh is for — are replaced too. A match from the
  // same source+ref keeps the existing file instead of re-downloading it.
  let coverSpec = t.cover;
  let cur = null;
  try {
    cur = coverSpec ? JSON.parse(coverSpec) : null;
  } catch {
    cur = null;
  }
  const libraryCover = !!(cur && (cur.file || cur.zip));
  if (coverUrl && !libraryCover && (!cur || cur.src !== coverSrc || cur.ref !== coverRef)) {
    const fresh = await downloadCover(t.id, coverUrl, coverSrc, coverRef, {
      referer: coverReferer,
    });
    if (fresh) {
      coverSpec = fresh;
      q.run('UPDATE titles SET cover=? WHERE id=?', fresh, t.id);
    }
  }

  return {
    description,
    has_cover: !!coverSpec,
    meta_source: source,
    matched: candidates[0].matchTitle,
    genres: genresJson ? JSON.parse(genresJson) : [],
    rating,
  };
}