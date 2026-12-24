import crypto from 'node:crypto';
import { q } from './db.js';
import { config } from './config.js';

const COOKIE_NAME = 'shelfreader_session';

// ---------- passwords (scrypt, zero external deps) ----------

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hash] = parts;
  let candidate;
  try {
    candidate = crypto.scryptSync(password, salt, 64);
  } catch {
    return false;
  }
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// ---------- sessions ----------

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + config.sessionDays * 24 * 60 * 60 * 1000;
  q.run(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    token,
    userId,
    now,
    expiresAt
  );
  // opportunistic cleanup
  q.run('DELETE FROM sessions WHERE expires_at < ?', now);
  return { token, expiresAt };
}

export function destroySession(token) {
  if (token) q.run('DELETE FROM sessions WHERE token = ?', token);
}

export function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      out[name] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

export function setSessionCookie(res, token, expiresAt) {
  const attrs = [
    `${COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

export function clearSessionCookie(res) {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
  );
}

// ---------- middleware ----------

export function requireAuth(req, res, next) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token) return res.status(401).json({ error: 'Please log in.' });
  const now = Date.now();
  const row = q.get(
    `SELECT s.token, u.id, u.username
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > ?`,
    token,
    now
  );
  if (!row) return res.status(401).json({ error: 'Session expired. Please log in again.' });
  req.user = { id: row.id, username: row.username };
  req.sessionToken = row.token;
  next();
}

/**
 * Auth for the metadata-manipulation routes: a session cookie works as usual,
 * and when an API key is configured (`SHELFREADER_API_KEY`) the `X-API-KEY`
 * header (or `Authorization: Bearer <key>`) is accepted too — so scripts can
 * fix metadata without a browser session. API-key callers get a placeholder
 * user; these routes never touch per-user data (progress/marks stay
 * session-only).
 */
export function requireMetaAuth(req, res, next) {
  const key = config.apiKey;
  if (key) {
    const headerKey = req.headers['x-api-key'];
    const bearer = /^Bearer\s+(\S+)/i.exec(req.headers.authorization || '');
    const candidate =
      typeof headerKey === 'string' && headerKey ? headerKey : bearer ? bearer[1] : null;
    if (candidate && safeEquals(candidate, key)) {
      req.user = { id: null, username: 'api' };
      req.viaApiKey = true;
      return next();
    }
  }
  return requireAuth(req, res, next);
}

function safeEquals(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}