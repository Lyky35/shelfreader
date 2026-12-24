/**
 * Scan worker thread.
 *
 * Parses the library folders on its own thread — the HTTP server stays free
 * and responsive while this runs. The walk is parallel (SCAN_CONCURRENCY
 * folders/archives in flight) and titles are written in batches (INGEST_BATCH
 * per transaction); TITLE_DELAY_MS (default 0) optionally pauses between
 * batches. Every step and every error is logged; progress events are posted
 * to the main thread, which pushes them to connected browsers so the shelf
 * updates live.
 */
import { parentPort } from 'node:worker_threads';
import { scanLibraryStream } from './scanner.js';
import { log, logError } from './log.js';
import { config } from './config.js';

const delayMs =
  Number.isFinite(config.titleDelayMs) && config.titleDelayMs >= 0 ? config.titleDelayMs : 0;

(async () => {
  log('scan', `worker started — library: ${config.libraryDir}, ${delayMs} ms pause between titles`);
  try {
    for await (const ev of scanLibraryStream(delayMs)) {
      switch (ev.type) {
        case 'start':
          log('scan', `categories: ${ev.categories.length ? ev.categories.join(', ') : '(none)'}`);
          break;
        case 'title':
          log(
            'scan',
            `${ev.action === 'added' ? 'new    ' : 'updated'} ${ev.category}/${ev.title}` +
              ` — ${ev.chapterCount} chapter(s)${ev.hasCover ? ', cover on disk' : ''}` +
              `${ev.subcat ? ` [${ev.subcat}]` : ''}`
          );
          break;
        case 'missing':
          log('scan', `marked missing  ${ev.title} — file not on disk (row kept, shelf hides it)`);
          break;
        case 'skipped':
          log(
            'scan',
            `skipped  ${ev.category}/${ev.title} — last change ` +
              `${ev.ageMs < 0 ? 'in the future (clock skew?)' : `${Math.round(ev.ageMs / 1000)}s ago`}, still writing?`
          );
          break;
        case 'settle':
          log(
            'scan',
            `settle pass ${ev.pass}/${ev.maxPasses}: waiting ${Math.round(ev.waitMs / 1000)}s, ` +
              `then re-checking ${ev.count} skipped title(s)`
          );
          break;
        case 'gone':
          log('scan', `dropped  "${ev.title}" (${ev.category}) — no longer readable as a title`);
          break;
        case 'deferred-missing':
          log(
            'scan',
            `not marking ${ev.count} title(s) from ${ev.category} as missing — ` +
              `library changed ${Math.round(ev.ageMs / 1000)}s ago`
          );
          break;
        case 'title-error':
          // full query + error are in error.log; keep the scan going
          logError('scan', `could not record "${ev.title}" (${ev.category}) — skipped`, ev.error);
          break;
        case 'done':
          log(
            'scan',
            `finished — ${ev.summary.titles} new title(s), ${ev.summary.chapters} new chapter(s), ` +
              `${ev.summary.missing} marked missing (rows kept)`
          );
          break;
      }
      parentPort.postMessage(ev);
    }
    parentPort.postMessage({ type: 'exit', ok: true });
  } catch (err) {
    logError('scan', 'scan failed', err);
    parentPort.postMessage({ type: 'exit', ok: false, error: err.message });
  }
})();