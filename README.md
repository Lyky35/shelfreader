# Shelfreader

A plain, self-hosted reader for **books, comics and manga** that remembers
exactly where you left off — per user, per chapter, per page.

Think of a minimalist fanfox.net for your own library: you point it at folders
of files, create an account, and it tracks what you've read and what's left.
No tracking, no telemetry, no DRM dance — your files, your server.

![Library](screenshots/library.png)
![Comic reader](screenshots/comic-reader.png)
![EPUB reader](screenshots/epub-reader.png)
![Dashboard](screenshots/dashboard.png)

## Features

- **User accounts** — register/log in; every account has its own reading
  progress, stored server-side in SQLite.
- **Remembers everything** — which book, which chapter, which page (or which
  EPUB location / text scroll position). Open a title and you land exactly
  where you stopped.
- **What's left to read** — dashboard with continue-reading, in-progress and
  unread counts; library filters for unread / in progress / finished.
- **Four readers**
  - **Comics & manga** — page-by-page viewer for image folders and `.cbz`
    archives (click zones, keyboard arrows, touch swipe, chapter selector,
    next-page preloading).
  - **PDF** — pdf.js rendering with fit-width / fit-height / 100% modes, a
    page jump box, and **zoom in/out** — the zoom level and the fit mode are
    remembered per user, per title, across chapters. **Up/down keys scroll**
    the page with the browser's own native scrolling; **left/right (and
    Space) turn it**.
  - **EPUB** — epub.js with percentage progress and resume-from-location.
  - **TXT** — plain text with scroll-position memory.
  - In every reader, **Next on the last page carries on into the next
    chapter** (and Prev on the first page falls back into the previous one) —
    and the chapter you just finished is **marked read automatically**.
- **Metadata** — one click fills a title's description, cover, genres and —
  for manga — its AniList rating from public APIs (Open Library & Wikipedia
  for books, Wikipedia / optional ComicVine for comics, AniList / MangaDex /
  MangaTown / MyAnimeList / Fanfox for manga); stored locally, so the shelf
  works offline afterwards.
- **Title pages** — every card opens a detail page with cover, synopsis,
  chapter list and your progress; reading starts from there. **Click any
  chapter in the list to open the reader right at it.**
- **Mark finished / reset** per title, one click from the reader bar.
- **Library scanner** — any top-level folder inside the library directory
  becomes a category (`Books`, `Comics`, `Manga`, `Mags`, …); below it, folders are
  scanned **recursively at any depth**, so grouping folders like `letters/`
  or `numbers/` are descended into. Loose files that share a name
  (`One-Punch Man 161.cbz`, `…162.cbz`, …) merge into a single series.
  Rescan on demand with the ↻ button.
- **Background pipeline** — the site comes up first and is instantly usable;
  the scan then runs on its own worker thread (one title at a time, 1 s
  pause between them) and metadata lookups on a second one. The shelf
  updates **live** while it runs, and every step and error is logged.
- **Covers** — `cover.jpg`/`folder.jpg` in a series folder, or the first
  image inside a CBZ; nice placeholders otherwise.
- Plain by design: one Express server, no build step, no frontend framework.

## Quick start

### Docker (recommended)

```bash
docker compose up -d --build
# open http://localhost:3000
```

Your library folder is mounted read-only at `/library` (default: `./library`,
override with `SR_LIBRARY=/path/to/books` in a `.env`); the SQLite DB with all
accounts and reading positions lives in `./data`. See [DEPLOY.md](DEPLOY.md)
for running it on another machine, pulling the prebuilt
`ghcr.io/lyky35/shelfreader` image, or day-2 operations.

### From source

Requires **Node.js ≥ 22.5** (uses the built-in `node:sqlite`).

```bash
npm install
npm start
# open http://localhost:3000
```

First run creates `library/Books`, `library/Comics`, `library/Manga` and
`library/Mags`.
Drop your files in, hit ↻ (or restart), and register an account.

Want to poke around immediately? Generate a demo library:

```bash
npm run samples        # needs ImageMagick + zip for the generated art
npm start
```

## Library layout

