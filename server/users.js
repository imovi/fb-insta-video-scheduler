import crypto from 'node:crypto';
import { db, now } from './db.js';

/**
 * Dashboard accounts.
 *
 * Three roles, each a superset of the one below it:
 *
 *   editor      — read everything, write captions, hashtags, links, presets and
 *                 the schedule. Cannot touch Facebook.
 *   admin       — the above, plus uploading, posting, deleting reels and
 *                 changing the Facebook token.
 *   superadmin  — the above, plus managing accounts and resetting passwords.
 *
 * Everyone can change their own password regardless of role.
 *
 * Passwords are stored only as scrypt hashes. The plain text exists just long
 * enough to be hashed — never in the database, never in a log.
 */

export const ROLES = ['superadmin', 'admin', 'editor'];

const ABILITIES = {
  editor: ['read', 'edit'],
  admin: ['read', 'edit', 'publish', 'credentials'],
  superadmin: ['read', 'edit', 'publish', 'credentials', 'users'],
};

export function can(role, ability) {
  return (ABILITIES[role] || []).includes(ability);
}

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'editor',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
`);

/* ------------------------------ hashing ---------------------------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(plain, salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** Constant-time verify. Any malformed stored hash simply fails to match. */
function matchesHash(plain, stored) {
  try {
    const [scheme, N, r, p, saltB64, keyB64] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;

    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(keyB64, 'base64');
    const actual = crypto.scryptSync(plain, salt, expected.length, {
      N: Number(N), r: Number(r), p: Number(p),
    });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/* ------------------------------ queries ---------------------------- */

const publicColumns = 'id, email, role, created_at, updated_at';

export function listUsers() {
  return db.prepare(`SELECT ${publicColumns} FROM users ORDER BY role, email`).all();
}

export function getUser(id) {
  return db.prepare(`SELECT ${publicColumns} FROM users WHERE id = ?`).get(id) || null;
}

export function countUsers() {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
}

function countSuperAdmins() {
  return db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'superadmin'").get().n;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/**
 * A password long enough to survive the internet. Nothing clever about the
 * character classes — length is what actually matters.
 */
function assertUsablePassword(plain) {
  if (typeof plain !== 'string' || plain.length < 10) {
    throw new Error('Password must be at least 10 characters.');
  }
}

export function createUser({ email, password, role = 'editor' }) {
  const clean = normalizeEmail(email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) throw new Error('Enter a valid email address.');
  if (!ROLES.includes(role)) throw new Error(`Unknown role: ${role}`);
  assertUsablePassword(password);

  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(clean)) {
    throw new Error('An account with that email already exists.');
  }

  const ts = now();
  const info = db
    .prepare(`INSERT INTO users (email, password_hash, role, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?)`)
    .run(clean, hashPassword(password), role, ts, ts);

  return getUser(info.lastInsertRowid);
}

/** Returns the public user record on success, null on any failure. */
export function authenticate(email, password) {
  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(normalizeEmail(email));
  if (!row) {
    // Hash anyway so a missing account does not answer faster than a wrong
    // password — otherwise the timing alone reveals which emails exist.
    hashPassword(String(password ?? ''));
    return null;
  }
  if (!matchesHash(String(password ?? ''), row.password_hash)) return null;
  return getUser(row.id);
}

export function setPassword(id, password) {
  assertUsablePassword(password);
  const changed = db
    .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(hashPassword(password), now(), id).changes;
  if (!changed) throw new Error('Account not found.');
  return getUser(id);
}

/** Self-service change — requires the current password, so a borrowed session
 *  cannot lock the real owner out. */
export function changeOwnPassword(id, currentPassword, newPassword) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new Error('Account not found.');
  if (!matchesHash(String(currentPassword ?? ''), row.password_hash)) {
    throw new Error('Current password is wrong.');
  }
  return setPassword(id, newPassword);
}

export function setRole(id, role) {
  if (!ROLES.includes(role)) throw new Error(`Unknown role: ${role}`);
  const target = getUser(id);
  if (!target) throw new Error('Account not found.');

  // Never leave the system without someone who can manage accounts.
  if (target.role === 'superadmin' && role !== 'superadmin' && countSuperAdmins() <= 1) {
    throw new Error('This is the only super admin — promote someone else first.');
  }

  db.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(role, now(), id);
  return getUser(id);
}

export function deleteUser(id) {
  const target = getUser(id);
  if (!target) throw new Error('Account not found.');
  if (target.role === 'superadmin' && countSuperAdmins() <= 1) {
    throw new Error('This is the only super admin — it cannot be deleted.');
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  return { id };
}

/**
 * Creates the first super admin from .env on an empty database, then never
 * again — later edits to .env do not silently reset a live account.
 * Returns a short note for the startup log, or null when nothing was done.
 */
export function seedSuperAdmin() {
  if (countUsers() > 0) return null;

  const email = process.env.SUPERADMIN_EMAIL;
  const password = process.env.SUPERADMIN_PASSWORD;
  if (!email || !password) return null;

  const user = createUser({ email, password, role: 'superadmin' });
  return `Created the first super admin: ${user.email}`;
}
