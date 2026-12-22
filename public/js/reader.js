import { api, esc, toast } from './util.js';

/**
 * Opens the full-screen reader for a title and hands control to the
 * format-specific module (comic / pdf / epub / txt).
 * `chapterId` (optional) opens the reader at that chapter instead of the
 * first one — the title detail page's chapter list links here.
 * Returns { destroy() }.
 */
export async function openReader(view, titleId, chapterId) {
  const data = await api(`/api/title/${titleId}`);
  const { title, chapters } = data;

  view.innerHTML = '';

  if (!chapters.length) {
    view.innerHTML = '<div class="empty">This title has no readable chapters.</div>';
    return { destroy() {} };
  }

  // A specifically requested chapter (from the chapter list); unknown ids
  // fall back to the first chapter.
  const wanted =
    chapterId != null && chapterId !== ''
      ? chapters.find((c) => String(c.id) === String(chapterId))
      : null;

  const root = document.createElement('div');
  root.className = 'reader';
  root.innerHTML = `
    <div class="reader-bar">
      <button class="btn-icon" data-act="back" title="Back to library">&larr;</button>
      <div class="reader-titles">
        <div class="reader-title">${esc(title.title)}</div>
        <div class="reader-sub" data-sub></div>
      </div>
      <div class="reader-extra" data-extra></div>
      <div class="reader-bar-actions" style="display:flex;gap:8px;">
        <button class="btn small" data-act="chapread" title="Mark this chapter as read / unread">&#10003; Chapter</button>
        <button class="btn small" data-act="reset" title="Reset my progress for this title">&#x21ba;</button>
        <button class="btn small" data-act="finish" title="Mark the whole title as read">&#10003; Finished</button>
      </div>
    </div>
    <div class="reader-progress"><div data-pbar></div></div>
    <div class="reader-stage" data-stage></div>
    <div class="reader-foot" data-foot></div>`;
  view.appendChild(root);

  const stage = root.querySelector('[data-stage]');
  const foot = root.querySelector('[data-foot]');
  const extra = root.querySelector('[data-extra]');
  const sub = root.querySelector('[data-sub]');
  const pbar = root.querySelector('[data-pbar]');

  // ---- debounced progress saving (with beacon flush on unload) ----
  let lastPatch = null;
  let saveTimer = null;

  function save(patch) {
    lastPatch = { ...(lastPatch || {}), ...patch };
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 500);
  }

  function flushSave() {
    clearTimeout(saveTimer);
    if (!lastPatch) return;
    const patch = lastPatch;
    lastPatch = null;
    api(`/api/title/${titleId}/progress`, { method: 'PUT', body: patch }).catch(() => {
      lastPatch = patch; // try again later
    });
  }

  function beaconSave() {
    if (!lastPatch) return;
    const patch = lastPatch;
    lastPatch = null;
    try {
      navigator.sendBeacon(
        `/api/title/${titleId}/progress`,
        new Blob([JSON.stringify(patch)], { type: 'application/json' })
      );
    } catch {
      // ignore
    }
  }

  window.addEventListener('pagehide', beaconSave);

  const ctx = {
    title,
    chapters,
    stage,
    foot,
    extra,
    save,
    toast,
    setProgress(pct) {
      pbar.style.width = `${Math.min(100, Math.max(0, pct || 0))}%`;
    },
    setSub(text) {
      sub.textContent = text || '';
    },
    discardSave() {
      lastPatch = null;
      clearTimeout(saveTimer);
    },
    chapterSelect: null,
  };

  // chapter selector when the title has more than one chapter
  if (chapters.length > 1) {
    const sel = document.createElement('select');
    sel.title = 'Chapter';
    sel.innerHTML = chapters
      .map((c) => `<option value="${c.idx}">${esc(c.title)}</option>`)
      .join('');
    extra.appendChild(sel);
    ctx.chapterSelect = sel;
  }

  // ---- per-chapter read marks ----
  const readSet = new Set(title.progress?.chapters_read || []);
  const chapReadBtn = root.querySelector('[data-act="chapread"]');

  function currentChapter() {
    if (ctx.chapterSelect) return chapters[Number(ctx.chapterSelect.value) - 1] || chapters[0];
    return chapters[0];
  }

  function refreshChapterUI() {
    const cur = currentChapter();
    const on = readSet.has(cur.id);
    chapReadBtn.classList.toggle('on', on);
    chapReadBtn.title = on ? 'Unmark this chapter' : 'Mark this chapter as read';
    if (ctx.chapterSelect) {
      chapters.forEach((c, i) => {
        ctx.chapterSelect.options[i].textContent = (readSet.has(c.id) ? '\u2713 ' : '') + c.title;
      });
    }
  }

  chapReadBtn.onclick = async () => {
    const cur = currentChapter();
    const nowRead = !readSet.has(cur.id);
    try {
      await api(`/api/title/${titleId}/chapters/${cur.id}/read`, {
        method: 'POST',
        body: { read: nowRead },
      });
      if (nowRead) readSet.add(cur.id);
      else readSet.delete(cur.id);
      refreshChapterUI();
      toast(nowRead ? 'Chapter marked read \u2713' : 'Chapter unmarked.');
    } catch (err) {
      toast(err.message);
    }
  };

  /** Mark a chapter read (idempotent). The readers call this when they move
   *  past a chapter, so reading progress marks chapters on its own — the
   *  manual ✓ buttons still work both ways. */
  function markChapterRead(chapter) {
    if (!chapter || readSet.has(chapter.id)) return;
    readSet.add(chapter.id);
    refreshChapterUI();
    api(`/api/title/${titleId}/chapters/${chapter.id}/read`, {
      method: 'POST',
      body: { read: true },
    }).catch(() => {
      readSet.delete(chapter.id); // roll the optimistic mark back
      refreshChapterUI();
    });
  }
  ctx.markChapterRead = markChapterRead;

  // format readers call this when they navigate to another chapter
  ctx.syncChapterUI = refreshChapterUI;
  refreshChapterUI();

  root.querySelector('[data-act="back"]').onclick = () => {
    flushSave();
    // go back where we came from (usually the title detail page)
    if (history.length > 1) history.back();
    else location.hash = '#/library';
  };

  root.querySelector('[data-act="finish"]').onclick = async () => {
    try {
      await api(`/api/title/${titleId}/finish`, { method: 'POST' });
      ctx.discardSave();
      ctx.setProgress(100);
      chapters.forEach((c) => readSet.add(c.id));
      refreshChapterUI();
      toast('Marked as finished ✓');
    } catch (err) {
      toast(err.message);
    }
  };

  root.querySelector('[data-act="reset"]').onclick = async () => {
    if (!confirm('Reset your progress for this title?')) return;
    ctx.discardSave();
    try {
      await api(`/api/title/${titleId}/reset`, { method: 'POST' });
      ctx.setProgress(0);
      readSet.clear();
      refreshChapterUI();
      toast('Progress reset.');
    } catch (err) {
      toast(err.message);
    }
  };

  // ---- dispatch to the format reader ----
  let mod;
  let cleanup;

  async function startReader(chapter, explicit = false) {
    ctx.chapter = chapter;
    ctx.chapterExplicit = explicit;
    switch (chapter.kind) {
      case 'pdf':
        mod = await import('./readers/pdf.js');
        break;
      case 'epub':
        mod = await import('./readers/epub.js');
        break;
      case 'txt':
        mod = await import('./readers/txt.js');
        break;
      default:
        mod = await import('./readers/comic.js');
    }
    cleanup = await mod.start(ctx);
  }

  /** Hand control to another chapter of the same title (the "Next" button
   *  at the end of a chapter, or the chapter selector). The finished
   *  chapter's saved position is flushed first so nothing is lost. */
  async function switchChapter(chapter) {
    if (!chapter || chapter.id === ctx.chapter?.id) return;
    flushSave();
    if (ctx.chapterSelect) {
      const i = chapters.findIndex((c) => c.id === chapter.id);
      if (i >= 0) ctx.chapterSelect.value = String(i + 1);
    }
    try {
      cleanup?.();
    } catch {
      // ignore
    }
    try {
      await startReader(chapter, true);
      refreshChapterUI();
    } catch (err) {
      ctx.toast(err.message);
    }
  }

  ctx.gotoChapter = switchChapter;

  // Where to start: an explicit ?ch= wins; otherwise continue where the user
  // left off — the chapter saved in progress — not always the first chapter.
  const prog = title.progress;
  const savedChapter =
    !wanted && prog?.chapter_id
      ? chapters.find((c) => c.id === prog.chapter_id) || null
      : null;
  const startChapter = wanted || savedChapter || chapters[0];
  try {
    await startReader(startChapter, !!(wanted || savedChapter));
  } catch (err) {
    // A stale saved chapter (file moved or renamed since) shouldn't block
    // reading — fall back to the first chapter. A failure on an explicitly
    // requested chapter is real and gets reported.
    if (wanted || startChapter === chapters[0]) throw err;
    await startReader(chapters[0], false);
  }
  if (ctx.chapterSelect) {
    const i = chapters.findIndex((c) => c.id === ctx.chapter.id);
    if (i >= 0) ctx.chapterSelect.value = String(i + 1);
  }

  // Book readers render one chapter per instance: for a title with several
  // book chapters (an author's books merged into one series, say), switching
  // chapter restarts the reader on the new one. The comic reader navigates
  // chapters itself — but only when every chapter is comic-navigable; a
  // mixed series (a cbz next to an epub) restarts per chapter like the books.
  const allComic = chapters.every((c) => c.kind === 'cbz' || c.kind === 'images');
  if (ctx.chapterSelect && !allComic) {
    ctx.chapterSelect.onchange = () => switchChapter(currentChapter());
  }

  return {
    destroy() {
      window.removeEventListener('pagehide', beaconSave);
      clearTimeout(saveTimer);
      flushSave();
      try {
        cleanup?.();
      } catch {
        // ignore
      }
      root.remove();
    },
  };
}