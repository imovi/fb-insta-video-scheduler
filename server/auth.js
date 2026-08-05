import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { getUser, countUsers } from './users.js';

/**
 * Sessions for the dashboard.
 *
 * The session is a signed cookie holding a user id, not a server-side table, so
 * a restart (pm2, systemd, a deploy) does not log anyone out. Roles are read
 * from the database on every request, so demoting or deleting someone takes
 * effect immediately rather than when their cookie expires.
 *
 * With no accounts created yet the gate stays open — that is the local
 * single-user case. index.js refuses to bind to a public address in that state.
 */

const COOKIE_NAME = 'reels_session';
const SESSION_DAYS = 14;
const SECRET_PATH = path.join(DATA_DIR, 'session-secret');

/**
 * Wrong-password attempts per IP, so passwords cannot be brute-forced.
 *
 * Per IP rather than per email: guessing runs through addresses as readily as
 * through passwords, and locking an account by name would let anyone lock the
 * owner out by typing their address wrong five times.
 *
 * Held in memory, so a restart clears every lockout. That is the escape hatch
 * for the one case the unban button cannot cover — the only super admin locked
 * out at their own address, with no second machine to unban from.
 */
const attempts = new Map();
export const MAX_ATTEMPTS = 5;
export const LOCKOUT_MS = 20 * 60 * 1000;

let cachedSecret = null;

/**
 * The key that signs session cookies. Taken from SESSION_SECRET when set;
 * otherwise generated once into data/ (gitignored) so sessions survive
 * restarts. Deleting that file logs every browser out.
 */
function secret() {
  if (cachedSecret) return cachedSecret;

  if (process.env.SESSION_SECRET) {
    cachedSecret = Buffer.from(process.env.SESSION_SECRET, 'utf8');
    return cachedSecret;
  }

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(SECRET_PATH)) {
    cachedSecret = fs.readFileSync(SECRET_PATH);
  } else {
    cachedSecret = crypto.randomBytes(32);
    fs.writeFileSync(SECRET_PATH, cachedSecret, { mode: 0o600 });
  }
  return cachedSecret;
}

/** Login is required as soon as a single account exists. */
export function isEnabled() {
  return countUsers() > 0;
}

function sign(payload) {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
}

/** Constant-time compare that also tolerates different lengths. */
function sameString(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

/* ---------------------------- brute force -------------------------- */

export function isLockedOut(ip) {
  const record = attempts.get(ip);
  if (!record) return false;
  if (Date.now() - record.last > LOCKOUT_MS) {
    attempts.delete(ip);
    return false;
  }
  return record.count >= MAX_ATTEMPTS;
}

export function noteFailure(ip) {
  const record = attempts.get(ip) || { count: 0, last: 0 };
  attempts.set(ip, { count: record.count + 1, last: Date.now() });
}

export function clearFailures(ip) {
  attempts.delete(ip);
}

/** How much of the lockout is left, in whole minutes. 0 when not locked out. */
export function lockoutMinutesLeft(ip) {
  const record = attempts.get(ip);
  if (!record || record.count < MAX_ATTEMPTS) return 0;
  const left = LOCKOUT_MS - (Date.now() - record.last);
  return left > 0 ? Math.ceil(left / 60_000) : 0;
}

/**
 * Everyone currently shut out, for the super admin to look at and let back in.
 *
 * Expired entries are dropped on the way past rather than by a timer: this is
 * read whenever the Accounts panel is open, which is often enough, and a
 * sweeper for a map that holds a handful of rows would be more moving parts
 * than the problem deserves.
 */
export function listLockouts() {
  const out = [];
  for (const [ip, record] of attempts) {
    const age = Date.now() - record.last;
    if (age > LOCKOUT_MS) {
      attempts.delete(ip);
      continue;
    }
    if (record.count < MAX_ATTEMPTS) continue;
    out.push({
      ip,
      attempts: record.count,
      lastAt: Math.floor(record.last / 1000),
      minutesLeft: Math.ceil((LOCKOUT_MS - age) / 60_000),
    });
  }
  return out.sort((a, b) => b.lastAt - a.lastAt);
}

/** Lets one address try again straight away. Returns false if it was not held. */
export function unlock(ip) {
  return attempts.delete(ip);
}

/* ------------------------------ sessions --------------------------- */

export function startSession(req, res, userId) {
  const expires = Date.now() + SESSION_DAYS * 86400_000;
  const payload = `${userId}.${expires}`;
  res.cookie(COOKIE_NAME, `${payload}.${sign(payload)}`, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,        // becomes true once it is behind HTTPS
    maxAge: SESSION_DAYS * 86400_000,
    path: '/',
  });
}

export function endSession(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

/**
 * The signed-in user for this request, or null.
 *
 * Returns a synthetic `local` owner when no accounts exist yet, so a fresh
 * install still works on localhost without a login.
 */
export function currentUser(req) {
  if (!isEnabled()) {
    return { id: 0, email: 'local', role: 'superadmin', local: true };
  }

  const raw = readCookie(req, COOKIE_NAME);
  if (!raw) return null;

  const cut = raw.lastIndexOf('.');
  if (cut === -1) return null;

  const payload = raw.slice(0, cut);
  if (!sameString(raw.slice(cut + 1), sign(payload))) return null;

  const [userId, expires] = payload.split('.');
  if (!(Number(expires) > Date.now())) return null;

  // Read the role fresh — a deleted or demoted account loses access at once.
  return getUser(Number(userId));
}
