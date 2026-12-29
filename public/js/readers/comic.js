import { api, esc } from '../util.js';

/**
  Page-by-page reader for image-folder chapters and CBZ archives
  (comics & manga). Remembers chapter + page per user.

  Zoom: the page fits the viewport at 100% (as before); zooming in scales
  the page up and the viewport scrolls. Controls: the −/+ buttons in the
  reader bar, Ctrl/Cmd+wheel, and pinch. The zoom level is remembered per
  user, per title — across chapter switches too (same pattern as the PDF
  reader).
*/

// ---- zoom: remembered per user, per title ----
// Deeper ceiling than the PDF reader's (4x): an <img> has no canvas pixel
// limits, and vertical webtoon strips are height-constrained by the fit, so
// reaching a readable width needs more headroom.
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 8;
const ZOOM_STEP = 1.25;

export async function start(ctx) {
  const { title, chapters, stage, foot, extra, save } = ctx;

  stage.innerHTML = `
    <div class="comic-wrap" data-wrap>
      <div class="comic-viewport" data-viewport tabindex="0">
        <img class="comic-img" alt="" draggable="false" data-img>
        <div class="comic-loading" data-loading hidden>Loading&hellip;</div>
      </div>
      <div class="comic-zone left" title="Previous page"></div>
      <div class="comic-zone right" title="Next page"></div>
    </div>`;

  foot.innerHTML = `
    <button class="btn" data-prev>&larr; Prev</button>
    <div class="pageind"><span data-cur>&ndash;</span> / <span data-tot>&ndash;</span></div>
    <button class="btn" data-next>Next &rarr;</button>`;

  const img = stage.querySelector('[data-img]');
  const loading = stage.querySelector('[data-loading]');
  const viewport = stage.querySelector('[data-viewport]');
  const curEl = foot.querySelector('[data-cur]');
  const totEl = foot.querySelector('[data-tot]');
  const prevBtn = foot.querySelector('[data-prev]');
  const nextBtn = foot.querySelector('[data-next]');

  // ---- zoom controls (the reader bar's extra slot may already hold the
  //      chapter selector — insert, and later remove, ours beside it) ----
  extra.querySelector('[data-comiczoom]')?.remove();
  extra.insertAdjacentHTML(
    'afterbegin',
    `<span data-comiczoom style="display:inline-flex;align-items:center;gap:6px;">
      <button class="btn small" data-zoom-out title="Zoom out">&minus;</button>
      <span class="zoomind" data-zoomind>100%</span>
      <button class="btn small" data-zoom-in title="Zoom in">+</button>
    </span>`
  );
  const zoomInd = extra.querySelector('[data-zoomind]');
  const zoomInBtn = extra.querySelector('[data-zoom-in]');
  const zoomOutBtn = extra.querySelector('[data-zoom-out]');

  let chIdx = 0;
  let page = 1;
  let zoom = 1; // 1 = fit the viewport; >1 scales the page up

  // ---- restore this user's zoom for this title ----
  let userName = '';
  try {
    userName = (await api('/api/me')).user?.username || '';
  } catch {
    // not fatal — fall back to a shared key
  }
  const viewKey = `shelfreader.comicview.${userName || 'anon'}.${title.id}`;
  try {
    const z = parseFloat(JSON.parse(localStorage.getItem(viewKey) || '{}').zoom);
    if (Number.isFinite(z)) zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  } catch {
    // private mode / storage blocked — zoom just won't persist
  }

  function paintZoomState() {
    zoomInd.textContent = `${Math.round(zoom * 100)}%`;
    zoomInBtn.disabled = zoom >= ZOOM_MAX;
    zoomOutBtn.disabled = zoom <= ZOOM_MIN;
  }
  function rememberZoom() {
    try {
      localStorage.setItem(viewKey, JSON.stringify({ zoom }));
    } catch {
      // ignore
    }
    paintZoomState();
  }
  paintZoomState();

  /**
    Scale the current page around its contain-fit size. At zoom 1 the CSS
    fit (max-width/max-height + object-fit) applies, exactly as before;
    beyond that the page gets an explicit size and the viewport scrolls.
    Every page can have different dimensions, so the fit is recomputed
    from the loaded image's natural size.
  */
  function applyZoom() {
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (!nw || !nh) return;
    if (zoom === 1) {
      img.style.width = '';
      img.style.height = '';
      img.style.maxWidth = '';
      img.style.maxHeight = '';
      return;
    }
    const vw = Math.max(100, viewport.clientWidth);
    const vh = Math.max(100, viewport.clientHeight);
    const fit = Math.min(vw / nw, vh / nh);
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
    img.style.width = `${Math.round(nw * fit * zoom)}px`;
    img.style.height = `${Math.round(nh * fit * zoom)}px`;
  }

  function zoomFrac() {
    const max = viewport.scrollHeight - viewport.clientHeight;
    return max > 0 ? Math.min(1, Math.max(0, viewport.scrollTop / max)) : 0;
  }
  function applyZoomFrac(f) {
    const max = viewport.scrollHeight - viewport.clientHeight;
    viewport.scrollTop = max > 0 ? f * max : 0;
  }

  /** Change the zoom, keeping the reader's place on the page. */
  function setZoom(z, persist = true) {
    const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
    if (next === zoom) return;
    const f = zoomFrac();
    zoom = next;
    if (persist) rememberZoom();
    else paintZoomState();
    applyZoom();
    applyZoomFrac(f);
  }

  zoomInBtn.onclick = () => setZoom(zoom * ZOOM_STEP);
  zoomOutBtn.onclick = () => setZoom(zoom / ZOOM_STEP);

  // Ctrl/Cmd + wheel zooms; a plain wheel scrolls the page natively.
  const onWheel = (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP));
  };
  viewport.addEventListener('wheel', onWheel, { passive: false });

  function overallPercent() {
    const counts = chapters.map((c) => c.page_count);
    if (counts.length && counts.every((n) => Number.isInteger(n) && n > 0)) {
      const before = counts.slice(0, chIdx).reduce((a, b) => a + b, 0);
      const total = counts.reduce((a, b) => a + b, 0);
      return Math.min(100, ((before + page) / total) * 100);
    }
    const len = chapter().page_count || 1;
    return Math.min(100, ((chIdx + page / len) / chapters.length) * 100);
  }

  const chapter = () => chapters[chIdx];

  function updateSub() {
    const c = chapter();
    if (chapters.length > 1) {
      ctx.setSub(`${title.category} · Chapter ${chIdx + 1} of ${chapters.length}: ${c.title}`);
    } else {
      ctx.setSub(`${title.category} · ${c.page_count || '?'} pages`);
    }
  }

  function show() {
    const c = chapter();
    const max = c.page_count || 1;
    loading.hidden = false;
    viewport.scrollTop = 0; // a new page starts at the top
    img.src = `/api/chapter/${c.id}/page/${page}`;
    if (img.complete && img.naturalWidth > 0) {
      // cached — apply the zoom to the new page's dimensions right away
      loading.hidden = true;
      applyZoom();
    }
    curEl.textContent = String(page);
    totEl.textContent = c.page_count ? String(c.page_count) : '?';
    prevBtn.disabled = page <= 1 && chIdx <= 0;
    nextBtn.disabled = page >= max && chIdx >= chapters.length - 1;
    const pct = overallPercent();
    ctx.setProgress(pct);
    updateSub();
    save({ chapter_id: c.id, page, percent: pct, location: null });
    // preload neighbours
    const preload = (n) => {
      if (n >= 1 && n <= max && n !== page) {
        const i = new Image();
        i.src = `/api/chapter/${c.id}/page/${n}`;
      }
    };
    preload(page + 1);
    preload(page - 1);
  }

  img.onload = () => {
    loading.hidden = true;
    applyZoom();
  };
  img.onerror = () => {
    loading.textContent = 'Could not load this page.';
    loading.hidden = false;
  };

  function goto(delta) {
    const c = chapter();
    const max = c.page_count || 1;
    if (page + delta < 1) {
      if (chIdx > 0) {
        chIdx -= 1;
        page = 1;
        if (ctx.chapterSelect) ctx.chapterSelect.value = String(chIdx + 1); ctx.syncChapterUI?.();
        show();
      }
      return;
    }
    if (page + delta > max) {
      if (chIdx < chapters.length - 1) {
        ctx.markChapterRead?.(chapter()); // reached the end — chapter is read
        chIdx += 1;
        page = 1;
        if (ctx.chapterSelect) ctx.chapterSelect.value = String(chIdx + 1); ctx.syncChapterUI?.();
        show();
      } else {
        ctx.toast('That’s the end — mark it finished? ✓');
      }
      return;
    }
    page += delta;
    show();
  }

  function gotoChapter(idx, atPage = 1) {
    chIdx = Math.max(0, Math.min(chapters.length - 1, idx));
    const max = chapter().page_count || 1;
    page = Math.max(1, Math.min(max, atPage));
    if (ctx.chapterSelect) ctx.chapterSelect.value = String(chIdx + 1); ctx.syncChapterUI?.();
    show();
  }

  prevBtn.onclick = () => goto(-1);
  nextBtn.onclick = () => goto(1);
  stage.querySelector('.comic-zone.left').onclick = () => goto(-1);
  stage.querySelector('.comic-zone.right').onclick = () => goto(1);

  if (ctx.chapterSelect) {
    ctx.chapterSelect.onchange = () => gotoChapter(Number(ctx.chapterSelect.value) - 1);
  }

  // keyboard — mirrors the PDF reader: left/right/space/PageUp/PageDown
  // turn the page; up/down scroll natively (the viewport is a focusable
  // scroll container); Home/End jump to the ends of the chapter.
  const onKey = (e) => {
    if (e.target instanceof Element && e.target.matches('input, select, textarea')) return;
    switch (e.key) {
      case 'ArrowRight':
      case ' ':
      case 'PageDown':
        e.preventDefault();
        goto(1);
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        goto(-1);
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        // Scrolling is the browser's job, not ours: the viewport is a native
        // scroll container, so the browser's own key scrolling applies. If
        // focus sits on a control, move it to the viewport so the native
        // scroll has somewhere to go. Never preventDefault, never animated.
        if (document.activeElement !== viewport) viewport.focus({ preventScroll: true });
        break;
      }
      case 'Home':
        e.preventDefault();
        gotoChapter(chIdx, 1);
        break;
      case 'End':
        e.preventDefault();
        gotoChapter(chIdx, chapter().page_count || 1);
        break;
    }
  };
  window.addEventListener('keydown', onKey);

  // touch: one finger swipes between pages, two fingers pinch-zoom
  let touchX = null;
  let pinchDist = null;
  let pinchZoom = 1;
  const pinchDistance = (e) =>
    Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
  const onTouchStart = (e) => {
    if (e.touches.length === 1) {
      touchX = e.touches[0].clientX;
      pinchDist = null;
    } else if (e.touches.length === 2) {
      touchX = null;
      pinchDist = pinchDistance(e);
      pinchZoom = zoom;
    }
  };
  const onTouchMove = (e) => {
    if (pinchDist == null || e.touches.length !== 2) return;
    e.preventDefault(); // stop the browser's own page zoom
    const d = pinchDistance(e);
    if (d <= 0 || pinchDist <= 0) return;
    const f = zoomFrac();
    zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, pinchZoom * (d / pinchDist)));
    applyZoom();
    applyZoomFrac(f);
    paintZoomState();
  };
  const onTouchEnd = (e) => {
    if (pinchDist != null) {
      pinchDist = null;
      rememberZoom();
      return;
    }
    if (touchX == null || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 60) goto(dx < 0 ? 1 : -1);
  };
  viewport.addEventListener('touchstart', onTouchStart, { passive: true });
  viewport.addEventListener('touchmove', onTouchMove, { passive: false });
  viewport.addEventListener('touchend', onTouchEnd, { passive: true });

  // re-fit on window resize, keeping the reader's place on the page
  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const f = zoomFrac();
      applyZoom();
      applyZoomFrac(f);
    }, 200);
  };
  window.addEventListener('resize', onResize);

  // resume where the user left off — unless the reader was explicitly
  // restarted on a particular chapter (mixed-format titles switch per chapter)
  const prog = title.progress;
  const explicitIdx = ctx.chapterExplicit
    ? chapters.findIndex((c) => c.id === ctx.chapter?.id)
    : -1;
  if (explicitIdx >= 0) {
    chIdx = explicitIdx;
    page = prog && prog.chapter_id === ctx.chapter.id ? prog.page || 1 : 1;
  } else if (prog && prog.chapter_id) {
    const i = chapters.findIndex((c) => c.id === prog.chapter_id);
    if (i >= 0) {
      chIdx = i;
      page = prog.page || 1;
    }
  }
  if (ctx.chapterSelect) ctx.chapterSelect.value = String(chIdx + 1); ctx.syncChapterUI?.();
  show();
  // Give the viewport focus so the browser's native key scrolling works right
  // away (up/down scroll the page; left/right/space still turn it).
  viewport.focus({ preventScroll: true });

  return () => {
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    viewport.removeEventListener('wheel', onWheel);
    viewport.removeEventListener('touchstart', onTouchStart);
    viewport.removeEventListener('touchmove', onTouchMove);
    viewport.removeEventListener('touchend', onTouchEnd);
    clearTimeout(resizeTimer);
    extra.querySelector('[data-comiczoom]')?.remove();
  };
}