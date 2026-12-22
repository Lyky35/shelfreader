#!/usr/bin/env node
/**
 * Generates a small demo library under library/ so Shelfreader can be tried
 * out immediately. Uses ImageMagick (`magick`) and the `zip` CLI.
 *
 * Usage: npm run samples [-- --force]
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'library');
const FORCE = process.argv.includes('--force');

function sh(cmd, opts = {}) {
  execSync(cmd, { stdio: 'pipe', ...opts });
}

function exists(p) {
  return fs.existsSync(p);
}

function done(msg) {
  console.log(`  ✓ ${msg}`);
}
function skip(msg) {
  console.log(`  – ${msg} (exists, use --force to regenerate)`);
}

// ---------- pick a font for page labels ----------
function pickFont() {
  try {
    const out = execSync('magick -list font', { encoding: 'utf8' });
    // `-font` wants the font key (e.g. "Adwaita-Sans"), not the family name.
    const keys = [...new Set([...out.matchAll(/^\s*Font:\s*(.+)$/gm)].map((m) => m[1].trim()))];
    const isIconFont = (f) => /awesome|icon|emoji|symbol|material|glyph|braille|powerline/i.test(f);
    const textFonts = keys.filter((f) => !isIconFont(f));
    const preferred = textFonts.find((f) =>
      /^(dejavu|liberation|noto|freesans|arial|helvetica|ubuntu|roboto|opensans|open-sans|lato|cantarell|adwaita-sans|nimbus)/i.test(
        f
      )
    );
    return preferred || textFonts[0] || null;
  } catch {
    return null;
  }
}

const FONT = pickFont();

// ---------- image pages ----------
const PALETTES = [
  ['#1e3c72', '#2a5298'],
  ['#42275a', '#734b6d'],
  ['#0f2027', '#2c5364'],
  ['#3a1c71', '#d76d77'],
  ['#134e5e', '#71b280'],
  ['#232526', '#414345'],
  ['#5f2c82', '#49a09d'],
  ['#2c3e50', '#bdc3c7'],
];

let fontBroken = false;

function makePage(file, label, i, w = 900, h = 1300) {
  const [a, b] = PALETTES[i % PALETTES.length];
  let cmd = `magick -size ${w}x${h} gradient:${a}-${b}`;
  if (FONT && !fontBroken) {
    cmd += ` -font "${FONT}" -pointsize 64 -fill "rgba(255,255,255,0.92)" -gravity center -annotate +0+0 "${label}"`;
  }
  cmd += ` "${file}"`;
  try {
    sh(cmd);
  } catch {
    // fall back to a plain gradient without text
    fontBroken = true;
    sh(`magick -size ${w}x${h} gradient:${a}-${b} "${file}"`);
  }
}

function makePages(dir, count, labelPrefix) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= count; i++) {
    const name = `page-${String(i).padStart(2, '0')}.png`;
    makePage(path.join(dir, name), `${labelPrefix} — ${i}`, i - 1);
  }
}

function zipDir(dir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (exists(zipPath)) fs.rmSync(zipPath);
  sh(`cd "${dir}" && zip -q -X -9 -r "${zipPath}" .`);
}

// ---------- EPUB ----------
function makeEpub(outPath, title, chapters) {
  const tmp = path.join(LIB, '.tmp-epub-build');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'META-INF'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'OEBPS', 'text'), { recursive: true });

  fs.writeFileSync(path.join(tmp, 'mimetype'), 'application/epub+zip');

  fs.writeFileSync(
    path.join(tmp, 'META-INF', 'container.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );

  const manifestItems = chapters
    .map(
      (_, i) =>
        `    <item id="ch${i + 1}" href="text/ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`
    )
    .join('\n');
  const spineItems = chapters
    .map((_, i) => `    <itemref idref="ch${i + 1}"/>`)
    .join('\n');
  const navItems = chapters
    .map((c, i) => `    <li><a href="text/ch${i + 1}.xhtml">${c.title}</a></li>`)
    .join('\n');

  fs.writeFileSync(
    path.join(tmp, 'OEBPS', 'content.opf'),
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:7b3f2a10-demo-0000-0000-shelfreader</dc:identifier>
    <dc:title>${title}</dc:title>
    <dc:creator>Shelfreader Samples</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="style.css" media-type="text/css"/>
${manifestItems}
  </manifest>
  <spine>
${spineItems}
  </spine>
</package>`
  );

  fs.writeFileSync(
    path.join(tmp, 'OEBPS', 'nav.xhtml'),
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${title}</title></head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>Contents</h1>
    <ol>
${navItems}
    </ol>
  </nav>
</body>
</html>`
  );

  fs.writeFileSync(
    path.join(tmp, 'OEBPS', 'style.css'),
    `body { font-family: Georgia, serif; line-height: 1.6; margin: 5%; }
h1,h2 { font-family: sans-serif; }`
  );

  chapters.forEach((c, i) => {
    const paras = c.paragraphs
      .map((p) => `      <p>${p}</p>`)
      .join('\n');
    fs.writeFileSync(
      path.join(tmp, 'OEBPS', 'text', `ch${i + 1}.xhtml`),
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head><title>${c.title}</title><link rel="stylesheet" type="text/css" href="../style.css"/></head>
<body>
      <h2>${c.title}</h2>
${paras}
</body>
</html>`
    );
  });

  // mimetype must be first and stored uncompressed
  sh(`cd "${tmp}" && zip -q -X -0 "${outPath}" mimetype`);
  sh(`cd "${tmp}" && zip -q -X -9 -r "${outPath}" META-INF OEBPS`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

const LOREM = [
  'The lighthouse keeper wound the lamp’s mechanism slowly, the way his father had taught him, and watched the beam sweep out over the black water.',
  'Somewhere below, the tide moved against the rocks with a sound like pages turning.',
  'She had come to the island to finish something, though she could not yet say what it was.',
  'The map in his pocket had grown soft at the folds, its ink faded to the colour of weak tea.',
  'Every storm arrived with the same promise: that nothing stays fixed, not coastlines, not names, not grief.',
  'In the morning the beach would be littered with bottles and kelp and the occasional message that had never meant to be read.',
  'He counted the years by the ships that passed, and by the ones that did not.',
  'The garden had been her mother’s, and it grew as it pleased: mint in the pathways, roses over the door, ivy on every question mark of a wall.',
  'There is a hour after midnight when the house settles its bones and whispers to itself.',
  'She learned to read the weather in his face before she saw it in the sky.',
  'The library card catalog had drawers of small brass pulls, each one a door into a room of other people’s questions.',
  'He wrote the letter twice: once to send, and once to keep.',
  'By spring the roof would leak in three places, and by summer he would have forgotten two of them.',
  'The cat on the windowsill had the calm authority of someone who owns the place, which, in a sense, she did.',
  'They say the bridge was built by hand, one stone at a time, by people who never saw it finished.',
  'What remains of a story is rarely the plot; it is the voice, and the pause before the answer.',
];

function proseChapter(title, from, count) {
  const paragraphs = [];
  for (let i = 0; i < count; i++) {
    paragraphs.push(LOREM[(from + i) % LOREM.length]);
  }
  return { title, paragraphs };
}

// ---------- main ----------
function main() {
  for (const cat of ['Books', 'Comics', 'Manga', 'Mags']) {
    fs.mkdirSync(path.join(LIB, cat), { recursive: true });
  }
  const tmpPages = path.join(LIB, '.tmp-pages');
  fs.rmSync(tmpPages, { recursive: true, force: true });

  console.log(`Generating demo library in ${LIB}`);
  if (!FONT) console.log('  (no ImageMagick font found — pages will be plain gradients)');

  // --- Books ---
  const books = path.join(LIB, 'Books');

  // 1. EPUB
  const epubPath = path.join(books, 'Example-Novel.epub');
  if (FORCE && exists(epubPath)) fs.rmSync(epubPath);
  if (exists(epubPath)) skip('Books/Example-Novel.epub');
  else {
    makeEpub(epubPath, 'The Lighthouse Keeper', [
      proseChapter('Chapter One', 0, 6),
      proseChapter('Chapter Two', 6, 6),
      proseChapter('Chapter Three', 2, 6),
    ]);
    done('Books/Example-Novel.epub');
  }

  // 2. Multi-page PDF built from generated images
  const pdfDir = path.join(tmpPages, 'pdf');
  const pdfPath = path.join(books, 'Field-Guide.pdf');
  if (FORCE && exists(pdfPath)) fs.rmSync(pdfPath);
  if (exists(pdfPath)) skip('Books/Field-Guide.pdf');
  else {
    makePages(pdfDir, 4, 'Field Guide');
    const files = fs
      .readdirSync(pdfDir)
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => `"${path.join(pdfDir, f)}"`)
      .join(' ');
    sh(`magick ${files} "${pdfPath}"`);
    done('Books/Field-Guide.pdf');
  }

  // 3. Plain text book
  const txtPath = path.join(books, 'Short-Story.txt');
  if (FORCE && exists(txtPath)) fs.rmSync(txtPath);
  if (exists(txtPath)) skip('Books/Short-Story.txt');
  else {
    const text = [
      'THE Lighthouse at the End of the Map',
      '',
      ...LOREM.slice(0, 10).map((p) => `${p}\n`),
      '— The End —',
    ].join('\n');
    fs.writeFileSync(txtPath, text);
    done('Books/Short-Story.txt');
  }

  // 3b. Pure loose-book collection: several books sharing a name stem and no
  //     subfolders. They merge into one series — previously only the first
  //     book was indexed and the rest were silently dropped.
  const collection = path.join(books, 'Sample Collection');
  if (FORCE && exists(collection)) fs.rmSync(collection, { recursive: true, force: true });
  if (exists(collection)) skip('Books/Sample Collection/');
  else {
    fs.mkdirSync(collection, { recursive: true });
    for (const n of ['01', '02', '03']) {
      fs.writeFileSync(
        path.join(collection, `Sample Collection ${n}.txt`),
        [
          `SAMPLE COLLECTION — VOLUME ${n}`,
          '',
          ...LOREM.slice(0, 4).map((p) => `${p}\n`),
        ].join('\n')
      );
    }
    done('Books/Sample Collection/ (3 loose books → one series)');
  }

  // 3c. Single book + stray image: the book wins over an image "Full"
  //     chapter — hundreds of real folders are "book.epub + its cover scan".
  const standaloneBook = path.join(books, 'Sample Standalone Book');
  if (FORCE && exists(standaloneBook)) fs.rmSync(standaloneBook, { recursive: true, force: true });
  if (exists(standaloneBook)) skip('Books/Sample Standalone Book/');
  else {
    fs.mkdirSync(standaloneBook, { recursive: true });
    const dir = path.join(tmpPages, 'standalone-book');
    makePages(dir, 2, 'Standalone Book');
    sh(
      `magick "${path.join(dir, 'page-01.png')}" "${path.join(standaloneBook, 'Sample Standalone Book.pdf')}"`
    );
    makePage(path.join(standaloneBook, 'Sample Standalone Book.jpg'), 'Standalone Book', 1);
    done('Books/Sample Standalone Book/ (book beats stray cover image)');
  }

  // 3c2. Two-chapter PDF series: two loose PDFs sharing a name stem merge
  //     into one series — the fixture for "Next" carrying on into the next
  //     chapter at the end of a PDF.
  const pdfSeries = path.join(books, 'Sample PDF Series');
  if (FORCE && exists(pdfSeries)) fs.rmSync(pdfSeries, { recursive: true, force: true });
  if (exists(pdfSeries)) skip('Books/Sample PDF Series/');
  else {
    fs.mkdirSync(pdfSeries, { recursive: true });
    for (const n of ['01', '02']) {
      const dir = path.join(tmpPages, `pdf-series-${n}`);
      makePages(dir, 2, `Sample PDF Series ${n}`);
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.png'))
        .sort()
        .map((f) => `"${path.join(dir, f)}"`)
        .join(' ');
      sh(`magick ${files} "${path.join(pdfSeries, `Sample PDF Series ${n}.pdf`)}"`);
    }
    done('Books/Sample PDF Series/ (2 loose PDF books → one 2-chapter series)');
  }

  // 3d. Narrow stem folds into the broad one: a "Volume I/II" pair seeds a
  //     narrow stem, but every file belongs to the one "Sample Philosopher"
  //     collection — one series, not a fold-back to standalone titles.
  const philosopher = path.join(books, 'Sample Philosopher');
  if (FORCE && exists(philosopher)) fs.rmSync(philosopher, { recursive: true, force: true });
  if (exists(philosopher)) skip('Books/Sample Philosopher/');
  else {
    fs.mkdirSync(philosopher, { recursive: true });
    const names = [
      'Sample Philosopher - Aesthetics, Volume I [tr. Knox]',
      'Sample Philosopher - Aesthetics, Volume II [tr. Knox]',
      'Sample Philosopher - Ethics [tr. Williams]',
      'Sample Philosopher - Logic [tr. Wallace]',
    ];
    names.forEach((name, i) => {
      fs.writeFileSync(
        path.join(philosopher, `${name}.txt`),
        [`SAMPLE PHILOSOPHER — ${name}`, '', ...LOREM.slice(i, i + 3).map((p) => `${p}\n`)].join(
          '\n'
        )
      );
    });
    done('Books/Sample Philosopher/ (4 books, stems folded into one series)');
  }

  // --- Comics ---
  const comics = path.join(LIB, 'Comics');

  // 4. Single-file CBZ
  const cbz1 = path.join(comics, 'Dawnbreaker-Vol1.cbz');
  if (FORCE && exists(cbz1)) fs.rmSync(cbz1);
  if (exists(cbz1)) skip('Comics/Dawnbreaker-Vol1.cbz');
  else {
    const dir = path.join(tmpPages, 'dawnbreaker');
    makePages(dir, 8, 'Dawnbreaker');
    zipDir(dir, cbz1);
    done('Comics/Dawnbreaker-Vol1.cbz');
  }

  // 5. Folder title with CBZ chapters
  const starfall = path.join(comics, 'Starfall');
  if (FORCE && exists(starfall)) fs.rmSync(starfall, { recursive: true, force: true });
  if (exists(starfall)) skip('Comics/Starfall/');
  else {
    for (const issue of ['Issue-01', 'Issue-02']) {
      const dir = path.join(tmpPages, issue.toLowerCase());
      makePages(dir, 6, `Starfall ${issue}`);
      zipDir(dir, path.join(starfall, `${issue}.cbz`));
    }
    done('Comics/Starfall/ (2 CBZ chapters)');
  }

  // --- Manga ---
  const manga = path.join(LIB, 'Manga');

  // 6. Folder title with image-folder chapters
  const kitsune = path.join(manga, 'Kitsune-Tales');
  if (FORCE && exists(kitsune)) fs.rmSync(kitsune, { recursive: true, force: true });
  if (exists(kitsune)) skip('Manga/Kitsune-Tales/');
  else {
    for (const ch of ['Chapter-001', 'Chapter-002', 'Chapter-003']) {
      makePages(path.join(kitsune, ch), 10, `Kitsune ${ch.replace('Chapter-', 'Ch. ')}`);
    }
    done('Manga/Kitsune-Tales/ (3 image chapters)');
  }

  // 7. Single-file CBZ one-shot
  const oneshot = path.join(manga, 'Sample-OneShot.cbz');
  if (FORCE && exists(oneshot)) fs.rmSync(oneshot);
  if (exists(oneshot)) skip('Manga/Sample-OneShot.cbz');
  else {
    const dir = path.join(tmpPages, 'oneshot');
    makePages(dir, 5, 'One Shot');
    zipDir(dir, oneshot);
    done('Manga/Sample-OneShot.cbz');
  }

  // 8. Loose same-named files merged into one series (the folder also holds
  //    a junk empty subfolder, so it is a grouping — the CBZs still merge)
  const grouped = path.join(manga, 'Sample Grouped');
  if (FORCE && exists(grouped)) fs.rmSync(grouped, { recursive: true, force: true });
  if (exists(grouped)) skip('Manga/Sample Grouped/');
  else {
    for (const n of ['01', '02', '03']) {
      const dir = path.join(tmpPages, `grouped-${n}`);
      makePages(dir, 4, `Grouped ${n}`);
      zipDir(dir, path.join(grouped, `Sample Grouped ${n}.cbz`));
    }
    fs.mkdirSync(path.join(grouped, 'extras'), { recursive: true }); // junk: forces grouping
    done('Manga/Sample Grouped/ (3 CBZs merged into one series)');
  }

  // --- Mags ---
  const mags = path.join(LIB, 'Mags');

  // 8. Single-issue magazine (multi-page PDF)
  const magPdf = path.join(mags, 'Sample-Magazine.pdf');
  if (FORCE && exists(magPdf)) fs.rmSync(magPdf);
  if (exists(magPdf)) skip('Mags/Sample-Magazine.pdf');
  else {
    const dir = path.join(tmpPages, 'magazine');
    makePages(dir, 6, 'Sample Magazine');
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => `"${path.join(dir, f)}"`)
      .join(' ');
    sh(`magick ${files} "${magPdf}"`);
    done('Mags/Sample-Magazine.pdf');
  }

  // --- folder-series covers (nice-looking library) ---
  function makeCover(dir, titleText, i) {
    const coverPath = path.join(dir, 'cover.jpg');
    if (exists(coverPath)) return false;
    const [a, b] = PALETTES[i % PALETTES.length];
    let cmd = `magick -size 1200x1800 gradient:${a}-${b}`;
    if (FONT && !fontBroken) {
      cmd += ` -font "${FONT}" -pointsize 110 -fill "rgba(255,255,255,0.95)" -gravity center -annotate +0-100 "${titleText}"`;
      cmd += ` -pointsize 44 -fill "rgba(255,255,255,0.7)" -annotate +0+500 "a Shelfreader sample"`;
    }
    cmd += ` -quality 88 "${coverPath}"`;
    try {
      sh(cmd);
    } catch {
      fontBroken = true;
      sh(`magick -size 1200x1800 gradient:${a}-${b} -quality 88 "${coverPath}"`);
    }
    return true;
  }

  if (exists(starfall)) {
    if (makeCover(starfall, 'Starfall', 3)) done('Comics/Starfall/cover.jpg');
  }
  if (exists(kitsune)) {
    if (makeCover(kitsune, 'Kitsune Tales', 1)) done('Manga/Kitsune-Tales/cover.jpg');
  }

  fs.rmSync(tmpPages, { recursive: true, force: true });
  console.log('Done. Start the server with `npm start` and open http://localhost:3000');
}

main();