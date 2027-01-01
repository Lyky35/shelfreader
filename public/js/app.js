import { api, esc, toast, initials, debounce, kindLabel } from './util.js';

const view = document.getElementById('view');
const topbar = document.getElementById('topbar');

let me = null;
let activeReader = null;
let categories = null; // cached category names
const libState = { cat: 'all', status: 'all', sort: 'newest', q: '', genre: '', mark: '' };
let refreshGrid = null; // set while the library page is on screen

// ---------------------------------------------------------------- router

function parseHash() {
  const h = location.hash.slice(1) || '/';
  const [path, query] = h.split('?');
  return { path, params: new URLSearchParams(query || '') };
}

function teardownReader() {
  if (activeReader) {
    try {
      activeReader.destroy();
    } catch {
      // ignore
    }
    activeReader = null;
  }
  document.body.classList.remove('reading');
}

async function route() {
  const { path, params } = parseHash();
  teardownReader();
  view.classList.remove('wide');
  refreshGrid = null; // the library grid (if any) is about to be replaced

  if (!me) {
    topbar.hidden = true;
    renderLogin();
    return;
  }

  topbar.hidden = false;
  document.getElementById('who').textContent = me.username;

  if (/^\/read\/\d+$/.test(path)) {
    view.innerHTML = '<div class="loading">Opening&hellip;</div>';
    try {
      const { openReader } = await import('./reader.js');
      // ?ch=<chapter id> opens the reader at a specific chapter (the title
      // detail page's chapter list links here)
      activeReader = await openReader(view, path.slice(6), params.get('ch'));
      document.body.classList.add('reading');
    } catch (err) {
      view.innerHTML = `<div class="empty">Could not open this title.<br>${esc(err.message)}</div>`;
    }
    return;
  }

  const nav = path === '/library' ? 'library' : 'dashboard';
  for (const a of topbar.querySelectorAll('nav a')) {
    a.classList.toggle('active', a.dataset.nav === nav);
  }

  if (/^\/title\/\d+$/.test(path)) return renderTitleDetail(path.slice(7));
  if (path === '/library') return renderLibrary(params);
  return renderDashboard();
}

// ---------------------------------------------------------------- live events
//
// While the server scans the library (or fetches metadata) on its worker
// threads, it pushes progress over SSE. The shelf updates itself live —
// no reload needed.

let events = null;
let scanCount = 0;

const scanBadgeEl = () => document.getElementById('scanBadge');

function showScanBadge(text) {
  const el = scanBadgeEl();
  if (!el) return;
  el.hidden = false;
  el.textContent = text;
}

function hideScanBadge() {
  const el = scanBadgeEl();
  if (el) el.hidden = true;
}

// Batch live updates so a busy scan doesn't reload the grid on every title.
const scheduleGridRefresh = debounce(() => {
  if (me && refreshGrid) refreshGrid(true);
}, 1000);

function handleScanEvent(ev) {
  if (ev.type === 'start') {
    scanCount = 0;
    showScanBadge('Scanning library…');
  } else if (ev.type === 'title') {
    scanCount++;
    showScanBadge(`Scanning… ${scanCount} title${scanCount === 1 ? '' : 's'}`);
    scheduleGridRefresh();
  } else if (ev.type === 'missing') {
    scheduleGridRefresh();
  } else if (ev.type === 'settle') {
    showScanBadge(
      `Library settling — re-checking ${ev.count} title${ev.count === 1 ? '' : 's'} ` +
        `(pass ${ev.pass}/${ev.maxPasses})…`
    );
  } else if (ev.type === 'done') {
    hideScanBadge();
    const s = ev.summary;
    const bits = [`${s.titles} new title${s.titles === 1 ? '' : 's'}`, `${s.missing} marked missing`];
    if (s.skipped) bits.push(`${s.skipped} still writing`);
    toast(`Scan done: ${bits.join(', ')}.`);
    categories = null;
    if (parseHash().path === '/') route(); // dashboard counts changed
    else scheduleGridRefresh();
  } else if (ev.type === 'exit') {
    // normal completion already toasted via 'done'; this catches crashes
    hideScanBadge();
    if (!ev.ok) toast(`Scan error: ${ev.error}`);
  } else if (ev.type === 'error') {
    hideScanBadge();
    toast(`Scan error: ${ev.message}`);
  }
}

