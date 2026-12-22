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
  - **PDF** — pdf.js rendering with fit-width / fit-height / 100% modes and a
    page jump box.
  - **EPUB** — epub.js with percentage progress and resume-from-location.
  - **TXT** — plain text with scroll-position memory.
- **Mark finished / reset** per title, one click from the reader bar.
- **Library scanner** — any top-level folder inside the library directory
  becomes a category (`Books`, `Comics`, `Manga`, …). Rescan on demand with
  the ↻ button.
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

First run creates `library/Books`, `library/Comics` and `library/Manga`.
Drop your files in, hit ↻ (or restart), and register an account.

Want to poke around immediately? Generate a demo library:

```bash
npm run samples        # needs ImageMagick + zip for the generated art
npm start
```

## Library layout

Everything lives under `library/` (configurable). Each top-level directory is
a category; inside it:

| What you drop in                     | How it's understood                          |
| ------------------------------------ | -------------------------------------------- |
| `Manga/Series/Chapter-001/*.png`     | series **Kitsune-Tales** with image chapters |
| `Comics/Starfall/Issue-01.cbz`       | series with CBZ chapters                     |
| `Comics/Dawnbreaker-Vol1.cbz`        | single-title comic                          |
| `Books/Novel.epub`, `Books/Guide.pdf`, `Books/story.txt` | single-file books |
| `Books/Boxed-Set/book.epub` + `cover.jpg` | folder holding one book file, with cover |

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
└── Manga/
    ├── Sample-OneShot.cbz
    └── Kitsune-Tales/
        ├── cover.jpg
        ├── Chapter-001/…png
        └── Chapter-002/…png
```

## How progress works

- Progress rows are keyed by `(user, title)` and store: chapter, page,
  overall percent, a resume hint (EPUB CFI), finished flag and timestamp.
- The reader saves automatically (debounced) as you turn pages, and flushes
  with `sendBeacon` when the tab closes.
- Percent for multi-chapter titles is computed across all chapters, so the
  progress bar and "what's left" list stay meaningful across chapters.
- **✓ Finished** marks a title done; **↺** clears your progress for it
  without touching the files.

## Configuration

Environment variables or a `config.json` in the project root (env wins):

| Key              | Default        | Meaning                          |
| ---------------- | -------------- | -------------------------------- |
| `PORT`           | `3000`         | HTTP port                        |
| `LIBRARY_DIR`    | `./library`    | where your books live            |
| `DATA_DIR`       | `./data`       | SQLite database location         |
| `SESSION_DAYS`   | `30`           | login session lifetime           |

```json
{ "port": 8080, "libraryDir": "/srv/books" }
```

## API (for the curious)

All `/api/*` routes except auth require the session cookie:

- `POST /api/auth/register|login|logout`, `GET /api/me`
- `GET /api/stats` — counts + continue-reading list
- `GET /api/library?category=&status=&q=&sort=` — titles with your progress
- `GET /api/title/:id` — title + chapters + progress
- `PUT|POST /api/title/:id/progress` — save `{chapter_id, page, percent, location}`
- `POST /api/title/:id/finish`, `POST /api/title/:id/reset`
- `GET /api/title/:id/cover`, `GET /api/chapter/:id/file`, `GET /api/chapter/:id/page/:n`
- `POST /api/rescan`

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