Everything lives under `library/` (configurable). Each top-level directory is
a category; below it, folders are **recursed into at any depth**: a folder
that holds content (image chapters, CBZ files, a book file) is a series, a
folder that holds other folders is a grouping (`letters`, `numbers`, alphabet
or decade folders) and is descended into. Grouping folders are shown on each
title's card.

| What you drop in                     | How it's understood                          |
| ------------------------------------ | -------------------------------------------- |
| `Manga/Series/Chapter-001/*.png`     | series **Kitsune-Tales** with image chapters |
| `Manga/letters/Series/…`             | series, filed under the `letters` group      |
| `Manga/numbers/2000s/Series/…`       | series, nested groupings are fine            |
| `Comics/Starfall/Issue-01.cbz`       | series with CBZ chapters                     |
| `Comics/Dawnbreaker-Vol1.cbz`        | single-title comic                          |
| `Manga/letters/One-Shot.cbz`         | standalone title (in a grouping folder)      |
| `Books/Novel.epub`, `Books/Guide.pdf`, `Books/story.txt` | single-file books |
| `Books/Boxed-Set/book.epub` + `cover.jpg` | folder holding one book file, with cover |
| `Mags/Issue-2026-01.pdf`, `Mags/Wired/…` | magazines — single issues or a folder per magazine |
| `Manga/Archival/Series 01.cbz`, `Series 02.cbz`, … | loose files sharing a name become **one series** (see below) |
| `Books/Aristotle/` holding 100 `Aristotle - …epub` | one **Aristotle** collection series (see below) |

How series folders are told apart from grouping folders:

- image subfolders named like chapters (`001`, `ch02`, `vol. 3`, `#05`, …)
  are chapters; subfolders named like series (`Deep-Loop`) make the parent a
  grouping;
- a folder mixing loose book/CBZ files with subfolders that are not chapter
  folders (`letters/{Berserk/, One-Shot.cbz}`) is a grouping — the loose
  files become standalone titles;
- `cover.jpg`/`folder.jpg` in a series folder is a cover, never a page.

Two edge cases: a folder whose direct contents are **only** loose CBZ files
(`letters/{A.cbz, B.cbz}`) is read as one series with those files as
chapters — put each title in its own subfolder if you want them separate.
And folder names listed in `GROUP_FOLDERS` (e.g. `letters,numbers`) are
**always** groupings, whatever they contain.

A folder of loose **books** (no CBZ, no subfolders) is a grouping too: books
sharing a name stem merge into one collection — `Aristotle/` holding
`Aristotle - Ethics…epub`, `Aristotle's Politics…epub`, … becomes a single
series **Aristotle** with every book a chapter; a pile of unrelated books
(`IT/` with 191 assorted tech titles) keeps each book as its own title. A
lone book file makes the folder a single-book title — and it wins over a
stray cover scan sitting next to it. A stray book file next to a CBZ/image
series joins that series as a chapter instead of being dropped.

When a folder ends up a grouping but its loose files clearly belong together,
they are merged **by name**: `One-Punch Man (Digital)/` holding
`One-Punch Man 161.cbz`, `…162.cbz`, `…163.cbz` — plus a stray empty
subfolder that forces the grouping — becomes a single series **One-Punch
Man**, every file a chapter you can pick from the chapter selector. Reading
progress and chapter read marks carry over when this happens — and when a
standalone title's file joins a merged series, or a collapsed folder's book
becomes its own title. Merging only applies when the folder's loose files
share one name stem; a narrow stem folds into a broader one (`…Aesthetics
Volume I/II` under `Hegel, G.W.F.`), otherwise each file stays its own
title. The same book in two formats (`X.epub` + `X.pdf`) is not its own
series: it stays two titles, or joins the collection its twin is in.

Supported page images: `jpg, jpeg, png, gif, webp, avif, bmp`.
Archives: `.cbz` (zip). Chapters sort naturally (`Chapter-2` before
`Chapter-10`).

