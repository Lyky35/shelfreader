import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { q, transaction } from './db.js';
import { config } from './config.js';

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);
const CBZ_EXTS = new Set(['.cbz']);
const FILE_KINDS = { '.pdf': 'pdf', '.epub': 'epub', '.txt': 'txt' };
const COVER_NAMES = /^(cover|folder|front[\s_-]?cover)\.(jpe?g|png|webp|avif|gif|bmp)$/i;

const nat = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

const ext = (name) => path.extname(name).toLowerCase();
const base = (name) => path.basename(name, path.extname(name));

/** Paths in the DB are library-relative so the database keeps working when
 *  the library is mounted somewhere else (host path vs container path). */
const relPath = (abs) => path.relative(config.libraryDir, abs);

function isImageFile(name) {
  return IMAGE_EXTS.has(ext(name));
}

/** Sorted image file names directly inside `dir`. */
function listImages(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && isImageFile(e.name) && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort(nat);
}

/**
 * Like listImages, but excluding cover.* files: a cover sitting in a series
 * folder is not a chapter page, and must not make the folder look like a
 * loose-image series (which would re-classify grouping folders around it).
 */
function contentImages(dir) {
  return listImages(dir).filter((n) => !COVER_NAMES.test(path.basename(n)));
}

/**
 * Chapter-ish folder names: "001", "12", "ch02", "Chapter 3", "vol. 4",
 * "#05", "Part 2", ... Used to tell chapter folders apart from series
 * folders ("Deep-Loop", "Berserk"), so a grouping folder whose children are
 * series is not mistaken for a series whose children are chapters.
 */
const CHAPTERISH =
  /^(?:ch(?:apter)?|vol(?:ume)?|ep(?:isode)?|pt|part|no|nr)?[\s._#-]*\d+(?:\.\d+)?$/i;
const isChapterName = (n) => CHAPTERISH.test(n.trim());

/** Sorted image entry names inside a .cbz. */
function listZipImages(zipPath) {
  try {
    const zip = new AdmZip(zipPath);
    return zip
      .getEntries()
      .filter(
        (e) =>
          !e.isDirectory &&
          isImageFile(e.entryName) &&
          !e.entryName.split('/').some((p) => p.startsWith('.') || p === '__MACOSX')
      )
      .map((e) => e.entryName)
      .sort(nat);
  } catch {
    return [];
  }
}

/** Cover spec JSON for a directory (cover.jpg etc.) or null. */
function folderCover(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const hit = entries.find((n) => !n.startsWith('.') && COVER_NAMES.test(n));
  return hit ? JSON.stringify({ file: relPath(path.join(dir, hit)) }) : null;
}

/** Cover spec JSON for a cbz: a cover.* entry, else the first image. */
function zipCover(zipPath) {
  const names = listZipImages(zipPath);
  if (!names.length) return null;
  const cover = names.find((n) => path.basename(n).match(COVER_NAMES));
  return JSON.stringify({ zip: relPath(zipPath), entry: cover || names[0] });
}

/**
 * Chapters for a series directory.
 *  - subdirectories containing images -> one chapter each
 *  - .cbz files -> one chapter each
 *  - loose images only -> a single "full" chapter
 *  - a single pdf/epub/txt inside -> single-chapter book
 */
function scanFolderChapters(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));

  const candidates = []; // { sortKey, chapter }

  for (const e of entries) {
    if (e.isDirectory()) {
      // cover-only folders don't count as chapters (the cover is not a page)
      const imgs = contentImages(path.join(dir, e.name));
      if (imgs.length) {
        candidates.push({
          sortKey: e.name,
          chapter: {
            title: base(e.name),
            fullPath: path.join(dir, e.name),
            kind: 'images',
            pageCount: imgs.length,
          },
        });
      }
    } else if (CBZ_EXTS.has(ext(e.name))) {
      candidates.push({
        sortKey: base(e.name),
        chapter: {
          title: base(e.name),
          fullPath: path.join(dir, e.name),
          kind: 'cbz',
          pageCount: listZipImages(path.join(dir, e.name)).length,
        },
      });
    }
  }

  if (candidates.length) {
    candidates.sort((a, b) => nat(a.sortKey, b.sortKey));
    return candidates.map((c) => c.chapter);
  }

  // No sub-chapters: loose images (covers excluded) form one chapter...
  const loose = contentImages(dir);
  if (loose.length) {
    return [{ title: 'Full', fullPath: dir, kind: 'images', pageCount: loose.length }];
  }

  // ...otherwise a lone pdf/epub/txt makes it a single-chapter book.
  const bookFile = entries
    .filter((e) => e.isFile() && FILE_KINDS[ext(e.name)])
    .map((e) => e.name)
    .sort(nat)[0];
  if (bookFile) {
    return [
      {
        title: base(bookFile),
        fullPath: path.join(dir, bookFile),
        kind: FILE_KINDS[ext(bookFile)],
        pageCount: null,
      },
    ];
  }

  return [];
}

