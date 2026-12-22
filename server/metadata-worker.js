/**
 * Metadata worker thread.
 *
 * Looks up descriptions, covers, genres and ratings on its own thread. Several
 * titles are in flight at once (METADATA_CONCURRENCY, default 4) — but each public
 * API has its own minimum gap between calls (see metadata.js), so politeness
 * no longer depends on one slow queue. The main thread feeds it work with
 * { type: 'fetch', id } messages (automatically for freshly scanned titles,
 * and for the "Fetch metadata" buttons); results and errors are logged here
 * and posted back to the main thread.
 */
import { parentPort } from 'node:worker_threads';
import { fetchMetadata } from './metadata.js';
import { q } from './db.js';
import { log, logError } from './log.js';
import { config } from './config.js';

const concurrency = Math.min(
  16,
  Math.max(1, Number(config.metadataConcurrency) || 4)
);
const delayMs =
  Number.isFinite(config.metadataDelayMs) && config.metadataDelayMs >= 0
    ? config.metadataDelayMs
    : 250;

const queue = [];
let active = 0;
let idleSent = true;

parentPort.on('message', (msg) => {
  if (msg && msg.type === 'fetch' && Number.isInteger(msg.id)) {
    queue.push(msg.id);
    void pump();
  }
});

/** Start as many lookups as the pool allows; each one refills its slot. */
function pump() {
  if (idleSent && queue.length) {
    idleSent = false;
    log('metadata', `worker started — ${concurrency} titles in flight, ${delayMs} ms stagger`);
  }
  while (queue.length && active < concurrency) {
    const id = queue.shift();
    active++;
    void handle(id).finally(() => {
      active--;
      if (queue.length) pump();
      else if (active === 0 && !idleSent) {
        idleSent = true;
        log('metadata', 'queue empty — idle');
        parentPort.postMessage({ type: 'idle' });
      }
    });
  }
}

async function handle(id) {
  let title = `#${id}`;
  let result = null;
  let error = null;
  try {
    const row = q.get('SELECT title FROM titles WHERE id = ?', id);
    if (!row) throw new Error('title no longer exists');
    title = row.title;
    log('metadata', `looking up "${title}" …`);
    result = await fetchMetadata(id);
    if (result) {
      log(
        'metadata',
        `"${title}": matched ${result.matched || '?'} on ${result.meta_source}` +
          `${result.description ? '' : ' (no synopsis found)'}` +
          `${result.genres?.length ? `, genres: ${result.genres.join(', ')}` : ''}` +
          `${result.rating != null ? `, rating: ${result.rating}` : ''}` +
          `${result.has_cover ? ', cover present' : ''}`
      );
    } else {
      log('metadata', `"${title}": no match on any source — left untouched`);
    }
  } catch (err) {
    error = err.message;
    logError('metadata', `lookup failed for "${title}"`, err);
  }
  parentPort.postMessage({ type: 'result', id, title, result, error });
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
}