```
library/
├── Books/
│   ├── Example-Novel.epub
│   ├── Field-Guide.pdf
│   └── Short-Story.txt
├── Comics/
│   ├── Dawnbreaker-Vol1.cbz
│   └── Starfall/
│       ├── cover.jpg
│       ├── Issue-01.cbz
│       └── Issue-02.cbz
├── Mags/
│   └── Sample-Magazine.pdf
└── Manga/
    ├── Sample-OneShot.cbz
    ├── Sample Grouped/
    │   ├── Sample Grouped 01.cbz
    │   ├── Sample Grouped 02.cbz
    │   ├── Sample Grouped 03.cbz
    │   └── extras/
    ├── letters/
    │   ├── Berserk/
    │   │   ├── cover.jpg
    │   │   ├── 001/…png
    │   │   └── 002/…png
    │   └── One-Shot.cbz
    └── numbers/
        └── 1/
            └── Deep-Loop/
                └── 001/…png
```

## Startup & background pipeline

The server listens first — the login page works immediately, even on a huge
library. Only then:

1. **Scan worker thread** parses the folders — a **parallel walk**
   (`SCAN_CONCURRENCY`, default **4** folders/archives in flight) that reads
   cbz page counts from the zip **central directory only** (a few KB per
   archive, not a full download) — and writes titles to the database in
   **batches** (`INGEST_BATCH`, default 500 titles per transaction). Each
   title is logged as it lands (`[scan] new Manga/Berserk — 2 chapter(s),
   cover on disk`). `TITLE_DELAY_MS` (default **0**) optionally pauses
   between batches.
2. Every scanned title is pushed to connected browsers over
   **SSE** (`/api/events`), so cards appear on the shelf **live** — no
   reload needed — and a "Scanning… N titles" badge shows in the top bar.
3. **Metadata worker thread** picks up titles that still lack a synopsis
   (unless `AUTO_METADATA=false`) and looks them up — **several titles in
   flight at once** (`METADATA_CONCURRENCY`, default **4**) while each public
   API keeps its own minimum gap between calls (AniList, MangaDex, Open
   Library, Wikipedia are rate-limited separately, so politeness no longer
   depends on one slow queue). Results and errors are logged
   (`[metadata] …`).

Titles that are **still being written to** — a copy or download in progress,
anything under them touched within `STABLE_WINDOW_MS` (default **60 s**) —
are skipped instead of ingested half-written, and re-checked automatically
in "settle passes" once things quiet down (`[scan] skipped Manga/X — last
change 3s ago, still writing?`). Removals are deferred the same way while
the library is being reorganised, so a half-finished move can't wipe
reading progress. (`STABLE_WINDOW_MS=0` disables both.)

The HTTP thread never does the parsing or the lookups itself, so the site
stays fully responsive throughout. ↻ just asks the worker to run again.

## Metadata (descriptions & covers)

Titles start with whatever `cover.jpg` / CBZ cover they have on disk. For
the rest:

- **Automatically** — a scanned title without a synopsis is looked up right
  away on the metadata worker (turn off with `AUTO_METADATA=false`).
- **Per title** — open it (cards link to a detail page) → **⬇ Fetch metadata**.
- **Whole library** — Library → **⬇ Metadata** fetches every title missing a
  description (and every manga missing a rating), with live progress.

Lookups also pick up **genres** (AniList's genre list, MangaDex genre tags,
MangaTown/MyAnimeList/Fanfox tags, Open Library subjects), which the shelf
exposes as a genre filter — browse just the Adventure or Fantasy manga, say —
and the title detail page shows them as tags. Manga matches additionally
carry AniList's **mean user rating** (0–100), shown as a ★ badge on cards and
the title page, with a **Rating** sort in the library. MyAnimeList and Fanfox
do not feed ratings into `meta_score`; books simply stay unrated.

Where the data comes from (no API keys, no accounts — except optional
ComicVine):

| Content                   | Source(s)                                                |
| ------------------------- | -------------------------------------------------------- |
| books (Books category)    | Open Library → **Wikipedia**                             |
| manga (Manga category — image folders, CBZ, **and PDF/EPUB manhwa dumps**) | AniList → MangaDex → MangaTown → MyAnimeList → Fanfox → **Wikipedia** |
| comics (Comics category)  | ComicVine* → **Wikipedia** → Open Library → MangaDex → AniList |
| magazines (Mags category) | **Wikipedia**                                              |