function singleFileTitle(dir, entry) {
  const fullPath = path.join(dir, entry.name);
  const kind = ext(entry.name) === '.cbz' ? 'cbz' : FILE_KINDS[ext(entry.name)];
  const pageCount = kind === 'cbz' ? listZipImages(fullPath).length : null;
  return {
    category: null, // filled by caller
    title: base(entry.name),
    fullPath,
    kind,
    cover: kind === 'cbz' ? zipCover(fullPath) : null,
    pageCount,
    chapters: [{ title: base(entry.name), fullPath, kind, pageCount }],
  };
}

/**
 * Series info for a content directory, or null when the directory is a
 * grouping folder (or holds no readable content).
 *
 * A directory is content when scanFolderChapters finds chapters in it
 * (image subfolders, .cbz files, loose images, a lone book file). Two cases
 * are still treated as groupings and recursed into:
 *  - its image subfolders don't look like chapter names (001, ch02, vol. 3),
 *    i.e. they are series themselves (numbers/1/{Deep-Loop/});
 *  - it mixes loose book/cbz files with subfolders that are not image
 *    chapters (letters/{Berserk/, One-Shot.cbz}) — the subfolder is then
 *    scanned as its own series and the loose files become standalone titles.
 * Folder names listed in config.groupFolders are always groupings.
 */
function folderTitle(dir, category, subcat) {
  if (config.groupFolders.includes(path.basename(dir))) return null;

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  } catch {
    return null;
  }

  const chapters = scanFolderChapters(dir);
  if (!chapters.length) return null;

  const imageSubdirs = entries.filter(
    (e) => e.isDirectory() && contentImages(path.join(dir, e.name)).length > 0
  );

  // Image subfolders that don't look like chapter names (001, ch02, vol. 3)
  // mean this folder groups series, not chapters — e.g. numbers/1/{Deep-Loop/}
  // is a grouping, not a series named "1" with a chapter called "Deep-Loop".
  if (imageSubdirs.length && !imageSubdirs.some((e) => isChapterName(e.name))) return null;

  // A folder mixing loose book files with subfolders that are NOT image
  // chapters is also a grouping (e.g. letters/{Berserk/, One-Shot.cbz}).
  const nonImageSubdirs = entries.filter(
    (e) => e.isDirectory() && contentImages(path.join(dir, e.name)).length === 0
  );
  const hasLooseBooks = entries.some(
    (e) => e.isFile() && (CBZ_EXTS.has(ext(e.name)) || FILE_KINDS[ext(e.name)])
  );
  if (nonImageSubdirs.length && hasLooseBooks) return null;

  const kind = chapters.length === 1 && FILE_KINDS[chapters[0].kind] ? chapters[0].kind : 'folder';
  return {
    category,
    title: path.basename(dir),
    fullPath: dir,
    kind: chapters.some((c) => c.kind === 'images' || c.kind === 'cbz') ? 'folder' : kind,
    cover: folderCover(dir),
    pageCount: chapters.every((c) => c.pageCount != null)
      ? chapters.reduce((s, c) => s + c.pageCount, 0)
      : null,
    chapters,
    subcat: subcat || null,
  };
}

