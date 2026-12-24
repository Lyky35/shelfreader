import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { q, transaction } from './db.js';
import { config } from './config.js';
import { readZipEntryNames } from './zipdir.js';

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp']);
const CBZ_EXTS = new Set(['.cbz']);
const FILE_KINDS = { '.pdf': 'pdf', '.epub': 'epub', '.txt': 'txt' };
/** Chapter kinds that make a lone-content folder a book (not a "folder" series). */
const BOOK_KINDS = new Set(Object.values(FILE_KINDS));
const COVER_NAMES = /^(cover|folder|front[\s_-]?cover)\.(jpe?g|png|webp|avif|gif|bmp)$/i;

const nat = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

const ext = (name) => path.extname(name).toLowerCase();
const base = (name) => path.basename(name, path.extname(name));

/**
 * The number a chapter's sort key carries: the first number run in the name
 * with parenthesised tails removed ("One-Punch Man v01 (2014) (1r0n)" -> 1,
 * "One-Punch Man 161 (2022)" -> 161). Null when there is none.
 */
function stemNumber(name) {
  const stripped = String(name).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  const m = stripped.match(/\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

/**
 * Reading order for chapters inside a folder: numbered entries first in
 * numeric order — so a mixed volume/chapter folder lists "… v01 … v32"
 * before "… 161 … 218" (the volumes collect the early chapters), and "002"
 * beats "010" — then unnumbered entries alphabetically.
 */
function chapterOrder(a, b) {
  const na = stemNumber(a);
  const nb = stemNumber(b);
  if (na !== null && nb !== null && na !== nb) return na - nb;
  if (na !== null && nb === null) return -1;
  if (na === null && nb !== null) return 1;
  return nat(a, b);
}

/** Paths in the DB are library-relative so the database keeps working when
 *  the library is mounted somewhere else (host path vs container path). */
const relPath = (abs) => path.relative(config.libraryDir, abs);

/**
 * Map over `items` with at most `limit` in flight; results keep input order.
 * Folder I/O on a network mount is latency-bound, so the scan runs several
 * folders/archives at once (config.scanConcurrency) instead of one at a time.
 */
async function mapLimit(items, fn, limit = config.scanConcurrency) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out;
}

/** mtime of p itself (not its contents); 0 when unreadable. */
async function ownMtimeAsync(p) {
  try {
    return (await fsp.stat(p)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Newest mtime at or below `p`: the path's own mtime plus everything under it
 * (recursed, dotfiles skipped, symlinked dirs not followed, depth capped).
 * Used to tell whether something is still being written to — any file touched
 * within the stability window means "not yet". Stats run in parallel.
 */
async function newestMtimeAsync(p) {
  let newest = await ownMtimeAsync(p);
  const walk = async (dir, depth) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const seen = await mapLimit(
      entries.filter((e) => !e.name.startsWith('.')),
      async (e) => ({ e, full: path.join(dir, e.name), m: await ownMtimeAsync(path.join(dir, e.name)) })
    );
    for (const s of seen) {
      if (s.m > newest) newest = s.m;
      if (s.e.isDirectory() && !s.e.isSymbolicLink()) await walk(s.full, depth + 1);
    }
  };
  await walk(p, 0);
  return newest;
}

function isImageFile(name) {
  return IMAGE_EXTS.has(ext(name));
}

/** Sorted image file names directly inside `dir` (sync — used per reader request). */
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

async function listImagesAsync(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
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
async function contentImagesAsync(dir) {
  return (await listImagesAsync(dir)).filter((n) => !COVER_NAMES.test(path.basename(n)));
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

/** File stems too vague to title a lone book: "01", "book", "final", "Readme". */
const JUNK_STEM =
  /^(?:\d+(?:\.\d+)?|book|books|document|documents?|doc|docs|final|scan|scanned|copy|untitled|new|read.?me|volume|vol|cover|image|images|photo|photos|folder|\w{1,2})$/i;

/** Sorted image entry names inside a .cbz (sync whole-file read — reader path
 *  and fallback for archives the directory-only parse cannot trust). */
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

/**
 * Image entry names inside a .cbz, read from the zip's central directory only
 * (a few KB at the end of the file) instead of downloading the whole archive.
 * Falls back to the full read when the directory parse cannot be trusted.
 */
async function zipImageNamesAsync(zipPath) {
  const names = await readZipEntryNames(zipPath);
  if (names === null) return listZipImages(zipPath);
  return names
    .filter((n) => isImageFile(n) && !n.split('/').some((p) => p.startsWith('.') || p === '__MACOSX'))
    .sort(nat);
}

/** Cover spec JSON for a directory (cover.jpg etc.) or null. */
async function folderCoverAsync(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return null;
  }
  const hit = entries.find((n) => !n.startsWith('.') && COVER_NAMES.test(n));
  return hit ? JSON.stringify({ file: relPath(path.join(dir, hit)) }) : null;
}

/** Cover spec JSON for a cbz: a cover.* entry, else the first image. */
async function zipCoverAsync(zipPath) {
  const names = await zipImageNamesAsync(zipPath);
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
 *
 * `entries` is the directory's (already dot-filtered) entries; `subdirImages`
 * is filled with each subdirectory's content images so the caller can reuse
 * them without re-reading every subfolder. Subdirectory and cbz reads run in
 * parallel.
 */
async function scanFolderChaptersAsync(dir, entries, subdirImages) {
  const ioEntries = entries.filter((e) => e.isDirectory() || CBZ_EXTS.has(ext(e.name)));
  const ioResults = await mapLimit(ioEntries, async (e) => {
    if (e.isDirectory()) {
      // cover-only folders don't count as chapters (the cover is not a page)
      const imgs = await contentImagesAsync(path.join(dir, e.name));
      subdirImages.set(e.name, imgs);
      return imgs.length
        ? {
            sortKey: e.name,
            chapter: {
              title: base(e.name),
              fullPath: path.join(dir, e.name),
              kind: 'images',
              pageCount: imgs.length,
            },
          }
        : null;
    }
    const names = await zipImageNamesAsync(path.join(dir, e.name));
    return {
      sortKey: base(e.name),
      chapter: {
        title: base(e.name),
        fullPath: path.join(dir, e.name),
        kind: 'cbz',
        pageCount: names.length,
      },
    };
  });
  const candidates = ioResults.filter(Boolean);

  if (candidates.length) {
    // Loose book files join the series as chapters — a stray pdf/epub/txt
    // next to the cbz/folder chapters must not be silently dropped.
    for (const e of entries) {
      if (e.isFile() && FILE_KINDS[ext(e.name)]) {
        candidates.push({
          sortKey: base(e.name),
          chapter: {
            title: base(e.name),
            fullPath: path.join(dir, e.name),
            kind: FILE_KINDS[ext(e.name)],
            pageCount: null,
          },
        });
      }
    }
    candidates.sort((a, b) => chapterOrder(a.sortKey, b.sortKey));
    return candidates.map((c) => c.chapter);
  }

  // No sub-chapters: loose pdf/epub/txt files decide. A lone book makes it a
  // single-chapter book (stray cover images are ignored — 325 folders in the
  // wild are "book.epub + its cover.jpg", and the book is what people want).
  const bookFiles = entries.filter((e) => e.isFile() && FILE_KINDS[ext(e.name)]);
  if (bookFiles.length === 1) {
    const name = bookFiles[0].name;
    return [
      {
        title: base(name),
        fullPath: path.join(dir, name),
        kind: FILE_KINDS[ext(name)],
        pageCount: null,
      },
    ];
  }

  // Two or more loose books are NOT collapsed onto the first one: the folder
  // becomes a grouping and the files are re-handled one level up — merged
  // into a collection series when their names share a stem, standalone
  // titles otherwise (see groupLooseFilesAsync).
  if (bookFiles.length > 1) return [];

  // ...otherwise loose images (covers excluded) form one chapter...
  const loose = await contentImagesAsync(dir);
  if (loose.length) {
    return [{ title: 'Full', fullPath: dir, kind: 'images', pageCount: loose.length }];
  }

  return [];
}

async function singleFileTitleAsync(dir, entry) {
  const fullPath = path.join(dir, entry.name);
  const kind = ext(entry.name) === '.cbz' ? 'cbz' : FILE_KINDS[ext(entry.name)];
  const pageCount = kind === 'cbz' ? (await zipImageNamesAsync(fullPath)).length : null;
  return {
    category: null, // filled by caller
    title: base(entry.name),
    fullPath,
    kind,
    cover: kind === 'cbz' ? await zipCoverAsync(fullPath) : null,
    pageCount,
    chapters: [{ title: base(entry.name), fullPath, kind, pageCount }],
  };
}

/** Trailing volume-ish word stripped from a stem: "… Fairy Tales Vol" → "… Fairy Tales". */
const VOL_TAIL = /\s+(?:vol(?:ume)?|pt|part|issue|nr|no)\.?$/i;

/**
 * The name stem two filenames (without extension) share, or null when they
 * do not share a meaningful prefix. "One-Punch Man 161 (2022)" and
 * "One-Punch Man 162 (2022)" share "One-Punch Man"; "The Matrix" and "The
 * Hobbit" share nothing usable — a bare "The" is too generic to group on.
 */
function pairStem(a, b) {
  if (a === b) return null; // same name, different format (epub+pdf) — not a series
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i++;
  const lcp = a.slice(0, i);
  const sp = lcp.lastIndexOf(' ');
  if (sp < 0) return null; // no full shared word — too weak to group on
  let stem = lcp.slice(0, sp).replace(VOL_TAIL, '');
  stem = stem.replace(/[\s\-–—_,(\[]+$/, '');
  if (!stem) return null;
  if (stem.split(/\s+/).length < 2 && stem.length < 5) return null;
  return stem;
}

/** Word-boundary character following a stem: "One-Punch Man 161", "Aristotle's Ethics", "…Fine Art, Volume I". */
const BOUND_CHAR = /[\s\d\-–—_,'’_(\[]/;

/** Does `fileName` start with `stem` at a word boundary ("One-Punch Mansion" is not "One-Punch Man")? */
function startsLike(fileName, stem) {
  const b = base(fileName);
  if (!b.startsWith(stem)) return false;
  const next = b[stem.length];
  // apostrophes count as part of a word: "Aristotle's Ethics" belongs to the
  // "Aristotle" collection just like "Aristotle - Ethics" does
  return next === undefined || BOUND_CHAR.test(next);
}

/**
 * A series built from loose files that share a name stem — the folder itself
 * could not be a series (it also holds grouping subfolders, or a stray empty
 * one), but its "One-Punch Man 161.cbz … 251.cbz" clearly is one. The series
 * stands for the folder (its path is the folder's), so at most one merged
 * series is ever allowed per folder — see groupLooseFilesAsync.
 */
async function mergedSeriesAsync(dir, stem, files, category, subcat) {
  const chapters = (
    await mapLimit(files, async (e) => {
      const fullPath = path.join(dir, e.name);
      const kind = ext(e.name) === '.cbz' ? 'cbz' : FILE_KINDS[ext(e.name)];
      return {
        title: base(e.name),
        fullPath,
        kind,
        pageCount: kind === 'cbz' ? (await zipImageNamesAsync(fullPath)).length : null,
      };
    })
  ).sort((a, b) => chapterOrder(a.title, b.title));
  const kinds = new Set(chapters.map((c) => c.kind));
  // same kind rules as folderTitleAsync: cbz/image chapters make it a "folder"
  // series; a title whose chapters are all one book format keeps that kind
  const [onlyKind] = kinds;
  const titleKind =
    kinds.size === 1 && onlyKind !== 'cbz' && onlyKind !== 'images' ? onlyKind : 'folder';
  return {
    category,
    subcat: subcat || null,
    title: stem,
    fullPath: dir,
    kind: titleKind,
    cover: await folderCoverAsync(dir),
    pageCount: chapters.every((c) => c.pageCount != null)
      ? chapters.reduce((s, c) => s + c.pageCount, 0)
      : null,
    chapters,
  };
}

/**
 * Turn the loose title files found directly in `dir` into title infos. Files
 * that share a name stem merge into one series — but only when the folder
 * holds exactly one such group; with several different series mixed in, or
 * none, every file stays a standalone title (the merged series is keyed by
 * the folder path, so two of them cannot share it).
 */
async function groupLooseFilesAsync(dir, looseEntries, category, subcat) {
  if (!looseEntries.length) return [];
  const sorted = [...looseEntries].sort((a, b) => nat(a.name, b.name));
  const standalone = async (e) => ({
    ...(await singleFileTitleAsync(dir, e)),
    category,
    subcat: subcat || null,
  });

  // Walk the sorted files; two neighbours sharing a stem seed a group that
  // swallows every following file starting like it.
  const groups = []; // { stem, files }
  let i = 0;
  while (i < sorted.length) {
    const stem =
      i + 1 < sorted.length
        ? pairStem(base(sorted[i].name), base(sorted[i + 1].name))
        : null;
    if (!stem) {
      groups.push({ stem: null, files: [sorted[i]] });
      i++;
      continue;
    }
    const files = [sorted[i]];
    let j = i + 1;
    while (j < sorted.length && startsLike(sorted[j].name, stem)) {
      files.push(sorted[j]);
      j++;
    }
    groups.push({ stem, files });
    i = j;
  }

  // A stem that extends another stem at a word boundary ("Hegel, G.W.F. -
  // Aesthetics … Volume" seeded by a Vol I/II pair, under the broader
  // "Hegel, G.W.F.") is the same collection seen more narrowly: fold the
  // files into the broadest stem so one series can cover the whole shelf.
  const seeded = groups.filter((g) => g.stem);
  const rootOf = (stem) => {
    let best = stem;
    for (const h of seeded) {
      if (
        h.stem !== stem &&
        stem.startsWith(h.stem) &&
        BOUND_CHAR.test(stem[h.stem.length])
      ) {
        if (h.stem.length < best.length) best = h.stem;
      }
    }
    return best;
  };
  const buckets = new Map(); // broadest stem -> files
  for (const g of seeded) {
    const root = rootOf(g.stem);
    if (!buckets.has(root)) buckets.set(root, []);
    buckets.get(root).push(...g.files);
  }

  const merged = [...buckets].map(([stem, files]) => ({ stem, files }));

  // A run of plainly-numbered files ("001", "002", …) is one collection even
  // though the names share no words to group on. It joins the folder's stem
  // series when there is exactly one, or becomes the merged series under the
  // folder's own name when there is none (or several) — instead of every
  // number becoming a standalone title of its own.
  const isNumbered = (e) => /^\d+(?:\.\d+)?$/.test(base(e.name));
  const numbered = sorted.filter(isNumbered);

  if (merged.length === 1 || numbered.length >= 2) {
    const g = merged.length === 1 ? merged[0] : { stem: path.basename(dir), files: [] };
    const have = new Set(g.files);
    for (const e of numbered) {
      if (!have.has(e)) {
        have.add(e);
        g.files.push(e);
      }
    }
    // A same-named format pair (X.epub + X.pdf) never seeds a series, but when
    // one copy already rides along in the merged series the other one belongs
    // there too — not as a stray standalone title next to its own twin.
    const seriesBases = new Set(g.files.map((e) => base(e.name)));
    for (const e of sorted) {
      if (!have.has(e) && seriesBases.has(base(e.name))) {
        have.add(e);
        g.files.push(e);
      }
    }
    const rest = sorted.filter((e) => !have.has(e));
    return [await mergedSeriesAsync(dir, g.stem, g.files, category, subcat), ...(await mapLimit(rest, standalone))];
  }

  return mapLimit(sorted, standalone);
}

/**
 * Series info for a content directory, or null when the directory is a
 * grouping folder (or holds no readable content).
 *
 * A directory is content when scanFolderChaptersAsync finds chapters in it
 * (image subfolders, .cbz files, loose images, a lone book file). Two cases
 * are still treated as groupings and recursed into:
 *  - its image subfolders don't look like chapter names (001, ch02, vol. 3),
 *    i.e. they are series themselves (numbers/1/{Deep-Loop/});
 *  - it mixes loose book/cbz files with subfolders that are not image
 *    chapters (letters/{Berserk/, One-Shot.cbz}) — the subfolder is then
 *    scanned as its own series and the loose files become standalone titles.
 * Folder names listed in config.groupFolders are always groupings.
 */
async function folderTitleAsync(dir, category, subcat) {
  if (config.groupFolders.includes(path.basename(dir))) return null;

  let entries;
  try {
    entries = (await fsp.readdir(dir, { withFileTypes: true })).filter(
      (e) => !e.name.startsWith('.')
    );
  } catch {
    return null;
  }

  // One readdir per subfolder: scanFolderChaptersAsync fills subdirImages and
  // the grouping checks below reuse it.
  const subdirImages = new Map();
  const chapters = await scanFolderChaptersAsync(dir, entries, subdirImages);
  if (!chapters.length) return null;

  const hasImages = (e) => (subdirImages.get(e.name) || []).length > 0;
  const imageSubdirs = entries.filter((e) => e.isDirectory() && hasImages(e));

  // Image subfolders that don't look like chapter names (001, ch02, vol. 3)
  // mean this folder groups series, not chapters — e.g. numbers/1/{Deep-Loop/}
  // is a grouping, not a series named "1" with a chapter called "Deep-Loop".
  if (imageSubdirs.length && !imageSubdirs.some((e) => isChapterName(e.name))) return null;

  // A folder mixing loose book files with subfolders that are NOT image
  // chapters is also a grouping (e.g. letters/{Berserk/, One-Shot.cbz}).
  const nonImageSubdirs = entries.filter((e) => e.isDirectory() && !hasImages(e));
  const hasLooseBooks = entries.some(
    (e) => e.isFile() && (CBZ_EXTS.has(ext(e.name)) || FILE_KINDS[ext(e.name)])
  );
  if (nonImageSubdirs.length && hasLooseBooks) return null;

  const loneBook = chapters.length === 1 && BOOK_KINDS.has(chapters[0].kind);
  const kind = loneBook ? chapters[0].kind : 'folder';
  // A lone book is titled after the book itself: the folder is usually just a
  // shelf label ("PDF", "Documents", a download dump), while the file name is
  // what people search by. A file name that says nothing ("01", "book") falls
  // back to the folder's name.
  const stem = loneBook ? chapters[0].title : '';
  const title =
    loneBook && stem.length >= 3 && !JUNK_STEM.test(stem) ? stem : path.basename(dir);
  return {
    category,
    title,
    fullPath: dir,
    kind: chapters.some((c) => c.kind === 'images' || c.kind === 'cbz') ? 'folder' : kind,
    cover: await folderCoverAsync(dir),
    pageCount: chapters.every((c) => c.pageCount != null)
      ? chapters.reduce((s, c) => s + c.pageCount, 0)
      : null,
    chapters,
    subcat: subcat || null,
  };
}

/**
 * Recursively walk every title below a category directory, yielding them as
 * they are found. Grouping folders are recursed into at any depth; lone
 * book/cbz files found inside them become standalone titles — unless they
 * share a name stem, in which case they merge into one series (see
 * groupLooseFilesAsync). Sibling subfolders are classified in parallel
 * (config.scanConcurrency), so a network mount's latency is paid several
 * times over at once instead of one folder at a time.
 */
async function* iterTitlesAsync(dir, category, subcat) {
  let entries;
  try {
    entries = (await fsp.readdir(dir, { withFileTypes: true })).filter(
      (e) => !e.name.startsWith('.')
    );
  } catch {
    return;
  }

  const loose = [];
  const subdirs = [];
  for (const e of entries) {
    if (e.isFile()) {
      if (CBZ_EXTS.has(ext(e.name)) || FILE_KINDS[ext(e.name)]) loose.push(e);
    } else if (e.isDirectory()) {
      subdirs.push(e);
    }
  }

  const nested = await mapLimit(subdirs, async (e) => {
    const fullPath = path.join(dir, e.name);
    const info = await folderTitleAsync(fullPath, category, subcat);
    if (info) return [info];
    const out = [];
    for await (const i of iterTitlesAsync(
      fullPath,
      category,
      subcat ? `${subcat}/${e.name}` : e.name
    )) {
      out.push(i);
    }
    return out;
  });
  for (const arr of nested) for (const info of arr) yield info;

  // Loose title files: same-named ones merge into a single series.
  for (const info of await groupLooseFilesAsync(dir, loose, category, subcat)) {
    yield info;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How many times the scan re-checks titles it skipped as "still being
// written" before giving up (each re-check waits STABLE_WINDOW_MS first).
const MAX_SETTLE_PASSES = 5;

/**
 * Upsert one title + its chapters. Must run inside a transaction (the batch
 * wrapper or ingestTitle); throws when the title cannot be written. Returns
 * { id, action, newChapters } — summary counters are derived from these so a
 * retried transaction cannot double-count.
 */
function ingestTitleInTx(info, category) {
  const absPath = path.normalize(info.fullPath);
  const dbPath = relPath(absPath);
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
    // missing_at=NULL: the file is on disk again — the title reappears on the
    // shelf with all its progress, marks and metadata intact.
    q.run(
      'UPDATE titles SET title=?, subcat=?, kind=?, cover=?, page_count=?, chapter_count=?, path=?, missing_at=NULL WHERE id=?',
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

  let newChapters = 0;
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
      newChapters++;
    }
  });

  return { id: title.id, action, newChapters };
}

/** Single-title ingest (settle passes, per-title fallback for a failed batch). */
const ingestTitle = (info, category) => transaction(() => ingestTitleInTx(info, category));

const titleEvent = (outcome, info, category) => ({
  type: 'title',
  action: outcome.action,
  id: outcome.id,
  title: info.title,
  category,
  subcat: info.subcat,
  chapterCount: info.chapters.length,
  pageCount: info.pageCount,
  hasCover: !!info.cover,
});

/**
 * Write a batch of titles in ONE transaction (bulk load — far fewer commits
 * and fsyncs than one transaction per title) and turn it into title events.
 * A batch that still cannot be written after the db layer's retries is
 * isolated: its titles are retried one by one, so a single bad title cannot
 * take its batchmates down with it.
 */
function flushBatch(infos, category, summary) {
  if (!infos.length) return [];
  let outcomes;
  try {
    outcomes = transaction(() => infos.map((info) => ingestTitleInTx(info, category)));
  } catch {
    // the db layer already wrote the failing query to error.log
    const events = [];
    for (const info of infos) {
      try {
        const outcome = ingestTitle(info, category);
        summary.titles += outcome.action === 'added' ? 1 : 0;
        summary.chapters += outcome.newChapters;
        events.push(titleEvent(outcome, info, category));
      } catch (err) {
        events.push({ type: 'title-error', title: info.title, category, error: err.message });
      }
    }
    return events;
  }
  const events = [];
  for (let i = 0; i < infos.length; i++) {
    summary.titles += outcomes[i].action === 'added' ? 1 : 0;
    summary.chapters += outcomes[i].newChapters;
    events.push(titleEvent(outcomes[i], infos[i], category));
  }
  return events;
}

/**
 * Re-derive title info for a path the scan skipped as "still being written".
 * The folder or file may have changed (or disappeared) since it was first
 * seen; null means it is no longer a readable title.
 */
async function rederiveSkippedAsync(s) {
  let st;
  try {
    st = await fsp.stat(s.path);
  } catch {
    return null; // gone
  }
  if (st.isDirectory()) {
    const info = await folderTitleAsync(s.path, s.category, s.subcat || '');
    if (info) return info;
    // A merged loose-file series that was skipped while still being written?
    // Regroup the folder and find the series by its title.
    let entries;
    try {
      entries = (await fsp.readdir(s.path, { withFileTypes: true })).filter(
        (e) => !e.name.startsWith('.')
      );
    } catch {
      return null;
    }
    const loose = entries.filter(
      (e) => e.isFile() && (CBZ_EXTS.has(ext(e.name)) || FILE_KINDS[ext(e.name)])
    );
    return (
      (await groupLooseFilesAsync(s.path, loose, s.category, s.subcat || '')).find(
        (i) => i.title === s.title
      ) || null
    );
  }
  const name = path.basename(s.path);
  const e = ext(name);
  if (CBZ_EXTS.has(e) || FILE_KINDS[e]) {
    return {
      ...(await singleFileTitleAsync(path.dirname(s.path), { name })),
      category: s.category,
      subcat: s.subcat || null,
    };
  }
  return null; // no longer a title file
}

/**
 * When a standalone title disappears because its file became a chapter of a
 * surviving (merged) series — what a rescan does after files get grouped by
 * name — carry the users' reading state over: chapter read marks, and the
 * resume position (scaled into the series). Best effort: any problem here is
 * swallowed, a migration must never break the scan.
 */
function migrateProgressFrom(old, category) {
  try {
    const libAbs = path.resolve(config.libraryDir, old.path);
    const variants = [...new Set([old.path, libAbs, relPath(libAbs)])];
    const target = q.get(
      `SELECT c.title_id, c.idx, t.chapter_count
         FROM chapters c JOIN titles t ON t.id = c.title_id
        WHERE t.category = ? AND c.path IN (?, ?, ?) AND t.id != ?
        LIMIT 1`,
      category,
      variants[0],
      variants[1],
      variants[2],
      old.id
    ) ||
      // A collapsed pure-loose-book folder (old path = folder, one chapter =
      // the first file) leaves no title at the folder path any more: the file
      // lives on as a standalone title of its own. Migrate through that.
      (() => {
        for (const oc of q.all('SELECT id, path FROM chapters WHERE title_id = ?', old.id)) {
          const abs = path.resolve(config.libraryDir, oc.path);
          const t = q.get(
            `SELECT id, chapter_count FROM titles
              WHERE category = ? AND path IN (?, ?, ?) AND id != ?
              LIMIT 1`,
            category,
            oc.path,
            abs,
            relPath(abs),
            old.id
          );
          if (t) return { title_id: t.id, idx: 1, chapter_count: t.chapter_count };
        }
        return null;
      })() ||
      // Loose files merged into a series (numbered runs, shared stems): the
      // old standalone's chapter now lives inside another title's chapter
      // list even though no title sits at the file's own path any more.
      (() => {
        for (const oc of q.all('SELECT path FROM chapters WHERE title_id = ?', old.id)) {
          const abs = path.resolve(config.libraryDir, oc.path);
          const row = q.get(
            `SELECT c.title_id, t.chapter_count
               FROM chapters c JOIN titles t ON t.id = c.title_id
              WHERE c.path IN (?, ?, ?) AND c.title_id != ?
              LIMIT 1`,
            category,
            oc.path,
            abs,
            relPath(abs),
            old.id
          );
          if (row) return { title_id: row.title_id, idx: 1, chapter_count: row.chapter_count };
        }
        return null;
      })();
    if (!target) return;

    // map the old title's chapters (and their read marks) onto the new one
    const oldIdToPath = new Map(
      q.all('SELECT id, path FROM chapters WHERE title_id = ?', old.id).map((c) => [c.id, c.path])
    );
    const newChs = q.all('SELECT id, path, idx FROM chapters WHERE title_id = ?', target.title_id);
    const pathToNewId = new Map();
    for (const c of newChs) {
      pathToNewId.set(c.path, c.id);
      pathToNewId.set(path.resolve(config.libraryDir, c.path), c.id);
    }
    const parseRead = (json) => {
      try {
        const arr = JSON.parse(json || '[]');
        return Array.isArray(arr) ? arr.map(Number).filter(Number.isFinite) : [];
      } catch {
        return [];
      }
    };

    for (const p of q.all('SELECT * FROM progress WHERE title_id = ?', old.id)) {
      const cur = q.get(
        'SELECT * FROM progress WHERE user_id = ? AND title_id = ?',
        p.user_id,
        target.title_id
      );

      const mapped = [];
      for (const oid of parseRead(p.chapters_read)) {
        const op = oldIdToPath.get(oid);
        const nid = op != null ? pathToNewId.get(op) : undefined;
        if (nid != null) mapped.push(nid);
      }

      if (cur) {
        // the series already has state for this user: keep its position,
        // only add chapter marks the old title had
        const merged = new Set([...parseRead(cur.chapters_read), ...mapped]);
        const curRead = parseRead(cur.chapters_read);
        if (merged.size !== curRead.length) {
          q.run(
            'UPDATE progress SET chapters_read = ?, updated_at = ? WHERE user_id = ? AND title_id = ?',
            JSON.stringify([...merged]),
            Date.now(),
            p.user_id,
            target.title_id
          );
        }
        continue;
      }

      // resume position: the old chapter maps onto a chapter of the series;
      // its percent scales into the whole-series progress
      let chapterId = null;
      let percent = 0;
      const oldChPath = p.chapter_id != null ? oldIdToPath.get(Number(p.chapter_id)) : null;
      if (oldChPath != null) {
        const nid = pathToNewId.get(oldChPath);
        if (nid != null) {
          chapterId = nid;
          const nc = newChs.find((c) => c.id === nid);
          const total = Math.max(1, target.chapter_count || 1);
          percent = Math.min(100, (((nc.idx - 1) + (p.percent || 0) / 100) / total) * 100);
        }
      }

      q.run(
        `INSERT INTO progress (user_id, title_id, chapter_id, page, percent, location, finished, chapters_read, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        p.user_id,
        target.title_id,
        chapterId,
        p.page,
        percent,
        p.location,
        JSON.stringify(mapped),
        p.updated_at
      );
    }
  } catch {
    // best effort — never break the scan over a migration
  }
}

/**
 * Scan the library root, streaming events while the work happens. Every
 * top-level directory is a category (Books, Comics, Manga, ...). Below a
 * category, folders are recursed into at any depth: folders that hold
 * content are series, folders that hold only other folders are groupings
 * ("letters", "numbers", alphabet folders).
 *
 * The walk is parallel (config.scanConcurrency folders/archives in flight)
 * and cbz page counts come from the zip central directory only — a few KB
 * per archive instead of a full download. Titles are written in batches
 * (config.ingestBatchSize per transaction, bulk load) and yielded as events;
 * `delayMs` optionally pauses between batches. The caller (a worker thread)
 * decides what to do with the events — typically: log them and push them to
 * connected browsers.
 *
 * Titles that are still being written to (a copy/download in progress —
 * something under them changed within config.stableWindowMs) are skipped
 * instead of ingested half-written, and re-checked in "settle passes" after
 * the scan, once things quiet down. Removals are deferred while the library
 * is being reorganised, so a half-finished move can't wipe reading progress.
 *
 * Events:
 *   { type: 'start',    categories: string[] }
 *   { type: 'category', name: string }
 *   { type: 'title',    action: 'added'|'updated', id, title, category,
 *                        subcat, chapterCount, pageCount, hasCover }
 *   { type: 'skipped',  title, category, subcat, path, ageMs }
 *   { type: 'settle',   pass, maxPasses, count, waitMs }
 *   { type: 'gone',     title, category, path }
 *   { type: 'deferred-missing', category, count, ageMs }
 *   { type: 'title-error', title, category, error }
 *   { type: 'missing',  id, title }
 *   { type: 'done',     summary: { categories, titles, chapters, missing,
 *                                  skipped } }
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

  const summary = { categories: 0, titles: 0, chapters: 0, missing: 0, skipped: 0 };
  const skippedTitles = []; // titles still being written — re-checked after the pass
  yield { type: 'start', categories };

  for (const category of categories) {
    yield { type: 'category', name: category };
    const catDir = path.join(root, category);

    // Titles whose files are not on disk — marked missing, never deleted
    const existing = q.all(
      'SELECT id, path, title, missing_at FROM titles WHERE category = ? AND missing_at IS NULL',
      category
    );
    const keepPaths = new Set();

    // Titles found so far, written in batches (bulk load) when the batch is
    // full or the walk ends.
    let batch = [];
    for await (const info of iterTitlesAsync(catDir, category, '')) {
      // Store library-relative paths; keep both forms around so rows written
      // by older versions (absolute paths) still match and are migrated in
      // place instead of being deleted (which would wipe reading progress).
      const absPath = path.normalize(info.fullPath);
      const dbPath = relPath(absPath);
      keepPaths.add(absPath);
      keepPaths.add(dbPath);

      // Still being written to (an active copy/download)? Leave it alone for
      // now — the settle passes below re-check it once things quiet down.
      // Its paths stay in keepPaths so an existing row is not removed either.
      if (config.stableWindowMs > 0) {
        const ageMs = Date.now() - (await newestMtimeAsync(absPath));
        if (ageMs < config.stableWindowMs) {
          skippedTitles.push({
            path: absPath,
            category,
            subcat: info.subcat || null,
            title: info.title,
          });
          yield {
            type: 'skipped',
            title: info.title,
            category,
            subcat: info.subcat || null,
            path: absPath,
            ageMs,
          };
          continue; // nothing written — no pacing pause needed
        }
      }

      batch.push(info);
      if (batch.length >= config.ingestBatchSize) {
        for (const ev of flushBatch(batch, category, summary)) yield ev;
        batch = [];
        // A pause between batches: keeps the parse gentle and gives the site
        // a moment to update before the next batch lands.
        if (delayMs > 0) await sleep(delayMs);
      }
    }
    for (const ev of flushBatch(batch, category, summary)) yield ev;
    batch = [];

    // Removals only when the category directory has been quiet for the
    // stability window: a library that is being reorganised right now must
    // not lose titles (and their reading progress) to a half-finished move.
    // "Removal" marks the row missing — it is never deleted (no-delete rule):
    // the shelf hides it, progress/marks/metadata stay, and a file that
    // returns clears the mark on a later scan. A mount that disappears or
    // comes back empty therefore cannot wipe the library out of the DB.
    const catAgeMs = Date.now() - (await ownMtimeAsync(catDir));
    if (config.stableWindowMs > 0 && catAgeMs < config.stableWindowMs) {
      const doomed = existing.filter((old) => !keepPaths.has(old.path));
      if (doomed.length) {
        yield { type: 'deferred-missing', category, count: doomed.length, ageMs: catAgeMs };
      }
    } else {
      for (const old of existing) {
        if (!keepPaths.has(old.path)) {
          // the file may live on as a chapter of a merged series — carry the
          // reading state over to the series that absorbed it
          migrateProgressFrom(old, category);
          q.run('UPDATE titles SET missing_at=? WHERE id=?', Date.now(), old.id);
          summary.missing++;
          yield { type: 'missing', id: old.id, title: old.title };
        }
      }
    }
    summary.categories++;
  }

  // Titles whose whole category directory disappeared — also deferred while
  // the library root is being reorganised. Marked missing, never deleted.
  const allCats = q.all('SELECT DISTINCT category FROM titles');
  const rootAgeMs = Date.now() - (await ownMtimeAsync(root));
  const rootQuiet = config.stableWindowMs <= 0 || rootAgeMs >= config.stableWindowMs;
  for (const { category } of allCats) {
    if (!categories.includes(category)) {
      if (rootQuiet) {
        const res = q.run(
          'UPDATE titles SET missing_at=? WHERE category=? AND missing_at IS NULL',
          Date.now(),
          category
        );
        summary.missing += res.changes;
      } else {
        const { c } = q.get(
          'SELECT COUNT(*) AS c FROM titles WHERE category = ? AND missing_at IS NULL',
          category
        );
        yield { type: 'deferred-missing', category, count: c, ageMs: rootAgeMs };
      }
    }
  }

  // ---- settle passes --------------------------------------------------------
  // Titles that were still being written when the scan reached them are
  // re-checked after the stability window — up to MAX_SETTLE_PASSES times —
  // so a copy/download finishing shortly after a scan still lands on the
  // shelf without a manual rescan.
  let pending = skippedTitles;
  for (let pass = 1; pass <= MAX_SETTLE_PASSES && pending.length; pass++) {
    yield {
      type: 'settle',
      pass,
      maxPasses: MAX_SETTLE_PASSES,
      count: pending.length,
      waitMs: config.stableWindowMs,
    };
    await sleep(config.stableWindowMs);
    const still = [];
    for (const s of pending) {
      const ageMs = Date.now() - (await newestMtimeAsync(s.path));
      if (ageMs < config.stableWindowMs) {
        yield { type: 'skipped', title: s.title, category: s.category, subcat: s.subcat, path: s.path, ageMs };
        still.push(s);
        continue;
      }
      const info = await rederiveSkippedAsync(s);
      if (!info) {
        // moved, removed, or reorganised into a grouping while we waited
        yield { type: 'gone', title: s.title, category: s.category, path: s.path };
        continue;
      }
      // A title that still cannot be written after the db layer's retries is
      // reported and skipped — one bad title must not end the scan.
      try {
        const outcome = ingestTitle(info, s.category);
        summary.titles += outcome.action === 'added' ? 1 : 0;
        summary.chapters += outcome.newChapters;
        yield titleEvent(outcome, info, s.category);
      } catch (err) {
        // the db layer already wrote the failing query to error.log
        yield { type: 'title-error', title: info.title, category: s.category, error: err.message };
      }
      if (delayMs > 0) await sleep(delayMs);
    }
    pending = still;
  }
  summary.skipped = pending.length; // still being written after all passes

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