The **category** decides the sources, not the file format — so a manhwa PDF
in your Manga folder is looked up on the manga chain like any other manga,
not sent to Open Library (which only knows books). MangaTown, MyAnimeList and
Fanfox accept only exact/starts-with title matches; MyAnimeList also requires
a manga format, and ambiguous ties are left for manual review.

\* ComicVine is used when `COMICVINE_API_KEY` is set (free signup at
comicvine.gamespot.com/api) — it's the most complete comics database.
Without a key, comics still get descriptions from Wikipedia and Open Library.

**Wikipedia** is the universal fallback: every real book, comic series or
manga has an article with a short description, so titles the dedicated
databases don't know still get a synopsis. When the first match has no
description, the chain keeps looking and a later source's synopsis is used
(if its title really matches) rather than leaving the title empty.

The matcher scores search results by title (exact > starts-with > contains),
treats `&` as "and", and only accepts a plausible match — a title nothing
recognises is left untouched rather than filled with something unrelated.

- Descriptions and the matched source id are stored in the SQLite DB;
  downloaded covers go to `data/covers/` (the library mount stays read-only).
  Backing up `data/` therefore keeps your metadata too.
- Covers already in your folders are never overwritten — a fetch only fills
  gaps. Fetching a title again refreshes its description.
- Everything is cached: after the first fetch the shelf needs no internet.

## How progress works

- Progress rows are keyed by `(user, title)` and store: chapter, page,
  overall percent, a resume hint (EPUB CFI, or the PDF page + scroll position
  within it), finished flag and timestamp. The PDF **zoom level and page-fit
  mode** are stored per user, per title in the browser.
- The reader saves automatically (debounced) as you turn pages, and flushes
  with `sendBeacon` when the tab closes.
- Reopening a title resumes at the **chapter and position** you left off —
  not the first chapter. And when you finish a chapter (carry over to the
  next one), it is **marked read automatically**; the ✓ also shows up in the
  chapter selector and on the title page.
- Percent for multi-chapter titles is computed across all chapters, so the
  progress bar and "what's left" list stay meaningful across chapters.
- **✓ Mark as read** on a title marks every chapter read and finishes it;
  **○ Mark as unread** clears that again. **↺ Reset** does the same for a
  title you're partway through — your files are never touched.
- Single **chapters** can be marked read (or unmarked) on their own: the
  round ✓ toggles in the title page's chapter list, and **✓ Chapter** in
  the reader marks the chapter you're on. Read chapters also get a ✓ in
  the reader's chapter selector.

## Configuration

Environment variables or a `config.json` in the project root (env wins):

| Key              | Default        | Meaning                          |
| ---------------- | -------------- | -------------------------------- |
| `PORT`           | `3000`         | HTTP port                        |
| `LIBRARY_DIR`    | `./library`    | where your books live            |
| `DATA_DIR`       | `./data`       | SQLite database location         |
| `SESSION_DAYS`   | `30`           | login session lifetime           |
| `GROUP_FOLDERS`  | (empty)        | comma-separated folder names that are always groupings, e.g. `letters,numbers` |
| `SCAN_CONCURRENCY` | `4`          | folders / cbz archives the scan works on at once (raise for network mounts; `UV_THREADPOOL_SIZE` caps it — the Docker image sets 16) |
| `INGEST_BATCH`   | `500`          | titles written per SQLite transaction during a scan (bulk load) |
| `TITLE_DELAY_MS` | `0`            | pause between title batches while the scan runs |
| `METADATA_DELAY_MS` | `250`       | small stagger between metadata lookups within one worker lane (the per-API rate limits do the real pacing) |
| `METADATA_CONCURRENCY` | `4`      | titles the metadata worker looks up at once (each API is still rate-limited separately) |
| `STABLE_WINDOW_MS` | `60000`      | titles changed within this window count as "still being written" — skipped, then auto re-checked; `0` disables |
| `AUTO_METADATA`  | `true`         | look up description + cover automatically for scanned titles |
| `COMICVINE_API_KEY` | (empty)      | optional — enables ComicVine for comics lookups (free key at comicvine.gamespot.com/api) |
| `SHELFREADER_API_KEY` | (empty)    | optional — when set, the metadata routes also accept `X-API-KEY: <key>` (or `Authorization: Bearer <key>`) instead of a session cookie, for scripts fixing metadata by hand |

