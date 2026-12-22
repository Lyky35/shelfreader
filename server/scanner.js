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
      const imgs = listImages(path.join(dir, e.name));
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

  // No sub-chapters: loose images form one chapter...
  const loose = listImages(dir);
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
 * Scan the library root. Every top-level directory is a category
 * (Books, Comics, Manga, ...). Returns a small summary.
 */
export function scanLibrary() {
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

  transaction(() => {
    const seenTitlePaths = new Set();

    for (const category of categories) {
      const catDir = path.join(root, category);
      const entries = fs
        .readdirSync(catDir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith('.'));

      // Titles removed from disk
      const existing = q.all('SELECT id, path FROM titles WHERE category = ?', category);
      const keepPaths = new Set();

      for (const entry of entries) {
        let info = null;

        if (entry.isFile()) {
          if (CBZ_EXTS.has(ext(entry.name)) || FILE_KINDS[ext(entry.name)]) {
            info = singleFileTitle(catDir, entry);
          }
        } else if (entry.isDirectory()) {
          const fullPath = path.join(catDir, entry.name);
          const chapters = scanFolderChapters(fullPath);
          if (chapters.length) {
            const kind = chapters.length === 1 && FILE_KINDS[chapters[0].kind] ? chapters[0].kind : 'folder';
            info = {
              category,
              title: entry.name,
              fullPath,
              kind: chapters.some((c) => c.kind === 'images' || c.kind === 'cbz') ? 'folder' : kind,
              cover: folderCover(fullPath),
              pageCount: chapters.every((c) => c.pageCount != null)
                ? chapters.reduce((s, c) => s + c.pageCount, 0)
                : null,
              chapters,
            };
          }
        }

        if (!info) continue;
        // Store library-relative paths; keep both forms around so rows written
        // by older versions (absolute paths) still match and are migrated in
        // place instead of being deleted (which would wipe reading progress).
        const absPath = path.normalize(info.fullPath);
        const dbPath = relPath(absPath);
        keepPaths.add(absPath);
        keepPaths.add(dbPath);

        // Upsert title
        let title = q.get(
          'SELECT id FROM titles WHERE category = ? AND path IN (?, ?)',
          category,
          dbPath,
          absPath
        );
        const now = Date.now();
        if (title) {
          q.run(
            'UPDATE titles SET title=?, kind=?, cover=?, page_count=?, chapter_count=?, path=? WHERE id=?',
            info.title,
            info.kind,
            info.cover,
            info.pageCount,
            info.chapters.length,
            dbPath,
            title.id
          );
        } else {
          const res = q.run(
            `INSERT INTO titles (category, title, path, kind, cover, page_count, chapter_count, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            category,
            info.title,
            dbPath,
            info.kind,
            info.cover,
            info.pageCount,
            info.chapters.length,
            now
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
          let row = q.get(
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
      }

      for (const old of existing) {
        if (!keepPaths.has(old.path)) {
          q.run('DELETE FROM titles WHERE id = ?', old.id);
          summary.removed++;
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
  });

  return summary;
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