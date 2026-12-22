import { esc } from '../util.js';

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

/** PDF reader (pdf.js). Remembers the current page per user. */
export async function start(ctx) {
  const { title, chapters, stage, foot, extra, save } = ctx;
  const chapter = ctx.chapter || chapters[0];

  stage.innerHTML = `
    <div class="pdf-stage" data-scroll>
      <canvas data-canvas></canvas>
    </div>`;
  extra.innerHTML = `
    <select data-fit title="Page fit">
      <option value="width">Fit width</option>
      <option value="height">Fit height</option>
      <option value="page">100%</option>
    </select>`;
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
  const pageInput = foot.querySelector('[data-page-input]');
  const totEl = foot.querySelector('[data-tot]');
  const prevBtn = foot.querySelector('[data-prev]');
  const nextBtn = foot.querySelector('[data-next]');

  const pdfjs = await loadPdfJs();

  ctx.setSub(`${title.category} · PDF`);

  const doc = await pdfjs.getDocument({ url: `/api/chapter/${chapter.id}/file` }).promise;
  const numPages = doc.numPages;
  totEl.textContent = String(numPages);
  pageInput.max = String(numPages);

  let page = 1;
  let renderTask = null;

  const prog = title.progress;
  // only resume when the saved position belongs to this chapter
  const resumeHere = prog && (chapters.length === 1 || prog.chapter_id === chapter.id);
  if (resumeHere && prog.page) page = Math.min(numPages, Math.max(1, prog.page));

  function percent() {
    return (page / numPages) * 100;
  }

  async function renderPage(n) {
    const pdfPage = await doc.getPage(n);
    const base = pdfPage.getViewport({ scale: 1 });
    const availW = Math.max(200, scrollEl.clientWidth - 24);
    const availH = Math.max(200, scrollEl.clientHeight - 24);
    let scale;
    switch (fitEl.value) {
      case 'height':
        scale = availH / base.height;
        break;
      case 'page':
        scale = 1;
        break;
      default:
        scale = availW / base.width;
    }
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

  async function show() {
    pageInput.value = String(page);
    prevBtn.disabled = page <= 1;
    nextBtn.disabled = page >= numPages;
    ctx.setProgress(percent());
    scrollEl.scrollTop = 0;
    await renderPage(page);
    save({ chapter_id: chapter.id, page, percent: percent(), location: `page:${page}` });
  }

  async function goto(n) {
    const target = Math.min(numPages, Math.max(1, n));
    if (target === page && canvas.width) return;
    page = target;
    await show();
  }

  prevBtn.onclick = () => goto(page - 1);
  nextBtn.onclick = () => goto(page + 1);
  pageInput.onchange = () => goto(Number(pageInput.value) || 1);
  fitEl.onchange = () => renderPage(page);

  const onKey = (e) => {
    if (e.target instanceof Element && e.target.matches('input, select, textarea')) return;
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
      case ' ':
      case 'PageDown':
        e.preventDefault();
        goto(page + 1);
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        goto(page - 1);
        break;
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
    resizeTimer = setTimeout(() => renderPage(page), 200);
  };
  window.addEventListener('resize', onResize);

  await show();

  return () => {
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    clearTimeout(resizeTimer);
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