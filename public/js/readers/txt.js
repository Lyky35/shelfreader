import { debounce } from '../util.js';

/** Plain text reader. Remembers scroll position as a percentage. */
export async function start(ctx) {
  const { title, chapters, stage, save } = ctx;
  const chapter = ctx.chapter || chapters[0];

  stage.innerHTML = `
    <div class="txt-wrap" data-scroll>
      <div class="txt-view" data-text>&nbsp;</div>
    </div>`;

  const scrollEl = stage.querySelector('[data-scroll]');
  const textEl = stage.querySelector('[data-text]');

  ctx.setSub(`${title.category} · Text`);

  const res = await fetch(`/api/chapter/${chapter.id}/file`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('Could not load the text file.');
  textEl.textContent = await res.text();

  const prog = title.progress;
  const resumeHere = prog && (chapters.length === 1 || prog.chapter_id === chapter.id);
  const startPct = resumeHere && !prog.finished ? prog.percent || 0 : 0;

  function persist() {
    const max = scrollEl.scrollHeight - scrollEl.clientHeight;
    const pct = max > 0 ? (scrollEl.scrollTop / max) * 100 : 0;
    ctx.setProgress(pct);
    save({ chapter_id: chapter.id, percent: pct, page: null, location: null });
  }

  const debouncedPersist = debounce(persist, 600);
  scrollEl.addEventListener('scroll', debouncedPersist, { passive: true });

  // Restore position once the text is laid out.
  if (startPct > 0) {
    requestAnimationFrame(() => {
      const max = scrollEl.scrollHeight - scrollEl.clientHeight;
      scrollEl.scrollTop = (max * startPct) / 100;
      ctx.setProgress(startPct);
    });
  }

  return () => {
    scrollEl.removeEventListener('scroll', debouncedPersist);
    debouncedPersist.cancel?.();
  };
}