```json
{ "port": 8080, "libraryDir": "/srv/books" }
```

## API (for the curious)

All `/api/*` routes except auth require the session cookie:

- `POST /api/auth/register|login|logout`, `GET /api/me`
- `GET /api/stats` — counts + continue-reading list
- `GET /api/library?category=&status=&q=&sort=&genre=&page=&limit=` — titles
  with your progress, one page at a time (default 60; the shelf appends more)
- `GET /api/genres?category=` — genres present in the library, with counts
- `GET /api/categories` — the shelf tabs, without loading every title
- `GET /api/title/:id` — title + chapters + progress
- `PUT|POST /api/title/:id/progress` — save `{chapter_id, page, percent, location}`
- `POST /api/title/:id/finish`, `POST /api/title/:id/reset`
- `GET /api/title/:id/cover`, `GET /api/chapter/:id/file`, `GET /api/chapter/:id/page/:n`
- `POST /api/rescan` — starts the background scan (409 while one runs)
- `GET /api/status` — scan + metadata worker state
- `GET /api/events` — SSE stream of scan/metadata progress
- `POST /api/title/:id/metadata`, `POST /api/metadata/fetch-all`, `GET /api/metadata/status`
- `PUT /api/title/:id/metadata` — manual metadata override (see below)
- `GET /api/metadata/search?q=&category=` — one best candidate per source, for hand-fixing
- `POST /api/metadata/restart-worker` — kills and resets the metadata worker thread (emergency exit when it wedges; same auth as the metadata routes)

### Manual metadata

When the automatic chain matched the wrong work (or nothing at all), the
metadata can be corrected by hand instead of waiting for a better match:

```bash
# find candidates (one best hit per source in the category's chain)
curl -s -H "X-API-KEY: $KEY" 'http://host:3000/api/metadata/search?q=Superior&category=Manga'

# apply: any of description, genres, meta_source, meta_ref, meta_score,
# coverUrl (+ coverReferer for hosts that gate on it, e.g. MangaTown/Fanfox)
curl -s -X PUT -H "X-API-KEY: $KEY" -H 'Content-Type: application/json' \
  -d '{"description":"...","meta_source":"mangatown","meta_ref":"superior","coverUrl":"https://..."}' \
  http://host:3000/api/title/18350/metadata
```

Any edit locks the title (`meta_manual_at`): fetch-all, force re-fetches and
auto-metadata skip locked titles, and the single-title lookup answers 409, so
nothing automatic can overwrite a hand-corrected record. `{"manual": false}`
unlocks it again. Covers are downloaded into `DATA_DIR/covers` like fetched
ones; a failed cover download changes nothing. The routes accept the session
cookie as usual, or `X-API-KEY` when `SHELFREADER_API_KEY` is set.

## Development

```bash
npm run dev     # node --watch server
npm run samples # regenerate the demo library
node scripts/e2e-smoke.js   # headless-browser smoke test (needs Chromium + a running server)
```

The e2e script registers a user through the UI, opens every reader, turns a
page and verifies the progress round-trips to the server — screenshots land
in `$E2E_SHOTS` (default: `/tmp/shelfreader-shots`).

## Notes & limits

- Designed for a **home LAN / personal server**. Sessions are HttpOnly
  cookies; passwords are scrypt-hashed. Don't expose it to the open internet
  without a reverse proxy + TLS.
- One shared library for all users (each user's progress is private).
- `.cbr` (rar) archives are not supported — convert to `.cbz`.
- EPUB progress is percentage-based; resume uses the saved CFI.

## License

MIT — see [LICENSE](LICENSE).