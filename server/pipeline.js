/**
 * Background pipeline.
 *
 * The HTTP server comes up first and is fully usable immediately. Folder
 * parsing then runs on a dedicated worker thread (scan-worker.js) — a
 * parallel walk with batched writes — and metadata lookups run on a second
 * worker thread (metadata-worker.js), paced politely for the public APIs.
 * Neither blocks the site.
 *
 * Progress is logged by the workers and pushed to connected browsers over
 * SSE (GET /api/events), so the shelf updates live while the scan runs.
 */
import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, logError } from './log.js';
import { config } from './config.js';
import { q } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- SSE hub

const sseClients = new Set();

/** Express handler for GET /api/events — keeps the connection open. */
export function sseHandler(req, res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write('retry: 3000\n\n');
  const client = { res };
  sseClients.add(client);
  req.on('close', () => sseClients.delete(client));
}

// Heartbeat so idle connections survive proxies.
setInterval(() => {
  for (const c of sseClients) {
    try {
      c.res.write(': ping\n\n');
    } catch {
      // connection dropped; removed on 'close'
    }
  }
}, 25000).unref();

/** Send an event to every connected browser. */
export function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) {
    try {
      c.res.write(payload);
    } catch {
      // ignore — 'close' will clean up
    }
  }
}

// ---------------------------------------------------------------- scan worker

export const scanState = { running: false, titles: 0, missing: 0 };

let scanWorker = null;

/**
 * Start a background scan on its own thread. Returns false when a scan is
 * already running. Events are logged by the worker, broadcast to browsers,
 * and (for fresh titles) queued for metadata lookup.
 */
export function startScan() {
  if (scanWorker) return false;
  scanState.running = true;
  scanState.titles = 0;
  scanState.missing = 0;
  log('scan', 'starting background scan on a worker thread …');

  // TX_LOG_ROLE gives each thread its own transaction log, so compaction can
  // never race with another thread's appends (env replaces — spread process.env)
  scanWorker = new Worker(path.join(__dirname, 'scan-worker.js'), {
    env: { ...process.env, TX_LOG_ROLE: 'scan' },
  });

  scanWorker.on('message', (ev) => {
    if (ev.type === 'title') {
      scanState.titles++;
      // Auto-metadata: a freshly scanned title without a synopsis is looked
      // up on the metadata worker right away (can be disabled with
      // AUTO_METADATA=false).
      if (config.autoMetadata) autoEnqueueMetadata(ev.id);
    } else if (ev.type === 'missing') {
      scanState.missing++;
    } else if (ev.type === 'exit') {
      scanWorker = null;
      scanState.running = false;
      if (!ev.ok) logError('scan', 'worker reported a failure', ev.error);
      log('scan', ev.ok ? 'scan complete' : 'scan ended with errors (see log above)');
    }
    broadcast('scan', ev);
  });

  scanWorker.on('error', (err) => {
    logError('scan', 'scan worker crashed', err);
    scanWorker = null;
    scanState.running = false;
    broadcast('scan', { type: 'error', message: err.message });
  });

  return true;
}

// ---------------------------------------------------------------- metadata worker

let metaWorker = null;
const inFlight = new Set(); // ids queued or being fetched right now
// id -> Set of { resolve, reject, timer } for waiting single-title requests
const requestWaiters = new Map();

// The "current bulk job": only the ids that were enqueued as part of it are
// counted, so concurrent auto-fetches can't push done past total.
export const metaJob = { ids: new Set(), done: 0, updated: 0, noMatch: [], failed: [] };

/** Start a new bulk-job window (called when a fetch-all starts). */
export function resetMetaJob() {
  metaJob.ids = new Set();
  metaJob.done = 0;
  metaJob.updated = 0;
  metaJob.noMatch = [];
  metaJob.failed = [];
}

export function metadataStatus() {
  return {
    running: inFlight.size > 0,
    total: metaJob.ids.size,
    done: metaJob.done,
    updated: metaJob.updated,
    noMatch: metaJob.noMatch,
    failed: metaJob.failed,
  };
}

/**
 * Emergency exit for a wedged metadata worker: kills the thread and clears
 * every queued/in-flight bit of state. Every network call in the chain has a
 * hard timeout, so a worker that goes silent without crashing is a wedged
 * thread — and there is no other way to recover it short of restarting the
 * whole server. Single-title waiters are rejected, the bulk-job window is
 * reset, and the next fetch/rescan spawns a fresh worker.
 */