function handleMetaEvent(ev) {
  if (ev.type !== 'result') return;
  const { path } = parseHash();
  if (path === `/title/${ev.id}`) {
    renderTitleDetail(ev.id); // cover/synopsis just changed — show them
  } else if (ev.updated) {
    scheduleGridRefresh(); // new cover/description appears on the shelf
  }
}

function connectEvents() {
  if (events) return;
  events = new EventSource('/api/events');
  events.addEventListener('scan', (e) => handleScanEvent(JSON.parse(e.data)));
  events.addEventListener('metadata', (e) => handleMetaEvent(JSON.parse(e.data)));
  // on error EventSource reconnects by itself (retry: 3000 from the server)
}

function disconnectEvents() {
  if (events) {
    events.close();
    events = null;
  }
  hideScanBadge();
}

/** Page loaded mid-scan? Pick the indicator back up. */
async function syncScanBadge() {
  try {
    const s = await api('/api/status');
    if (s.scanning) {
      scanCount = s.scanned || 0;
      showScanBadge(`Scanning… ${scanCount} title${scanCount === 1 ? '' : 's'}`);
    }
  } catch {
    // ignore — events will keep the badge in sync anyway
  }
}

// ---------------------------------------------------------------- auth

function renderLogin() {
  let mode = 'login';
  view.innerHTML = `
    <div class="auth-wrap">
      <h1>Shelfreader</h1>
      <p class="sub">Your shelf. Your page. We remember where you stopped.</p>
      <form data-form>
        <label for="username">Username</label>
        <input id="username" name="username" type="text" autocomplete="username" required minlength="3" maxlength="32">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required minlength="6">
        <p class="auth-error" data-error></p>
        <button class="btn primary" type="submit" data-submit>Log in</button>
      </form>
      <p class="auth-switch">
        <span data-switch-text>No account yet?</span>
        <button type="button" data-switch>Create one</button>
      </p>
    </div>`;

  const form = view.querySelector('[data-form]');
  const errEl = view.querySelector('[data-error]');
  const submitBtn = view.querySelector('[data-submit]');
  const switchBtn = view.querySelector('[data-switch]');
  const switchText = view.querySelector('[data-switch-text]');

  const setMode = (m) => {
    mode = m;
    submitBtn.textContent = m === 'login' ? 'Log in' : 'Create account';
    switchText.textContent = m === 'login' ? 'No account yet?' : 'Already have an account?';
    switchBtn.textContent = m === 'login' ? 'Create one' : 'Log in';
    view.querySelector('#password').autocomplete = m === 'login' ? 'current-password' : 'new-password';
    errEl.textContent = '';
  };

  switchBtn.onclick = () => setMode(mode === 'login' ? 'register' : 'login');

  form.onsubmit = async (e) => {
    e.preventDefault();
    errEl.textContent = '';
    submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const body = { username: fd.get('username'), password: fd.get('password') };
      const res = await api(`/api/auth/${mode}`, { method: 'POST', body });
      me = res.user;
      location.hash = '#/';
      await route();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
    }
  };
}

// ---------------------------------------------------------------- cards

function progressLabel(t) {
  const p = t.progress;
  if (!p) return '';
  if (p.finished) return '<span class="fin">✓ Finished</span>';
  const pct = Math.round(p.percent || 0);
  let where = '';
  if (t.chapter_count >= 1 && p.chapter_idx) {
    where = `Ch. ${p.chapter_idx}${p.chapter_pages ? ` · p. ${p.page ?? '?'}/${p.chapter_pages}` : ''}`;
  } else if (p.page) {
    where = `Page ${p.page}`;
  }
  return `<span>${esc(where)}</span><span>${pct}%</span>`;
}