/**
 * Recursively yield every title below a category directory, one at a time.
 * Grouping folders are recursed into at any depth; lone book/cbz files found
 * inside them become standalone titles. Titles are yielded as soon as they
 * are found, so the caller can write and report them incrementally.
 */
async function* iterTitles(dir, category, subcat) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  } catch {
    return;
  }

  for (const e of entries) {
    const fullPath = path.join(dir, e.name);

    if (e.isFile()) {
      if (CBZ_EXTS.has(ext(e.name)) || FILE_KINDS[ext(e.name)]) {
        yield { ...singleFileTitle(dir, e), category, subcat: subcat || null };
      }
    } else if (e.isDirectory()) {
      const info = folderTitle(fullPath, category, subcat);
      if (info) {
        yield info;
      } else {
        yield* iterTitles(fullPath, category, subcat ? `${subcat}/${e.name}` : e.name);
      }
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Scan the library root, streaming events while the work happens. Every
 * top-level directory is a category (Books, Comics, Manga, ...). Below a
 * category, folders are recursed into at any depth: folders that hold
 * content are series, folders that hold only other folders are groupings
 * ("letters", "numbers", alphabet folders).
 *
 * Each title is written to the database in its own short transaction and
 * then yielded as an event; `delayMs` pauses between titles so a big library
 * is parsed gently. The caller (a worker thread) decides what to do with
 * the events — typically: log them and push them to connected browsers.
 *
 * Events:
 *   { type: 'start',    categories: string[] }
 *   { type: 'category', name: string }
 *   { type: 'title',    action: 'added'|'updated', id, title, category,
 *                        subcat, chapterCount, pageCount, hasCover }
 *   { type: 'removed',  id, title }
 *   { type: 'done',     summary: { categories, titles, chapters, removed } }
 */
export async function* scanLibraryStream(delayMs = 0) {
  const root = config.libraryDir;
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch {
    // read-only library mount — the directory must already exist
  }

  let categories;
  try {
    categories = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort(nat);
  } catch {
    categories = [];
  }

  const summary = { categories: 0, titles: 0, chapters: 0, removed: 0 };
  yield { type: 'start', categories };

  for (const category of categories) {
    yield { type: 'category', name: category };
    const catDir = path.join(root, category);

    // Titles removed from disk
    const existing = q.all('SELECT id, path, title FROM titles WHERE category = ?', category);
    const keepPaths = new Set();

    for await (const info of iterTitles(catDir, category, '')) {
      // Store library-relative paths; keep both forms around so rows written
      // by older versions (absolute paths) still match and are migrated in
      // place instead of being deleted (which would wipe reading progress).
      const absPath = path.normalize(info.fullPath);
      const dbPath = relPath(absPath);
      keepPaths.add(absPath);
      keepPaths.add(dbPath);

      // Upsert title + its chapters in one short transaction per title.
      // A title that still cannot be written after the db layer's retries is
      // reported and skipped — one bad title must not end the scan.
      let outcome;
      try {
        outcome = transaction(() => {
          let title = q.get(
            'SELECT id FROM titles WHERE category = ? AND path IN (?, ?)',
            category,
            dbPath,
            absPath
          );
          const action = title ? 'updated' : 'added';
          if (title) {
            // Metadata-fetched covers live in DATA_DIR and must survive rescans:
            // when the folder has no cover of its own, keep the downloaded one.
            let newCover = info.cover;
            if (!newCover) {
              const prev = q.get('SELECT cover FROM titles WHERE id = ?', title.id);
              try {
                if (prev?.cover && JSON.parse(prev.cover).data) newCover = prev.cover;
              } catch {
                // unreadable old spec — replace it with the library value
              }
            }
            q.run(
              'UPDATE titles SET title=?, subcat=?, kind=?, cover=?, page_count=?, chapter_count=?, path=? WHERE id=?',
              info.title,
              info.subcat,
              info.kind,
              newCover,
              info.pageCount,
              info.chapters.length,
              dbPath,
              title.id
            );
          } else {
            const res = q.run(
              `INSERT INTO titles (category, title, subcat, path, kind, cover, page_count, chapter_count, added_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              category,
              info.title,
              info.subcat,
              dbPath,
              info.kind,
              info.cover,
              info.pageCount,
              info.chapters.length,
              Date.now()
            );
            title = { id: Number(res.lastInsertRowid) };
            summary.titles++;
          }

          // Upsert chapters, drop stale ones
          const keepChapterPaths = new Set();
          for (const c of info.chapters) {
            const abs = path.normalize(c.fullPath);
            keepChapterPaths.add(abs);
            keepChapterPaths.add(relPath(abs));
          }
          for (const old of q.all('SELECT id, path FROM chapters WHERE title_id = ?', title.id)) {
            if (!keepChapterPaths.has(old.path)) q.run('DELETE FROM chapters WHERE id = ?', old.id);
          }

          info.chapters.forEach((c, i) => {
            const cAbs = path.normalize(c.fullPath);
            const cPath = relPath(cAbs);
            const row = q.get(
              'SELECT id FROM chapters WHERE title_id = ? AND path IN (?, ?)',
              title.id,
              cPath,
              cAbs
            );
            if (row) {
              q.run(
                'UPDATE chapters SET idx=?, title=?, kind=?, page_count=?, path=? WHERE id=?',
                i + 1,
                c.title,
                c.kind,
                c.pageCount,
                cPath,
                row.id
              );
            } else {
              q.run(
                'INSERT INTO chapters (title_id, idx, title, kind, path, page_count) VALUES (?, ?, ?, ?, ?, ?)',
                title.id,
                i + 1,
                c.title,
                c.kind,
                cPath,
                c.pageCount
              );
              summary.chapters++;
            }
          });

          return { id: title.id, action };
        });
      } catch (err) {
        // the db layer already wrote the failing query to error.log
        yield { type: 'title-error', title: info.title, category, error: err.message };
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }

      yield {
        type: 'title',
        action: outcome.action,
        id: outcome.id,
        title: info.title,
        category,
        subcat: info.subcat,
        chapterCount: info.chapters.length,
        pageCount: info.pageCount,
        hasCover: !!info.cover,
      };

      // A pause between titles: keeps the parse gentle and gives the site a
      // moment to update before the next one lands.
      if (delayMs > 0) await sleep(delayMs);
    }

    for (const old of existing) {
      if (!keepPaths.has(old.path)) {
        q.run('DELETE FROM titles WHERE id = ?', old.id);
        summary.removed++;
        yield { type: 'removed', id: old.id, title: old.title };
      }
    }
    summary.categories++;
  }

  // Titles whose whole category directory disappeared
  const allCats = q.all('SELECT DISTINCT category FROM titles');
  for (const { category } of allCats) {
    if (!categories.includes(category)) {
      const res = q.run('DELETE FROM titles WHERE category = ?', category);
      summary.removed += res.changes;
    }
  }

  yield { type: 'done', summary };
}

/** Resolved image list for an `images` chapter (cached by mtime of the dir). */
const dirCache = new Map();
export function chapterImages(chapterPath) {
  let mtime = 0;
  try {
    mtime = fs.statSync(chapterPath).mtimeMs;
  } catch {
    return [];
  }
  const hit = dirCache.get(chapterPath);
  if (hit && hit.mtime === mtime) return hit.names;
  const names = listImages(chapterPath);
  dirCache.set(chapterPath, { mtime, names });
  return names;
}

/** Resolved image entry list for a cbz chapter/title path. */
const zipCache = new Map();
export function zipImages(zipPath) {
  let mtime = 0;
  try {
    mtime = fs.statSync(zipPath).mtimeMs;
  } catch {
    return [];
  }
  const hit = zipCache.get(zipPath);
  if (hit && hit.mtime === mtime) return hit.names;
  const names = listZipImages(zipPath);
  zipCache.set(zipPath, { mtime, names });
  return names;
}

export function openZip(zipPath) {
  return new AdmZip(zipPath);
}

export { IMAGE_EXTS };