export function restartMetadataWorker() {
  const before = metadataStatus();
  const old = metaWorker;
  metaWorker = null;
  inFlight.clear();
  for (const waiters of requestWaiters.values()) {
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.reject(new Error('Metadata worker was restarted.'));
    }
  }
  requestWaiters.clear();
  resetMetaJob();
  if (old) {
    // Detach handlers before killing the thread so its exit/error events can't
    // reach failWorker and wipe the state of a worker already respawned.
    old.removeAllListeners();
    void old.terminate().catch(() => {});
  }
  return { before, killed: !!old };
}

function ensureMetaWorker() {
  if (metaWorker) return metaWorker;
  metaWorker = new Worker(path.join(__dirname, 'metadata-worker.js'), {
    env: { ...process.env, TX_LOG_ROLE: 'metadata' },
  });

  metaWorker.on('message', (msg) => {
    if (msg.type === 'result') {
      inFlight.delete(msg.id);
      if (metaJob.ids.has(msg.id)) {
        metaJob.done++;
        if (msg.result) metaJob.updated++;
        else if (msg.error) metaJob.failed.push({ id: msg.id, title: msg.title, error: msg.error });
        else metaJob.noMatch.push({ id: msg.id, title: msg.title });
      }

      // wake up any single-title requests waiting for this id
      const waiters = requestWaiters.get(msg.id);
      if (waiters) {
        for (const w of waiters) {
          clearTimeout(w.timer);
          w.resolve(msg);
        }
        requestWaiters.delete(msg.id);
      }
      broadcast('metadata', {
        type: 'result',
        id: msg.id,
        title: msg.title,
        updated: !!msg.result,
        error: msg.error || null,
      });
    } else if (msg.type === 'idle') {
      broadcast('metadata', { type: 'idle' });
    }
  });

  // If the worker dies, wake everyone waiting on it and forget its queue —
  // the next request simply spawns a fresh worker.
  const failWorker = (err) => {
    if (!metaWorker) return;
    logError('metadata', 'metadata worker failed', err);
    for (const waiters of requestWaiters.values()) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(new Error(`Metadata worker failed: ${err.message}`));
      }
    }
    requestWaiters.clear();
    inFlight.clear();
    metaWorker = null;
  };
  metaWorker.on('error', (err) => failWorker(err));
  metaWorker.on('exit', (code) => failWorker(new Error(`exited with code ${code}`)));

  return metaWorker;
}

/**
 * Queue metadata lookups (deduplicated against in-flight ids). With
 * `job: true` the ids belong to the current bulk job and count toward its
 * progress; auto-fetches stay outside the job window.
 */
export function enqueueMetadata(ids, { job = false } = {}) {
  const fresh = [...new Set(ids)].filter((id) => !inFlight.has(id));
  if (!fresh.length) return 0;
  for (const id of fresh) inFlight.add(id);
  if (job) for (const id of fresh) metaJob.ids.add(id);
  const worker = ensureMetaWorker();
  for (const id of fresh) worker.postMessage({ type: 'fetch', id });
  return fresh.length;
}

/** Auto-metadata for a scanned title: only if it still lacks everything. */
function autoEnqueueMetadata(id) {
  try {
    const t = q.get('SELECT description, meta_source, meta_manual_at FROM titles WHERE id = ?', id);
    if (t && !t.description && !t.meta_source && !t.meta_manual_at) enqueueMetadata([id]);
  } catch (err) {
    logError('metadata', `could not check title ${id} for auto-fetch`, err);
  }
}

/**
 * Fetch metadata for one title and wait for the worker's result — used by
 * the "Fetch metadata" button on the title page. Several waiters for the
 * same title share one lookup.
 */
export function fetchOneMetadata(id) {
  return new Promise((resolve, reject) => {
    const entry = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const waiters = requestWaiters.get(id);
        if (waiters) waiters.delete(entry);
        reject(new Error('Metadata lookup timed out.'));
      }, 120000),
    };
    if (!requestWaiters.has(id)) requestWaiters.set(id, new Set());
    requestWaiters.get(id).add(entry);

    if (!inFlight.has(id)) {
      inFlight.add(id);
      ensureMetaWorker().postMessage({ type: 'fetch', id });
    }
  });
}