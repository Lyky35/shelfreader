import { api, esc, toast } from './util.js';

/**
 * Opens the full-screen reader for a title and hands control to the
 * format-specific module (comic / pdf / epub / txt).
 * Returns { destroy() }.
 */
export async function openReader(view, titleId) {
  const data = await api(`/api/title/${titleId}`);
  const { title, chapters } = data;

  view.innerHTML = '';

  if (!chapters.length) {
    view.innerHTML = '<div class="empty">This title has no readable chapters.</div>';
    return { destroy() {} };
  }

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
        <button class="btn small" data-act="reset" title="Reset my progress for this title">&#x21ba;</button>
        <button class="btn small" data-act="finish" title="Mark as finished">&#10003; Finished</button>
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
      toast('Progress reset.');
    } catch (err) {
      toast(err.message);
    }
  };

  // ---- dispatch to the format reader ----
  let mod;
  switch (title.kind) {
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

  const cleanup = await mod.start(ctx);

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