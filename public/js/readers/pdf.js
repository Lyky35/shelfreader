import { api } from '../util.js';

let pdfjsLibPromise = null;
function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('/vendor/pdfjs/pdf.mjs').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';
      return mod;
    });
  }
  return pdfjsLibPromise;
}

// ---- zoom: remembered per user, per title ----
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 1.25;

/** PDF reader (pdf.js). Remembers the current page (and position within the
 *  page) per user; zoom level and page fit are remembered per user, per
 *  title — across chapter switches too. Up/down keys scroll with the
 *  browser's own native scrolling (no scripted animation); left/right (and
 *  Space) turn the page. */
export async function start(ctx) {
  const { title, chapters, stage, foot, extra, save } = ctx;
  const chapter = ctx.chapter || chapters[0];

  stage.innerHTML = `
    <div class="pdf-stage" data-scroll tabindex="0">
      <canvas data-canvas></canvas>
    </div>`;
  // The reader bar's extra slot may already hold the chapter selector —
  // insert (and later remove) our controls instead of replacing the slot.
  extra.querySelector('[data-pdfzoom]')?.remove();
  extra.insertAdjacentHTML(
    'afterbegin',
    `<span data-pdfzoom style="display:inline-flex;align-items:center;gap:6px;">
      <button class="btn small" data-zoom-out title="Zoom out">&minus;</button>
      <span class="zoomind" data-zoomind>100%</span>
      <button class="btn small" data-zoom-in title="Zoom in">+</button>
      <select data-fit title="Page fit">
        <option value="width">Fit width</option>
        <option value="height">Fit height</option>
        <option value="page">100%</option>
      </select>
    </span>`
  );
  foot.innerHTML = `
    <button class="btn" data-prev>&larr; Prev</button>
    <div class="pageind">
      Page <input type="number" min="1" data-page-input> / <span data-tot>&ndash;</span>
    </div>
    <button class="btn" data-next>Next &rarr;</button>`;

  const scrollEl = stage.querySelector('[data-scroll]');
  const canvas = stage.querySelector('[data-canvas]');
  const c2d = canvas.getContext('2d');
  const fitEl = extra.querySelector('[data-fit]');
  const zoomInd = extra.querySelector('[data-zoomind]');
  const zoomInBtn = extra.querySelector('[data-zoom-in]');
  const zoomOutBtn = extra.querySelector('[data-zoom-out]');
  const pageInput = foot.querySelector('[data-page-input]');
  const totEl = foot.querySelector('[data-tot]');
  const prevBtn = foot.querySelector('[data-prev]');
  const nextBtn = foot.querySelector('[data-next]');

  const pdfjs = await loadPdfJs();

  ctx.setSub(`${title.category} · PDF`);

  // ---- restore this user's view settings for this title ----
  // Zoom AND page fit follow the user across chapters of the title (the
  // reader restarts on every chapter switch, so both are re-applied here).
  let userName = '';
  try {
    userName = (await api('/api/me')).user?.username || '';
  } catch {
    // not fatal — fall back to a shared key
  }
  const viewKey = `shelfreader.pdfview.${userName || 'anon'}.${title.id}`;
  let zoom = 1;
  let fitMode = 'width';
  try {
    const saved = JSON.parse(localStorage.getItem(viewKey) || '{}');
    const z = parseFloat(saved.zoom);
    if (Number.isFinite(z)) {
      zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    } else {
      // older builds stored the zoom under its own key
      const old = parseFloat(
        localStorage.getItem(`shelfreader.pdfzoom.${userName || 'anon'}.${title.id}`)
      );
      if (Number.isFinite(old)) zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, old));
    }
    if (saved.fit === 'height' || saved.fit === 'page') fitMode = saved.fit;
  } catch {
    // private mode / storage blocked — settings just won't persist
  }
  fitEl.value = fitMode;
  const rememberView = () => {
    try {
      localStorage.setItem(viewKey, JSON.stringify({ zoom, fit: fitEl.value }));
    } catch {
      // ignore
    }
    zoomInd.textContent = `${Math.round(zoom * 100)}%`;
    zoomInBtn.disabled = zoom >= ZOOM_MAX;
    zoomOutBtn.disabled = zoom <= ZOOM_MIN;
  };
  rememberView();

  // The server serves pdfjs-dist's asset directories under /vendor/pdfjs
  // (see server/index.js): build/ at the root, plus wasm/, cmaps/,
  // standard_fonts/ and iccs/ as sub-mounts. Without these URLs pdf.js
  // cannot load the OpenJPEG/JBIG2/qcms wasm decoders or CJK CMaps —
  // scanned PDFs with JPEG2000 pages then render as blank white pages.
  // Every URL must carry a trailing slash (pdf.js concatenates the file
  // name onto it).
  const doc = await pdfjs.getDocument({
    url: `/api/chapter/${chapter.id}/file`,
    cMapUrl: '/vendor/pdfjs/cmaps/',
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    wasmUrl: '/vendor/pdfjs/wasm/',
    iccUrl: '/vendor/pdfjs/iccs/',
  }).promise;
  const numPages = doc.numPages;
  totEl.textContent = String(numPages);
  pageInput.max = String(numPages);

  // neighbour chapters: "Next" on the last page carries on to the next one
  const chIdx = chapters.findIndex((c) => c.id === chapter.id);
  const nextChapter = chIdx >= 0 && chIdx < chapters.length - 1 ? chapters[chIdx + 1] : null;
  const prevChapter = chIdx > 0 ? chapters[chIdx - 1] : null;

  let page = 1;
  let viewFrac = 0; // how far down the current page we've scrolled, 0..1
  let renderTask = null;

  const prog = title.progress;
  // only resume when the saved position belongs to this chapter
  const resumeHere = prog && (chapters.length === 1 || prog.chapter_id === chapter.id);
  if (resumeHere) {
    // location carries the scroll position within the page ("page:5,0.42")
    const m = String(prog.location || '').match(/^page:(\d+)(?:,([\d.]+))?$/);
    if (m) {
      page = Math.min(numPages, Math.max(1, Number(m[1])));
      viewFrac = Math.min(1, Math.max(0, Number(m[2]) || 0));
    } else if (prog.page) {
      page = Math.min(numPages, Math.max(1, prog.page));
    }
  }

  function percent() {
    return ((page - 1 + viewFrac) / numPages) * 100;
  }

  function scrollFrac() {
    const max = scrollEl.scrollHeight - scrollEl.clientHeight;
    return max > 0 ? Math.min(1, Math.max(0, scrollEl.scrollTop / max)) : 0;
  }

  function applyScrollFrac(f) {
    const max = scrollEl.scrollHeight - scrollEl.clientHeight;
    scrollEl.scrollTop = max > 0 ? f * max : 0;
  }

  async function renderPage(n) {
    const pdfPage = await doc.getPage(n);
    const base = pdfPage.getViewport({ scale: 1 });
    const availW = Math.max(200, scrollEl.clientWidth - 24);
    const availH = Math.max(200, scrollEl.clientHeight - 24);
    let fitScale;
    switch (fitEl.value) {
      case 'height':
        fitScale = availH / base.height;
        break;
      case 'page':
        fitScale = 1;
        break;
      default:
        fitScale = availW / base.width;
    }
    const scale = fitScale * zoom;
    const dpr = window.devicePixelRatio || 1;
    const viewport = pdfPage.getViewport({ scale: scale * dpr });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.style.width = `${Math.ceil(viewport.width / dpr)}px`;
    canvas.style.height = `${Math.ceil(viewport.height / dpr)}px`;
    if (renderTask) {
      try {
        renderTask.cancel();
      } catch {
        // ignore
      }
    }
    renderTask = pdfPage.render({ canvasContext: c2d, viewport });
    await renderTask.promise.catch(() => {});
  }

  function persist() {
    save({
      chapter_id: chapter.id,
      page,
      percent: percent(),
      location: `page:${page},${viewFrac.toFixed(3)}`,
    });
  }

  async function show() {
    pageInput.value = String(page);
    prevBtn.disabled = page <= 1 && !prevChapter;
    nextBtn.disabled = page >= numPages && !nextChapter;
    ctx.setProgress(percent());
    await renderPage(page);
    applyScrollFrac(viewFrac); // resume position within the page
    persist();
  }

  /** Re-render the current page keeping the reader's place on the page. */
  async function rerender() {
    const f = scrollFrac();
    await renderPage(page);
    applyScrollFrac(f);
  }

  async function goto(n) {
    const target = Math.min(numPages, Math.max(1, n));
    if (target === page && canvas.width) return;
    page = target;
    viewFrac = 0;
    scrollEl.scrollTop = 0;
    await show();
  }

  /** Page forward — past the last page, carry on into the next chapter. */
  function nextPage() {
    if (page < numPages) return goto(page + 1);
    if (nextChapter) {
      ctx.markChapterRead?.(chapter); // reached the end — this chapter is read
      return ctx.gotoChapter(nextChapter);
    }
  }

  /** Page back — before the first page, fall back into the previous chapter. */
  function prevPage() {
    if (page > 1) return goto(page - 1);
    if (prevChapter) return ctx.gotoChapter(prevChapter);
  }

  prevBtn.onclick = prevPage;
  nextBtn.onclick = nextPage;
  pageInput.onchange = () => goto(Number(pageInput.value) || 1);
  fitEl.onchange = () => {
    rememberView(); // the fit mode is remembered too, per title
    void rerender();
  };

  const setZoom = (z) => {
    zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    rememberView();
    void rerender();
  };
  zoomInBtn.onclick = () => setZoom(zoom * ZOOM_STEP);
  zoomOutBtn.onclick = () => setZoom(zoom / ZOOM_STEP);

  // ---- scroll position feeds progress (zoomed pages can be taller
  //      than the viewport, so "where am I" lives inside the page too) ----
  let scrollTimer = null;
  const onScroll = () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      viewFrac = scrollFrac();
      ctx.setProgress(percent());
      persist();
    }, 350);
  };
  scrollEl.addEventListener('scroll', onScroll);

  const onKey = (e) => {
    if (e.target instanceof Element && e.target.matches('input, select, textarea')) return;
    switch (e.key) {
      case 'ArrowRight':
      case ' ':
      case 'PageDown':
        e.preventDefault();
        nextPage();
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        prevPage();
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        // Scrolling is the browser's job, not ours: the stage is a native
        // scroll container, so the browser's own key scrolling applies. If
        // focus sits on a control, move it to the stage so the native
        // scroll has somewhere to go. Never preventDefault, never animated.
        if (document.activeElement !== scrollEl) scrollEl.focus({ preventScroll: true });
        break;
      }
      case 'Home':
        e.preventDefault();
        goto(1);
        break;
      case 'End':
        e.preventDefault();
        goto(numPages);
        break;
    }
  };
  window.addEventListener('keydown', onKey);

  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(rerender, 200);
  };
  window.addEventListener('resize', onResize);

  await show();
  // Give the stage focus so the browser's native key scrolling works right
  // away (arrow keys scroll the page; left/right/Space still turn it).
  scrollEl.focus({ preventScroll: true });

  return () => {
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    scrollEl.removeEventListener('scroll', onScroll);
    extra.querySelector('[data-pdfzoom]')?.remove();
    clearTimeout(resizeTimer);
    clearTimeout(scrollTimer);
    if (renderTask) {
      try {
        renderTask.cancel();
      } catch {
        // ignore
      }
    }
    doc.destroy?.();
  };
}