function cardHTML(t) {
  const cover = t.has_cover
    ? `<img loading="lazy" src="/api/title/${t.id}/cover" alt="">`
    : `<span class="cover-ph">${esc(initials(t.title))}</span>`;
  const p = t.progress;
  let progressHTML = '';
  if (p && !p.finished) {
    progressHTML = `
      <div class="card-progress">
        <div class="pbar"><div style="width:${Math.min(100, Math.max(0, p.percent || 0))}%"></div></div>
        <div class="plabel">${progressLabel(t)}</div>
      </div>`;
  } else if (p && p.finished) {
    progressHTML = `
      <div class="card-progress">
        <div class="pbar done"><div style="width:100%"></div></div>
        <div class="plabel">${progressLabel(t)}</div>
      </div>`;
  }
  const later = !!t.marks?.later;
  return `
    <a class="card" href="#/title/${t.id}" title="${esc(t.title)}">
      <div class="cover">${cover}</div>
      <button type="button" class="card-mark${later ? ' on' : ''}" data-cardmark="${t.id}"
        title="${later ? 'Remove from read-later list' : 'Add to read-later list'}"
        aria-label="${later ? 'Remove from read-later list' : 'Add to read-later list'}"
        aria-pressed="${later ? 'true' : 'false'}">&#x1F516;</button>
      <div class="card-body">
        <div class="card-title">${esc(t.title)}</div>
        ${t.subcat ? `<div class="card-subcat" title="Library folder group">${esc(t.subcat)}</div>` : ''}
        <div class="card-meta">
          <span class="badge">${esc(t.category)}</span>
          <span class="badge">${esc(kindLabel(t))}</span>
          ${t.meta_score != null ? `<span class="badge score" title="Mean user rating, 0–100 (AniList)">&#9733; ${t.meta_score}</span>` : ''}
          ${t.marks?.favorite ? '<span class="badge score" title="Favorite">&#9733;</span>' : ''}
          ${t.marks?.later ? '<span class="badge" title="Read later">&#x1F516;</span>' : ''}
        </div>
        ${progressHTML}
      </div>
    </a>`;
}

// Hover-revealed read-later toggle on library cards. Delegated at the document
// level so it works wherever cardHTML renders (the library grid and the
// dashboard), and it stops the click from navigating the card's anchor.
async function toggleCardLater(btn) {
  const id = btn.dataset.cardmark;
  btn.disabled = true;
  try {
    const res = await api(`/api/title/${id}/mark`, { method: 'POST', body: { kind: 'later' } });
    const on = !!res.marks?.later;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const label = on ? 'Remove from read-later list' : 'Add to read-later list';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    toast(on ? 'Added to read later \u{1F516}' : 'Removed from read later.');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-cardmark]');
  if (!btn) return;
  e.preventDefault(); // don't let the card anchor navigate
  e.stopPropagation();
  void toggleCardLater(btn);
});

// ---------------------------------------------------------------- dashboard

async function renderDashboard() {
  view.innerHTML = '<div class="loading">Loading&hellip;</div>';
  let s;
  try {
    s = await api('/api/stats');
  } catch (err) {
    view.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    return;
  }
  // personal lists are a bonus — a failure here must not sink the dashboard
  let fav = null;
  let later = null;
  try {
    [fav, later] = await Promise.all([
      api('/api/library?mark=favorite&limit=12'),
      api('/api/library?mark=later&limit=12'),
    ]);
  } catch {
    fav = later = null;
  }

  const stat = (num, lbl) => `<div class="stat"><div class="num">${num}</div><div class="lbl">${lbl}</div></div>`;

  view.innerHTML = `
    <div class="page-head">
      <h1>Dashboard</h1>
      <span class="dim">${s.total} title${s.total === 1 ? '' : 's'} on the shelf</span>
    </div>
    <div class="stat-row">
      ${stat(s.total, 'Titles')}
      ${stat(s.unread, 'Unread')}
      ${stat(s.reading, 'In progress')}
      ${stat(s.finished, 'Finished')}
    </div>
    ${
      s.continue_reading.length
        ? `
    <section class="block">
      <h2>Continue reading <a href="#/library?status=reading">all in progress &rarr;</a></h2>
      <div class="card-grid">${s.continue_reading.map(cardHTML).join('')}</div>
    </section>`
        : ''
    }
    ${
      fav?.titles.length
        ? `
    <section class="block">
      <h2>&#9733; Favorites <a href="#/library?mark=favorite">${fav.total} &rarr;</a></h2>
      <div class="card-grid">${fav.titles.map(cardHTML).join('')}</div>
    </section>`
        : ''
    }
    ${
      later?.titles.length
        ? `
    <section class="block">
      <h2>&#x1F516; Read later <a href="#/library?mark=later">${later.total} &rarr;</a></h2>
      <div class="card-grid">${later.titles.map(cardHTML).join('')}</div>
    </section>`
        : ''
    }
    ${
      s.unread > 0
        ? `<section class="block"><h2>What&rsquo;s left to read</h2>
             <p class="dim">${s.unread} title${s.unread === 1 ? '' : 's'} untouched.
             <a href="#/library?status=unread">Browse them &rarr;</a></p></section>`
        : s.total === 0
          ? `<div class="empty">Your library folders are empty.<br>
               Drop books, comics, manga or magazines into <code>library/Books</code>,
               <code>library/Comics</code>, <code>library/Manga</code> or
               <code>library/Mags</code>, then hit the &#x21bb; button above to rescan.</div>`
          : ''
    }`;
}

// ---------------------------------------------------------------- library

async function renderLibrary(params) {
  libState.cat = params.get('cat') || 'all';
  libState.status = params.get('status') || 'all';
  libState.sort = params.get('sort') || 'newest';
  libState.q = params.get('q') || '';
  libState.genre = params.get('genre') || '';
  libState.mark = params.get('mark') || '';

  view.innerHTML = `
    <div class="page-head">
      <h1>Library</h1>
      <span class="dim" data-count></span>
    </div>
    <div class="lib-controls">
      <div class="tabs" data-tabs></div>
      <select data-status title="Filter by status">
        <option value="all">All statuses</option>
        <option value="unread">Unread</option>
        <option value="reading">In progress</option>
        <option value="finished">Finished</option>
      </select>
      <select data-genre title="Filter by genre, favorites, or the read-later list">
        <option value="">All genres</option>
        <option value="mark:favorite" title="Show favorites only">&#9733; Favorites</option>
        <option value="mark:later" title="Show the read-later list only">&#x1F516; Read later</option>
      </select>
      <select data-sort title="Sort by">
        <option value="newest">Newest added</option>
        <option value="default">Title</option>
        <option value="recent">Recently read</option>
        <option value="rating">Rating</option>
      </select>
      <input type="text" placeholder="Search titles&hellip;" data-search>
      <button class="btn" data-fetchall
        title="Download descriptions, covers, genres and manga ratings (AniList / MangaDex) for titles missing them">&#x2b07; Metadata</button>
      <button class="btn ghost" data-refetchmanga
        title="Re-run matching for every manga and magazine title, replacing descriptions that came from book or encyclopedia sources">&#x21bb; Re-fetch manga &amp; mags</button>
    </div>
    <div class="card-grid" data-grid><div class="loading">Loading&hellip;</div></div>
    <div class="load-more" data-more hidden><button class="btn" data-morebtn>Load more</button></div>`;

  const tabsEl = view.querySelector('[data-tabs]');
  const statusEl = view.querySelector('[data-status]');
  const genreEl = view.querySelector('[data-genre]');
  const sortEl = view.querySelector('[data-sort]');
  const searchEl = view.querySelector('[data-search]');
  const gridEl = view.querySelector('[data-grid]');
  const countEl = view.querySelector('[data-count]');
  const moreEl = view.querySelector('[data-more]');
  const moreBtn = view.querySelector('[data-morebtn]');
  const fetchAllBtn = view.querySelector('[data-fetchall]');
  const refetchMangaBtn = view.querySelector('[data-refetchmanga]');

  statusEl.value = libState.status;
  sortEl.value = libState.sort;
  searchEl.value = libState.q;

  if (!categories) {
    try {
      const res = await api('/api/categories');
      categories = res.categories || [];
    } catch {
      categories = [];
    }
  }

  // ---- pagination state: the shelf shows one page (60) and appends more ----
  const PAGE_SIZE = 60;
  let items = []; // titles loaded so far
  let total = 0; // server-side total for the current filters
  let page = 1; // last page loaded

  const buildQs = () => {
    const qs = new URLSearchParams();
    if (libState.cat !== 'all') qs.set('category', libState.cat);
    if (libState.status !== 'all') qs.set('status', libState.status);
    if (libState.sort !== 'default') qs.set('sort', libState.sort);
    if (libState.q) qs.set('q', libState.q);
    if (libState.genre) qs.set('genre', libState.genre);
    if (libState.mark) qs.set('mark', libState.mark);
    return qs;
  };

  const fetchPage = (p) => {
    const qs = buildQs();
    qs.set('page', p);
    qs.set('limit', PAGE_SIZE);
    return api(`/api/library?${qs}`);
  };

  const render = () => {
    if (!document.contains(gridEl)) return;
    countEl.textContent =
      total > items.length
        ? `${items.length} of ${total} title${total === 1 ? '' : 's'}`
        : `${total} title${total === 1 ? '' : 's'}`;
    gridEl.innerHTML = items.length
      ? items.map(cardHTML).join('')
      : '<div class="empty">Nothing matches these filters.</div>';
    moreEl.hidden = items.length >= total;
    moreBtn.textContent = `Load more (${Math.max(0, total - items.length)} left)`;
  };

  async function loadGrid(silent = false) {
    if (!silent) gridEl.innerHTML = '<div class="loading">Loading&hellip;</div>';
    try {
      const res = await fetchPage(1);
      // a live refresh may have navigated away mid-flight
      if (!document.contains(gridEl)) return;
      page = 1;
      items = res.titles;
      total = res.total;
      render();
    } catch (err) {
      if (!silent) gridEl.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }

  moreBtn.onclick = async () => {
    moreBtn.disabled = true;
    try {
      const res = await fetchPage(page + 1);
      if (!document.contains(gridEl)) return;
      page = res.page;
      items.push(...res.titles);
      total = res.total;
      render();
    } catch (err) {
      toast(err.message);
    } finally {
      moreBtn.disabled = false;
    }
  };

  // the live-scan handler uses this to refresh the shelf without a flicker —
  // it re-fetches every page currently on screen, not just the first
  refreshGrid = async (silent = false) => {
    try {
      const pages = Array.from({ length: Math.max(1, page) }, (_, i) => i + 1);
      const results = await Promise.all(pages.map(fetchPage));
      if (!document.contains(gridEl)) return;
      items = results.flatMap((r) => r.titles);
      total = results[0]?.total ?? total;
      render();
    } catch {
      // keep showing what is already there
    }
  };

  // ---- genre filter: populated from the metadata the shelf already has.
  // The personal shelf marks (Favorites / Read later) live in this dropdown
  // too, as options with a "mark:" value prefix. ----
  const MARK_OPTIONS = [
    ['mark:favorite', '\u2605 Favorites'],
    ['mark:later', '\u{1F516} Read later'],
  ];
  async function loadGenres() {
    const qs = new URLSearchParams();
    if (libState.cat !== 'all') qs.set('category', libState.cat);
    try {
      const res = await api(`/api/genres?${qs}`);
      genreEl.innerHTML = '';
      const addOpt = (value, text) => {
        const o = document.createElement('option');
        o.value = value;
        o.textContent = text;
        genreEl.appendChild(o);
      };
      addOpt('', 'All genres');
      for (const [value, text] of MARK_OPTIONS) addOpt(value, text);
      for (const g of res.genres || []) addOpt(g.genre, `${g.genre} (${g.count})`);
    } catch {
      // keep the initial options (All genres + the two mark filters) — genre
      // filtering just stays unavailable until the API answers
    }
    const desired = libState.mark ? `mark:${libState.mark}` : libState.genre;
    genreEl.value = desired;
    if (genreEl.value !== desired) {
      // stale selection (e.g. a genre dropped out of the metadata) — clear it
      if (desired.startsWith('mark:')) libState.mark = '';
      else libState.genre = '';
    }
  }

  const renderTabs = () => {
    tabsEl.innerHTML = ['all', ...(categories || [])]
      .map(
        (c) =>
          `<button data-cat="${esc(c)}" class="${libState.cat === c ? 'active' : ''}">${
            c === 'all' ? 'All' : esc(c)
          }</button>`
      )
      .join('');
    for (const b of tabsEl.querySelectorAll('button')) {
      b.onclick = () => {
        libState.cat = b.dataset.cat;
        libState.genre = ''; // genres differ per category
        renderTabs();
        void loadGenres();
        loadGrid();
      };
    }
  };

  statusEl.onchange = () => {
    libState.status = statusEl.value;
    loadGrid();
  };
  genreEl.onchange = () => {
    const v = genreEl.value;
    if (v.startsWith('mark:')) {
      libState.mark = v.slice('mark:'.length);
      libState.genre = ''; // the dropdown picks one filter at a time
    } else {
      libState.genre = v;
      libState.mark = '';
    }
    loadGrid();
  };
  sortEl.onchange = () => {
    libState.sort = sortEl.value;
    loadGrid();
  };
  const debouncedSearch = debounce(() => {
    libState.q = searchEl.value.trim();
    loadGrid();
  }, 300);
  searchEl.oninput = debouncedSearch;

  // bulk metadata fetch: starts a background job on the server, then polls.
  // The "Re-fetch manga" repair button shares the same job and polling — it
  // just sends { force, category } so titles that already have metadata are
  // re-matched too.
  let metaPoll = null;
  const stopPolling = () => {
    if (metaPoll) clearInterval(metaPoll);
    metaPoll = null;
  };
  const pollMeta = (btn, idleLabel) => {
    stopPolling();
    metaPoll = setInterval(async () => {
      if (!document.contains(btn)) return stopPolling(); // user left the page
      let s;
      try {
        s = await api('/api/metadata/status');
      } catch {
        return; // keep polling
      }
      btn.textContent = s.total ? `⬇ ${s.done}/${s.total}` : '⬇ …';
      if (!s.running) {
        stopPolling();
        if (!s.total) toast(idleLabel === '⬇ Metadata' ? 'All metadata is up to date.' : 'Nothing to re-fetch.');
        else {
          const notFound = (s.noMatch?.length || 0) + (s.failed?.length || 0);
          toast(`Metadata: ${s.updated} updated, ${notFound} not found.`);
        }
        btn.textContent = idleLabel;
        btn.disabled = false;
        fetchAllBtn.disabled = false;
        refetchMangaBtn.disabled = false;
        loadGrid();
      }
    }, 1500);
  };
  const startMetaJob = async (btn, idleLabel, body) => {
    if (metaPoll) return toast('A metadata job is already running.');
    btn.disabled = true;
    try {
      const res = await api('/api/metadata/fetch-all', { method: 'POST', body });
      if (!res.started && !res.running) {
        toast(body ? 'No manga titles to re-fetch.' : 'No titles need metadata.');
        btn.disabled = false;
        return;
      }
      btn.textContent = '⬇ …';
      pollMeta(btn, idleLabel);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  };
  fetchAllBtn.onclick = () => startMetaJob(fetchAllBtn, '⬇ Metadata', undefined);
  refetchMangaBtn.onclick = () => {
    if (!confirm('Re-run metadata matching for every manga and magazine title?\n\nDescriptions that came from book or encyclopedia sources will be replaced by the matches the current chains trust; titles those chains do not know will lose their wrong description.')) return;
    startMetaJob(refetchMangaBtn, '⟳ Re-fetch manga & mags', { force: true, categories: ['Manga', 'Mags'] });
  };

  renderTabs();
  await loadGenres();
  await loadGrid();
}

// ---------------------------------------------------------------- title detail

async function renderTitleDetail(id) {
  view.innerHTML = '<div class="loading">Loading&hellip;</div>';
  let data;
  try {
    data = await api(`/api/title/${id}`);
  } catch (err) {
    view.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    return;
  }

  const t = data.title;
  const chapters = data.chapters || [];
  const p = t.progress;

  const cover = t.has_cover
    ? `<img src="/api/title/${t.id}/cover" alt="">`
    : `<span class="cover-ph">${esc(initials(t.title))}</span>`;

  view.innerHTML = `
    <div class="title-detail">
      <div class="td-cover">${cover}</div>
      <div class="td-info">
        <h1>${esc(t.title)}</h1>
        <div class="td-badges">
          <span class="badge">${esc(t.category)}</span>
          ${t.subcat ? `<span class="badge" title="Library group">${esc(t.subcat)}</span>` : ''}
          <span class="badge">${esc(kindLabel(t))}</span>
          ${t.meta_score != null ? `<span class="badge score" title="Mean user rating on AniList (0–100)">&#9733; ${t.meta_score}</span>` : ''}
          ${p?.finished ? '<span class="badge accent">&#10003; Finished</span>' : ''}
        </div>
        ${
          t.genres?.length
            ? `<div class="td-genres">${t.genres
                .map((g) => `<span class="badge genre" title="Genre from metadata">${esc(g)}</span>`)
                .join('')}</div>`
            : ''
        }
        ${
          p
            ? `<div class="td-progress">
                 <div class="pbar${p.finished ? ' done' : ''}"><div style="width:${Math.min(100, Math.max(0, p.percent || 0))}%"></div></div>
                 <div class="plabel">${progressLabel(t)}</div>
               </div>`
            : ''
        }
        <div class="td-actions">
          <a class="btn primary" href="#/read/${t.id}">${p && !p.finished ? '&#9654; Resume' : '&#9654; Read'}</a>
          <button class="btn" data-fetchmeta title="Look up a description, cover, genres and rating online (AniList, Open Library, Wikipedia, &hellip;)">&#x2b07; Fetch metadata</button>
          <button class="btn${t.marks?.favorite ? ' primary' : ''}" data-markfav
            title="${t.marks?.favorite ? 'Remove from favorites' : 'Add to favorites'}">${
            t.marks?.favorite ? '&#9733; Favorited' : '&#9734; Favorite'
          }</button>
          <button class="btn${t.marks?.later ? ' primary' : ''}" data-marklater
            title="${t.marks?.later ? 'Remove from read-later list' : 'Add to read-later list'}">${
            t.marks?.later ? '&#x1F516; In read-later' : '&#x1F516; Read later'
          }</button>
          ${!p?.finished ? '<button class="btn" data-read>&#10003; Mark as read</button>' : ''}
          ${p?.finished ? '<button class="btn" data-unread>&#9675; Mark as unread</button>' : ''}
          ${p && !p.finished ? '<button class="btn ghost" data-reset>&#x21ba; Reset</button>' : ''}
        </div>
        <div class="td-desc">${
          t.description
            ? esc(t.description)
            : '<span class="dim">No description yet — &#8220;Fetch metadata&#8221; looks one up automatically.</span>'
        }</div>
        ${t.meta_source ? `<div class="td-src dim">Metadata from ${esc(t.meta_source)}</div>` : ''}
        ${
          chapters.length > 0
            ? `<div class="td-chapters">
                 <h2>Chapters</h2>
                 <ol>${chapters
                   .map(
                     (c) =>
                       `<li>
                          <button class="ch-read${c.read ? ' on' : ''}" data-chread="${c.id}"
    title="${c.read ? 'Mark this chapter as unread' : 'Mark this chapter as read'}">${c.read ? '&#10003;' : ''}</button>
                          <a class="ch-link" href="#/read/${t.id}?ch=${c.id}" title="Open this chapter">
                            <span class="ch-title">${esc(c.title)}</span>
                            <span class="dim">${c.page_count ? `${c.page_count} pages` : esc(c.kind)}</span>
                          </a>
                        </li>`
                   )
                   .join('')}</ol>
               </div>`
            : ''
        }
      </div>
    </div>`;

  const fetchBtn = view.querySelector('[data-fetchmeta]');
  fetchBtn.onclick = async () => {
    fetchBtn.disabled = true;
    fetchBtn.innerHTML = 'Looking up&hellip;';
    try {
      const res = await api(`/api/title/${t.id}/metadata`, { method: 'POST' });
      toast(
        res.description
          ? `Updated from ${res.meta_source}${res.matched ? `: ${res.matched}` : ''}`
          : `No description found (${res.meta_source}).`
      );
      await renderTitleDetail(t.id);
    } catch (err) {
      toast(err.message);
      fetchBtn.disabled = false;
      fetchBtn.innerHTML = '&#x2b07; Fetch metadata';
    }
  };

  // personal marks: toggle via the API, then re-render with the new state
  const setMark = async (kind) => {
    try {
      const res = await api(`/api/title/${t.id}/mark`, { method: 'POST', body: { kind } });
      t.marks = res.marks;
      await renderTitleDetail(t.id);
    } catch (err) {
      toast(err.message);
    }
  };
  view.querySelector('[data-markfav]').onclick = () => setMark('favorite');
  view.querySelector('[data-marklater]').onclick = () => setMark('later');

  const readBtn = view.querySelector('[data-read]');
  if (readBtn) {
    readBtn.onclick = async () => {
      try {
        await api(`/api/title/${t.id}/finish`, { method: 'POST' });
        toast('Marked as read ✓');
        await renderTitleDetail(t.id);
      } catch (err) {
        toast(err.message);
      }
    };
  }

  const unreadBtn = view.querySelector('[data-unread]');
  if (unreadBtn) {
    unreadBtn.onclick = async () => {
      if (!confirm('Mark this title as unread? Your progress and chapter marks are cleared.')) return;
      try {
        await api(`/api/title/${t.id}/reset`, { method: 'POST' });
        toast('Marked as unread.');
        await renderTitleDetail(t.id);
      } catch (err) {
        toast(err.message);
      }
    };
  }

  // per-chapter read toggles in the chapter list
  for (const btn of view.querySelectorAll('[data-chread]')) {
    btn.onclick = async () => {
      const cid = btn.dataset.chread;
      const nowRead = !btn.classList.contains('on');
      btn.disabled = true;
      try {
        await api(`/api/title/${t.id}/chapters/${cid}/read`, {
          method: 'POST',
          body: { read: nowRead },
        });
        btn.classList.toggle('on', nowRead);
        btn.innerHTML = nowRead ? '&#10003;' : '';
        btn.title = nowRead ? 'Mark this chapter as unread' : 'Mark this chapter as read';
      } catch (err) {
        toast(err.message);
      } finally {
        btn.disabled = false;
      }
    };
  }

  const resetBtn = view.querySelector('[data-reset]');
  if (resetBtn) {
    resetBtn.onclick = async () => {
      if (!confirm('Reset your progress for this title?')) return;
      try {
        await api(`/api/title/${t.id}/reset`, { method: 'POST' });
        toast('Progress reset.');
        await renderTitleDetail(t.id);
      } catch (err) {
        toast(err.message);
      }
    };
  }
}

// ---------------------------------------------------------------- boot

document.getElementById('logoutBtn').onclick = async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  disconnectEvents();
  me = null;
  location.hash = '#/';
  await route();
};

// The rescan runs on a worker thread; the shelf updates itself live while
// it runs, so there is nothing to await here.
document.getElementById('rescanBtn').onclick = async () => {
  try {
    await api('/api/rescan', { method: 'POST' });
    toast('Rescan started — the shelf updates live.');
    categories = null;
  } catch (err) {
    if (err.status === 409) toast('A scan is already running.');
    else toast(`Rescan failed: ${err.message}`);
  }
};

async function init() {
  try {
    me = (await api('/api/me')).user;
  } catch {
    me = null;
  }
  window.addEventListener('hashchange', route);
  if (me) {
    connectEvents();
    syncScanBadge();
  }
  await route();
}

init();