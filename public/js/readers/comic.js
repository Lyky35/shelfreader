import { esc } from '../util.js';

/**
 * Page-by-page reader for image-folder chapters and CBZ archives
 * (comics & manga). Remembers chapter + page per user.
 */
export async function start(ctx) {
  const { title, chapters, stage, foot, save } = ctx;

  stage.innerHTML = `
    <div class="comic-viewport" data-viewport>
      <img class="comic-img" alt="" draggable="false" data-img>
      <div class="comic-zone left" title="Previous page"></div>
      <div class="comic-zone right" title="Next page"></div>
      <div class="comic-loading" data-loading hidden>Loading&hellip;</div>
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

  let chIdx = 0;
  let page = 1;

  const chapter = () => chapters[chIdx];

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
    img.src = `/api/chapter/${c.id}/page/${page}`;
    if (img.complete && img.naturalWidth > 0) loading.hidden = true; // cached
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

  // keyboard
  const onKey = (e) => {
    if (e.target instanceof Element && e.target.matches('input, select, textarea')) return;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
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

  // touch swipe
  let touchX = null;
  const onTouchStart = (e) => {
    touchX = e.touches.length === 1 ? e.touches[0].clientX : null;
  };
  const onTouchEnd = (e) => {
    if (touchX == null || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - touchX;
    touchX = null;
    if (Math.abs(dx) > 60) goto(dx < 0 ? 1 : -1);
  };
  viewport.addEventListener('touchstart', onTouchStart, { passive: true });
  viewport.addEventListener('touchend', onTouchEnd, { passive: true });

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

  return () => {
    window.removeEventListener('keydown', onKey);
    viewport.removeEventListener('touchstart', onTouchStart);
    viewport.removeEventListener('touchend', onTouchEnd);
  };
}