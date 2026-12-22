/** Timestamped console logging. Docker (and any supervisor) captures stdout. */

const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

export function log(scope, msg) {
  console.log(`[${ts()}] [${scope}] ${msg}`);
}

export function logError(scope, msg, err) {
  const detail = err ? (err.stack || err.message || String(err)) : '';
  console.error(`[${ts()}] [${scope}] ${msg}${detail ? `: ${detail}` : ''}`);
}