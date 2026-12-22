/**
 * Metadata worker thread.
 *
 * Looks up descriptions + covers on its own thread — one title at a time,
 * with a pause between titles (METADATA_DELAY_MS, default 1s) so the public
 * APIs are treated politely. The main thread feeds it work with
 * { type: 'fetch', id } messages (automatically for freshly scanned titles,
 * and for the "Fetch metadata" buttons); results and errors are logged here
 * and posted back to the main thread.
 */
import { parentPort } from 'node:worker_threads';
import { fetchMetadata } from './metadata.js';
import { q } from './db.js';
import { log, logError } from './log.js';
import { config } from './config.js';

const delayMs =
  Number.isFinite(config.metadataDelayMs) && config.metadataDelayMs >= 0
    ? config.metadataDelayMs
    : 1000;

const queue = [];
let running = false;

parentPort.on('message', (msg) => {
  if (msg && msg.type === 'fetch' && Number.isInteger(msg.id)) {
    queue.push(msg.id);
    if (!running) void run();
  }
});

async function run() {
  running = true;
  log('metadata', `worker started — ${delayMs} ms pause between lookups`);
  while (queue.length) {
    const id = queue.shift();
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
    if (queue.length) await new Promise((r) => setTimeout(r, delayMs));
  }
  running = false;
  log('metadata', 'queue empty — idle');
  parentPort.postMessage({ type: 'idle' });
}