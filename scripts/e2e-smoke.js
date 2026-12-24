#!/usr/bin/env node
/**
 * Headless-browser smoke test for Shelfreader, driven over the Chrome
 * DevTools Protocol (no external dependencies — uses Node's built-in
 * WebSocket client).
 *
 * It registers a user through the UI, visits the dashboard/library, opens
 * the comic, PDF and EPUB readers, turns a page and verifies that the
 * progress was persisted server-side.
 *
 * Requirements:
 *   - Shelfreader already running (npm start)
 *   - a Chromium-based browser on PATH
 *
 * Usage: node scripts/e2e-smoke.js [baseUrl]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';

const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const SHOTS = process.env.E2E_SHOTS || path.join(os.tmpdir(), 'shelfreader-shots');
const PORT = 9333;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function findBin() {
  for (const b of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    try {
      execSync(`command -v ${b}`, { stdio: 'ignore' });
      return b;
    } catch {
      // try next
    }
  }
  throw new Error('No Chromium-based browser found on PATH.');
}

// ---------------------------------------------------------------- CDP client

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) h(msg);
      }
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(handler) {
    this.handlers.push(handler);
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page threw: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }
  async waitFor(expression, { timeout = 20000, desc } = {}) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
      try {
        last = await this.eval(expression);
      } catch {
        last = false;
      }
      if (last === true) return;
      await delay(250);
    }
    throw new Error(`Timed out waiting for: ${desc || expression} (last value: ${JSON.stringify(last)})`);
  }
  async screenshot(name) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, name);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`  📸 ${file}`);
  }
}

// ---------------------------------------------------------------- main

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const bin = findBin();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfreader-e2e-'));

  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--window-size=1280,860',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const problems = [];
  let ws;
  try {
    // wait for the debug endpoint
    let target = null;
    for (let i = 0; i < 60 && !target; i++) {
      await delay(500);
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
        if (res.ok) target = await res.json();
      } catch {
        // not up yet
      }
    }
    if (!target) throw new Error('Could not start Chromium with remote debugging.');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('WebSocket connect failed'));
    });

    const cdp = new CDP(ws);
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        problems.push(`UNCAUGHT: ${d.exception?.description || d.text}`);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = msg.params.args?.map((a) => a.value ?? a.description).join(' ') || 'console.error';
        problems.push(`CONSOLE ERROR: ${text}`);
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });

    console.log(`E2E against ${BASE}`);

    // ---- login page ----
    await cdp.send('Page.navigate', { url: BASE });
    await cdp.waitFor(`document.querySelector('[data-form]') !== null`, { desc: 'login form' });
    await cdp.screenshot('01-login.png');

    // ---- register through the UI ----
    const username = `e2e${Date.now() % 1000000}`;
    await cdp.eval(`document.querySelector('[data-switch]').click()`);
    await cdp.eval(`
      document.querySelector('#username').value = '${username}';
      document.querySelector('#password').value = 'e2e-secret';
      document.querySelector('[data-form]').requestSubmit();
    `);
    await cdp.waitFor(`document.querySelector('.stat-row') !== null`, { desc: 'dashboard' });
    const statCount = await cdp.eval(`document.querySelectorAll('.stat-row .stat').length`);
    if (statCount !== 4) throw new Error(`Expected 4 stat cards, got ${statCount}`);
    await cdp.screenshot('02-dashboard.png');
    console.log(`  ✓ registered ${username}, dashboard rendered`);

    // ---- the startup scan runs in the background; wait for it ----
    await cdp.waitFor(
      `fetch('/api/status').then((r) => r.json()).then((s) => !s.scanning)`,
      { timeout: 120000, desc: 'background scan to finish' }
    );
    console.log('  ✓ background scan finished');

    // ---- library ----
    await cdp.eval(`location.hash = '#/library'`);
    await cdp.waitFor(`document.querySelectorAll('.card-grid .card').length >= 7`, {
      desc: 'library cards',
    });
    await cdp.waitFor(
      `[...document.querySelectorAll('.cover img')].some(i => i.complete && i.naturalWidth > 0)`,
      { desc: 'a cover image to load' }
    );
    await cdp.screenshot('03-library.png');
    console.log('  ✓ library rendered with covers');

    // ---- title detail page (cards link here now) ----
    await cdp.eval(`document.querySelector('.card-grid .card').click()`);
    await cdp.waitFor(`document.querySelector('.title-detail .td-info h1') !== null`, {
      desc: 'title detail page',
    });
    const detail = await cdp.eval(`({
      h1: document.querySelector('.td-info h1').textContent,
      hasFetch: !!document.querySelector('[data-fetchmeta]'),
      hasRead: !!document.querySelector('.td-actions a.btn.primary'),
      chapters: document.querySelectorAll('.td-chapters li').length,
    })`);
    if (!detail.hasFetch || !detail.hasRead) {
      throw new Error('title detail page is missing its action buttons');
    }
    await cdp.screenshot('03b-title-detail.png');
    console.log(
      `  ✓ title detail: "${detail.h1}"${detail.chapters ? `, ${detail.chapters} chapters listed` : ''}`
    );

    // ---- comic reader (Kitsune-Tales) ----
    const ids = await cdp.eval(
      `(async () => (await (await fetch('/api/library')).json()).titles.reduce((m, t) => (m[t.title] = t.id, m), {}))()`
    );
    const comicId = ids['Kitsune-Tales'];
    if (!comicId) throw new Error('Kitsune-Tales not found in library');
    await cdp.eval(`location.hash = '#/read/${comicId}'`);
    await cdp.waitFor(`document.querySelector('.comic-img') !== null`, { desc: 'comic reader' });
    await cdp.waitFor(`
      (() => { const i = document.querySelector('.comic-img'); return i && i.complete && i.naturalWidth > 0; })()
    `, { desc: 'first page image loaded' });
    await cdp.screenshot('04-comic-reader.png');

    // turn a page with the keyboard and verify progress is persisted
    const before = await cdp.eval(`Number(document.querySelector('[data-cur]').textContent)`);
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await cdp.waitFor(
      `Number(document.querySelector('[data-cur]').textContent) === ${before + 1}`,
      { desc: 'page advance' }
    );
    await delay(900); // let the debounced save land
    const savedPage = await cdp.eval(
      `(async () => (await (await fetch('/api/title/${comicId}')).json()).title.progress.page)()`
    );
    if (savedPage !== before + 1) {
      throw new Error(`Progress not persisted: expected page ${before + 1}, server says ${savedPage}`);
    }
    console.log(`  ✓ comic reader: page ${before} → ${before + 1}, progress persisted`);

    // jump to the next chapter via the selector
    await cdp.eval(`
      (() => {
        const sel = document.querySelector('.reader-extra select');
        sel.value = '2';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()
    `);
    await cdp.waitFor(`
      document.querySelector('[data-cur]').textContent === '1' &&
      document.querySelector('.reader-sub').textContent.includes('Chapter 2')
    `, { desc: 'chapter switch' });
    console.log('  ✓ chapter switching works');

    // ---- read marks: per chapter + whole title (API level) ----
    await cdp.eval(`(async () => {
      const j = async (url) => (await fetch(url)).json();
      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      let d = await j('/api/title/${comicId}');
      const cid = d.chapters[0].id;
      if (d.chapters[0].read) throw new Error('chapter unexpectedly read at start');
      await post('/api/title/${comicId}/chapters/' + cid + '/read', { read: true });
      d = await j('/api/title/${comicId}');
      if (!d.chapters[0].read || d.chapters[1]?.read) throw new Error('chapter read mark not applied');
      if (!d.title.progress.chapters_read.includes(cid)) throw new Error('chapters_read missing id');
      await post('/api/title/${comicId}/chapters/' + cid + '/read', { read: false });
      d = await j('/api/title/${comicId}');
      if (d.chapters[0].read) throw new Error('chapter unmark failed');
      await post('/api/title/${comicId}/finish');
      d = await j('/api/title/${comicId}');
      if (!d.title.progress.finished || d.title.progress.percent !== 100) throw new Error('finish failed');
      if (!d.chapters.every((c) => c.read)) throw new Error('finish did not mark all chapters read');
      await post('/api/title/${comicId}/reset');
      d = await j('/api/title/${comicId}');
      if (d.title.progress) throw new Error('mark-as-unread (reset) failed');
    })()`);
    console.log('  ✓ read marks: chapter toggle, finish marks all, unread clears');

    // the detail page's chapter toggle reflects the same state
    await cdp.eval(`location.hash = '#/title/${comicId}'`);
    await cdp.waitFor(`document.querySelector('[data-chread]') !== null`, { desc: 'title detail' });
    await cdp.eval(`document.querySelector('[data-chread]').click()`);
    await cdp.waitFor(
      `document.querySelector('[data-chread]').classList.contains('on')`,
      { desc: 'chapter read toggle in UI' }
    );
    console.log('  ✓ detail page chapter toggle works');

    // ---- personal marks: favorite + read later (UI toggles, filters, unmark) ----
    await cdp.waitFor(`document.querySelector('[data-markfav]') !== null`, { desc: 'mark buttons' });
    await cdp.eval(`document.querySelector('[data-markfav]').click()`);
    await cdp.waitFor(
      `document.querySelector('[data-markfav]').textContent.includes('Favorited')`,
      { desc: 'favorite toggles in UI' }
    );
    await cdp.eval(`document.querySelector('[data-marklater]').click()`);
    await cdp.waitFor(
      `document.querySelector('[data-marklater]').textContent.includes('In read-later')`,
      { desc: 'read-later toggles in UI' }
    );
    console.log('  ✓ detail page: favorite and read-later buttons toggle');

    await cdp.eval(`(async () => {
      const j = async (url) => (await fetch(url)).json();
      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      let d = await j('/api/title/${comicId}');
      if (!d.title.marks.favorite || !d.title.marks.later) throw new Error('marks not persisted');
      let lib = await j('/api/library?mark=favorite&limit=200');
      if (!lib.titles.some((x) => x.id === ${comicId})) throw new Error('favorite filter missed the title');
      lib = await j('/api/library?mark=later&limit=200');
      if (!lib.titles.some((x) => x.id === ${comicId})) throw new Error('read-later filter missed the title');
      await post('/api/title/${comicId}/mark', { kind: 'favorite', on: false });
      await post('/api/title/${comicId}/mark', { kind: 'later', on: false });
      d = await j('/api/title/${comicId}');
      if (d.title.marks.favorite || d.title.marks.later) throw new Error('unmark failed');
      const bad = await fetch('/api/title/${comicId}/mark', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'nope' }),
      });
      if (bad.status !== 400) throw new Error('invalid mark kind accepted');
    })()`);
    console.log('  ✓ marks: filters see them, unmark clears, invalid kind rejected');

    // ---- clicking a chapter in the list opens the reader at that chapter ----
    await cdp.waitFor(`document.querySelectorAll('.td-chapters .ch-link').length > 1`, {
      desc: 'chapter list with links',
    });
    await cdp.eval(`document.querySelectorAll('.td-chapters .ch-link')[1].click()`);
    await cdp.waitFor(`document.querySelector('.comic-img') !== null`, {
      desc: 'reader opened from chapter link',
    });
    await cdp.waitFor(
      `(() => { const s = document.querySelector('select[title="Chapter"]'); return s && s.value === '2'; })()`,
      { desc: 'opened at the clicked chapter' }
    );
    console.log('  ✓ chapter list: clicking a chapter opens the reader at it');

    // ---- loose same-named files merge into one series ----
    const merged = await cdp.eval(`(async () => {
      const lib = await (await fetch('/api/library')).json();
      const series = lib.titles.find((t) => t.title === 'Sample Grouped');
      const strays = lib.titles.filter((t) => /^Sample Grouped \\d/.test(t.title));
      return { series: series || null, strays: strays.length };
    })()`);
    if (!merged.series) throw new Error('merged series "Sample Grouped" not found');
    if (merged.series.chapter_count !== 3)
      throw new Error(`merged series has ${merged.series.chapter_count} chapters, expected 3`);
    if (merged.strays !== 0) throw new Error(`${merged.strays} stray standalone titles left`);
    console.log('  ✓ same-named loose files grouped into one series');

    // ---- pure loose-book folder: collection merges, fold works, book beats image ----
    const books = await cdp.eval(`(async () => {
      const lib = await (await fetch('/api/library')).json();
      const find = (t) => lib.titles.find((x) => x.title === t) || null;
      const collection = find('Sample Collection');
      const philosopher = find('Sample Philosopher');
      const standalone = find('Sample Standalone Book');
      return {
        collection: collection && { ch: collection.chapter_count, kind: collection.kind },
        phil: philosopher && { ch: philosopher.chapter_count, kind: philosopher.kind },
        standalone: standalone && { ch: standalone.chapter_count, kind: standalone.kind },
      };
    })()`);
    if (!books.collection || books.collection.ch !== 3)
      throw new Error(
        `loose-book collection not merged into one 3-chapter series: ${JSON.stringify(books.collection)}`
      );
    if (!books.phil || books.phil.ch !== 4)
      throw new Error(
        `narrow stem not folded into the broad series (expected 4 chapters): ${JSON.stringify(books.phil)}`
      );
    if (!books.standalone || books.standalone.kind !== 'pdf' || books.standalone.ch !== 1)
      throw new Error(
        `single book lost to its stray cover image: ${JSON.stringify(books.standalone)}`
      );
    console.log('  ✓ loose-book folders: collection merged, stems folded, book beats cover');

    // ---- PDF reader ----
    await cdp.eval(`location.hash = '#/read/${ids['Field-Guide']}'`);
    await cdp.waitFor(`document.querySelector('.pdf-stage canvas') !== null`, { desc: 'pdf canvas' });
    // the canvas exists (and has its default 300px width) before pdf.js has
    // parsed the document — wait for the real page count instead
    await cdp.waitFor(
      `(() => { const t = document.querySelector('[data-tot]'); return t && /^[0-9]+$/.test(t.textContent); })()`,
      { desc: 'pdf page count' }
    );
    await cdp.waitFor(
      `(() => { const c = document.querySelector('.pdf-stage canvas'); return c && c.width > 100 && c.height > 100; })()`,
      { desc: 'pdf page rendered' }
    );
    const pdfTotal = await cdp.eval(`document.querySelector('[data-tot]').textContent`);
    if (pdfTotal !== '4') throw new Error(`Expected 4 PDF pages, got ${pdfTotal}`);
    await cdp.screenshot('05-pdf-reader.png');
    console.log('  ✓ pdf reader rendered (4 pages)');

    // ---- PDF reader: Next on the last page carries into the next chapter ----
    await cdp.eval(`location.hash = '#/read/${ids['Sample PDF Series']}'`);
    await cdp.waitFor(`document.querySelector('.pdf-stage canvas') !== null`, {
      desc: 'pdf series canvas',
    });
    await cdp.waitFor(
      `(() => { const t = document.querySelector('[data-tot]'); return t && /^[0-9]+$/.test(t.textContent); })()`,
      { desc: 'pdf series page count' }
    );
    await cdp.waitFor(
      `(() => { const c = document.querySelector('.pdf-stage canvas'); return c && c.width > 100 && c.height > 100; })()`,
      { desc: 'pdf series page rendered' }
    );
    const seriesPages = await cdp.eval(`document.querySelector('[data-tot]').textContent`);
    if (seriesPages !== '2') throw new Error(`Expected 2 pages per chapter, got ${seriesPages}`);
    const seriesChapters = await cdp.eval(
      `document.querySelector('select[title="Chapter"]')?.options.length || 0`
    );
    if (seriesChapters !== 2)
      throw new Error(`Expected a 2-chapter PDF series, got ${seriesChapters} chapters`);
    // page 1 → page 2 …
    await cdp.eval(`document.querySelector('[data-next]').click()`);
    await cdp.waitFor(`document.querySelector('[data-page-input]').value === '2'`, {
      desc: 'pdf series on page 2',
    });
    // … and one more "Next" lands on the next chapter, at its first page
    await cdp.eval(`document.querySelector('[data-next]').click()`);
    await cdp.waitFor(
      `(() => {
         const s = document.querySelector('select[title="Chapter"]');
         const p = document.querySelector('[data-page-input]');
         return s && s.value === '2' && p && p.value === '1';
       })()`,
      { desc: 'carry over into the next chapter' }
    );
    console.log('  ✓ pdf reader: Next on the last page carries into the next chapter');

    // ---- finishing a chapter (carrying over) marks it read automatically ----
    await delay(600); // let the read-mark POST + progress save settle
    const ch1State = await cdp.eval(
      `(async () => { const d = await (await fetch('/api/title/${ids['Sample PDF Series']}')).json(); return d.chapters[0].read; })()`
    );
    if (ch1State !== true)
      throw new Error('chapter 1 was not auto-marked read after carrying over');
    const ch1Tick = await cdp.eval(
      `(() => { const s = document.querySelector('select[title="Chapter"]'); return s?.options[0]?.textContent.startsWith('✓'); })()`
    );
    if (ch1Tick !== true) throw new Error('chapter 1 lacks its ✓ in the chapter dropdown');
    console.log('  ✓ finishing a chapter marks it read automatically');

    // ---- resume: reopening a title lands on the saved chapter, not chapter 1 ----
    await cdp.eval(`location.hash = '#/library'`);
    await delay(700);
    await cdp.eval(`location.hash = '#/read/${ids['Sample PDF Series']}'`);
    await cdp.waitFor(`document.querySelector('.pdf-stage canvas') !== null`, {
      desc: 'pdf reopened',
    });
    await cdp.waitFor(
      `(() => { const t = document.querySelector('[data-tot]'); return t && /^[0-9]+$/.test(t.textContent); })()`,
      { desc: 'pdf page count on reopen' }
    );
    const resumedCh = await cdp.eval(`document.querySelector('select[title="Chapter"]')?.value`);
    if (resumedCh !== '2') throw new Error(`resume reopened at chapter ${resumedCh}, expected 2`);
    console.log('  ✓ resume reopens at the chapter you left off');

    // ---- EPUB reader ----
    await cdp.eval(`location.hash = '#/read/${ids['Example-Novel']}'`);
    await cdp.waitFor(`document.querySelector('.epub-stage iframe') !== null`, { desc: 'epub iframe' });
    await delay(1500); // let epub.js lay out + generate locations
    await cdp.screenshot('06-epub-reader.png');
    const epubPct = await cdp.eval(`document.querySelector('[data-loc]').textContent`);
    if (!/%$/.test(epubPct)) throw new Error(`EPUB percentage not shown: "${epubPct}"`);
    console.log(`  ✓ epub reader rendered (${epubPct})`);

    // ---- TXT reader ----
    await cdp.eval(`location.hash = '#/read/${ids['Short-Story']}'`);
    await cdp.waitFor(
      `document.querySelector('.txt-view')?.textContent.includes('Lighthouse')`,
      { desc: 'txt content' }
    );
    await cdp.screenshot('07-txt-reader.png');
    console.log('  ✓ txt reader rendered');

    // ---- dashboard reflects progress ----
    await cdp.eval(`location.hash = '#/'`);
    await cdp.waitFor(
      `document.body.textContent.includes('Continue reading')`,
      { desc: 'continue-reading section' }
    );
    await cdp.screenshot('08-dashboard-progress.png');
    console.log('  ✓ dashboard shows continue-reading');

    // ---- dashboard lists: favorites + read later sections ----
    await cdp.eval(`(async () => {
      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      await post('/api/title/${comicId}/mark', { kind: 'favorite', on: true });
      await post('/api/title/${comicId}/mark', { kind: 'later', on: true });
    })()`);
    // the hash may already be '#/' from the previous step, and re-assigning the
    // same hash fires no hashchange — bounce through the library so the
    // dashboard re-renders with the marks in place
    await cdp.eval(`location.hash = '#/library'`);
    await cdp.waitFor(`document.querySelector('[data-genre]') !== null`, { desc: 'library view' });
    await cdp.waitFor(
      `document.querySelector('[data-refetchmanga]') !== null`,
      { desc: 'manga re-fetch button in the library toolbar' }
    );
    // Favorites / Read later live inside the genres dropdown now
    await cdp.waitFor(
      `(() => { const vs = [...document.querySelector('[data-genre]').options].map((o) => o.value); return vs.includes('mark:favorite') && vs.includes('mark:later'); })()`,
      { desc: 'mark options inside the genres dropdown' }
    );
    await cdp.eval(`(() => { const g = document.querySelector('[data-genre]'); g.value = 'mark:favorite'; g.dispatchEvent(new Event('change')); })()`);
    await cdp.waitFor(
      `document.querySelectorAll('.card-grid a.card').length === 1 && !!document.querySelector('.card-grid a.card[href="#/title/${comicId}"]')`,
      { desc: 'favorites-only filter via the genres dropdown' }
    );
    console.log('  ✓ library: Favorites filter inside genres dropdown shows only favorites');
    await cdp.eval(`location.hash = '#/'`);
    await cdp.waitFor(
      `[...document.querySelectorAll('.block h2')].some((h) => h.textContent.includes('Favorites'))`,
      { desc: 'dashboard favorites section' }
    );
    await cdp.waitFor(
      `document.body.textContent.includes('Read later')`,
      { desc: 'dashboard read-later section' }
    );
    await cdp.screenshot('09-dashboard-marks.png');
    console.log('  ✓ dashboard lists favorites and read-later');
    await cdp.eval(`(async () => {
      const post = (url, body) => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      await post('/api/title/${comicId}/mark', { kind: 'favorite', on: false });
      await post('/api/title/${comicId}/mark', { kind: 'later', on: false });
    })()`);

    console.log('\nE2E PASSED ✅');
    if (problems.length) {
      console.log(`\n${problems.length} page problem(s) observed:`);
      for (const p of [...new Set(problems)]) console.log(`  - ${p}`);
    }
  } catch (err) {
    console.error(`\nE2E FAILED ❌\n  ${err.message}`);
    if (problems.length) {
      console.log('Page problems:');
      for (const p of [...new Set(problems)]) console.log(`  - ${p}`);
    }
    process.exitCode = 1;
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    proc.kill('SIGKILL');
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

main();