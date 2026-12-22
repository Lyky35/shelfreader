/** EPUB reader (epub.js). Remembers the current location (CFI) + percent. */
export async function start(ctx) {
  const { title, chapters, stage, foot, save } = ctx;
  const chapter = ctx.chapter || chapters[0];

  // epub.js ships as a classic script and needs JSZip on window; load both on demand.
  const loadScript = (src) =>
    new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(s);
    });

  if (!window.JSZip) await loadScript('/vendor/jszip/jszip.min.js');
  if (!window.ePub) await loadScript('/vendor/epubjs/epub.js');
  const ePub = window.ePub;

  stage.innerHTML = `<div class="epub-stage" data-here></div>`;
  foot.innerHTML = `
    <button class="btn" data-prev>&larr; Prev</button>
    <div class="pageind" data-loc></div>
    <button class="btn" data-next>Next &rarr;</button>`;

  const holder = stage.querySelector('[data-here]');
  const locEl = foot.querySelector('[data-loc]');
  const prevBtn = foot.querySelector('[data-prev]');
  const nextBtn = foot.querySelector('[data-next]');

  ctx.setSub(`${title.category} · EPUB`);

  // neighbour chapters: "Next" at the end of a book carries on to the next one
  const chIdx = chapters.findIndex((c) => c.id === chapter.id);
  const nextChapter = chIdx >= 0 && chIdx < chapters.length - 1 ? chapters[chIdx + 1] : null;
  const prevChapter = chIdx > 0 ? chapters[chIdx - 1] : null;

  const book = ePub(`/api/chapter/${chapter.id}/file`, { openAs: 'epub' });
  const rendition = book.renderTo(holder, {
    width: '100%',
    height: '100%',
    flow: 'auto',
    spread: 'none',
  });

  let cfi = null;
  let lastSection = 0;
  let atStart = false;
  let atEnd = false;

  function fallbackPercent() {
    const total = book.spine?.length || 1;
    return Math.min(100, ((lastSection + 1) / total) * 100);
  }

  function currentPercent() {
    try {
      if (cfi && book.locations && typeof book.locations.percentageFromCfi === 'function') {
        const p = book.locations.percentageFromCfi(cfi);
        if (typeof p === 'number' && isFinite(p)) return Math.min(100, p * 100);
      }
    } catch {
      // locations not ready yet
    }
    return fallbackPercent();
  }

  function onRelocation(loc) {
    cfi = loc?.start?.cfi || cfi;
    if (typeof loc?.start?.index === 'number') lastSection = loc.start.index;
    if (typeof loc?.atEnd === 'boolean') atEnd = loc.atEnd;
    if (typeof loc?.atStart === 'boolean') atStart = loc.atStart;
    prevBtn.disabled = atStart && !prevChapter;
    nextBtn.disabled = atEnd && !nextChapter;
    const pct = currentPercent();
    ctx.setProgress(pct);
    locEl.textContent = `${Math.round(pct)}%`;
    save({ chapter_id: chapter.id, percent: pct, location: cfi, page: null });
  }

  rendition.on('relocation', onRelocation);

  // epub.js swallows open errors (it only emits an event), so race the
  // ready promise against the failure event to surface a real message.
  const failed = new Promise((_, reject) => {
    book.on('openFailed', (err) =>
      reject(err instanceof Error ? err : new Error('Could not open this EPUB.'))
    );
  });
  await Promise.race([book.ready, failed]);

  try {
    const meta = await book.loaded.metadata;
    if (meta?.title) ctx.setSub(`${title.category} · ${meta.title}`);
  } catch {
    // ignore
  }

  // Start where the user left off. NOTE: pass undefined (not null) when there
  // is no saved location — spine.get(null) fails to find the first section.
  const prog = title.progress;
  const resumeHere = prog && (chapters.length === 1 || prog.chapter_id === chapter.id);
  const startAt = (resumeHere && prog.location) || undefined;
  try {
    await rendition.display(startAt);
  } catch (err) {
    if (startAt === undefined) throw err;
    // The saved location is stale (e.g. the book changed) — start over.
    await rendition.display();
  }

  // Generate the location list so we can show an accurate percentage.
  book.locations
    .generate(1200)
    .then(() => {
      const pct = currentPercent();
      ctx.setProgress(pct);
      locEl.textContent = `${Math.round(pct)}%`;
    })
    .catch(() => {
      // percentage stays section-based
    });

  /** Page forward — at the end of the book, carry on into the next chapter. */
  function nextPage() {
    if (atEnd && nextChapter) {
      ctx.markChapterRead?.(chapter); // reached the end — this chapter is read
      return ctx.gotoChapter(nextChapter);
    }
    return rendition.next();
  }

  /** Page back — at the start of the book, fall back into the previous chapter. */
  function prevPage() {
    if (atStart && prevChapter) return ctx.gotoChapter(prevChapter);
    return rendition.prev();
  }

  prevBtn.onclick = prevPage;
  nextBtn.onclick = nextPage;

  const onKey = (e) => {
    if (e.target instanceof Element && e.target.matches('input, select, textarea')) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault();
      nextPage();
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      prevPage();
    }
  };
  window.addEventListener('keydown', onKey);

  return () => {
    window.removeEventListener('keydown', onKey);
    try {
      rendition.destroy();
    } catch {
      // ignore
    }
    try {
      book.destroy();
    } catch {
      // ignore
    }
  };
}