import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const CRED_PATH = path.join(DATA_DIR, 'credentials.json');

/**
 * Every secret this app holds comes from one of two places:
 *
 *   1. data/credentials.json — saved from the dashboard. Takes priority, so
 *      pasting a fresh token in the UI immediately replaces the old one.
 *   2. .env — the fallback, for people who prefer editing files.
 *
 * data/ is gitignored, so a token saved from the dashboard never lands in
 * version control.
 *
 * Each integration gets its own nested object, which is why reading is split
 * up. Facebook's fields used to sit at the top level because they were there
 * first; pageStore() below moves them into `pages` and explains what happens to
 * the originals.
 */
function readStore() {
  if (!fs.existsSync(CRED_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
  } catch {
    // A half-written file must not take the dashboard down with it — the
    // .env fallbacks below still work, and saving again repairs it.
    return {};
  }
}

/**
 * Merges a patch into the stored file, keeping everything else.
 *
 * Read-modify-write rather than overwrite: the Facebook token, the AI key and
 * the Telegram bot all live in this one file, and saving one of them must not
 * quietly drop the other two.
 */
function writeStore(patch) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const next = { ...readStore(), ...patch };
  // 0600: this file is the Page token, the API key and the bot token in one
  // place. On a shared box the default 0644 would let any account read it.
  fs.writeFileSync(CRED_PATH, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

/* ------------------------------------------------------------------ *
 * Facebook Page tokens.
 *
 * One token per Page, kept in a map under `pages` and keyed by the **Facebook
 * Page id** — not by the config slug. The slug is a display name that can be
 * renamed; the Facebook id is what a token actually belongs to, and pairing
 * them any other way is how a video ends up on the wrong Page.
 * ------------------------------------------------------------------ */

/**
 * The token map, upgrading a flat single-Page store on the way past.
 *
 * The old top-level `pageId` / `token` / `pageName` are copied into the map and
 * then deliberately **left where they are**. This runs on a machine that posts
 * unattended: if the code is ever rolled back to a version that only knows the
 * flat fields, it has to still find its token. They stop being read the moment
 * `pages` exists, and savePageToken clears them once a fresh token has been
 * written for that Page, so there is never a stale second copy to pick.
 */
function pageStore() {
  const stored = readStore();
  if (stored.pages && typeof stored.pages === 'object') return stored.pages;

  if (stored.pageId && stored.token) {
    const pages = {
      [String(stored.pageId).trim()]: {
        token: stored.token,
        name: stored.pageName || '',
        savedAt: stored.savedAt || null,
      },
    };
    writeStore({ pages });
    return pages;
  }
  return {};
}

/**
 * The token for one Facebook Page, or an empty one.
 *
 * There is no "and otherwise the first Page" here on purpose. A caller that
 * cannot say which Page it means has a bug, and the cost of guessing is a reel
 * published to somebody else's audience, which cannot be taken back.
 *
 * The .env fallback survives, but only answers for the exact Page it names.
 */
export function loadPageToken(fbPageId) {
  const id = String(fbPageId || '').trim();
  if (!id) throw new Error('loadPageToken needs a Facebook Page id.');

  const entry = pageStore()[id] || {};
  const envId = String(process.env.FB_PAGE_ID || '').trim();
  const envToken = process.env.FB_PAGE_ACCESS_TOKEN || '';

  if (entry.token) {
    return { pageId: id, token: entry.token, name: entry.name || '', source: 'dashboard', savedAt: entry.savedAt || null };
  }
  if (envToken && envId === id) {
    return { pageId: id, token: envToken, name: entry.name || '', source: '.env', savedAt: null };
  }
  return { pageId: id, token: '', name: entry.name || '', source: 'none', savedAt: null };
}

export function savePageToken({ pageId, token, name }) {
  const id = String(pageId || '').trim();
  if (!id) throw new Error('Page ID is required.');
  if (!token?.trim()) throw new Error('Page access token is required.');

  const pages = { ...pageStore() };
  pages[id] = {
    token: token.trim(),
    name: name?.trim() || pages[id]?.name || '',
    savedAt: new Date().toISOString(),
  };

  const patch = { pages };
  // A fresh token for the Page the flat fields described makes those fields a
  // stale duplicate. See pageStore() for why they were kept until now.
  const stored = readStore();
  if (String(stored.pageId || '').trim() === id) {
    Object.assign(patch, { pageId: '', token: '', pageName: '', savedAt: null });
  }
  writeStore(patch);

  return loadPageToken(id);
}

/**
 * Forgets one Page's token, leaving every other Page — and the AI key and the
 * Telegram bot, which share this file — untouched.
 */
export function removePageToken(fbPageId) {
  const id = String(fbPageId || '').trim();
  const pages = { ...pageStore() };
  delete pages[id];

  const patch = { pages };
  const stored = readStore();
  if (String(stored.pageId || '').trim() === id) {
    Object.assign(patch, { pageId: '', token: '', pageName: '', savedAt: null });
  }
  writeStore(patch);
  return listPageCredentials();
}

/** Every stored Page token, masked — safe to hand to the browser. */
export function listPageCredentials() {
  const pages = pageStore();
  const list = Object.entries(pages).map(([pageId, entry]) => ({
    pageId,
    name: entry.name || '',
    token: maskToken(entry.token || ''),
    source: 'dashboard',
    savedAt: entry.savedAt || null,
  }));

  const envId = String(process.env.FB_PAGE_ID || '').trim();
  const envToken = process.env.FB_PAGE_ACCESS_TOKEN || '';
  if (envToken && envId && !pages[envId]) {
    list.push({ pageId: envId, name: '', token: maskToken(envToken), source: '.env', savedAt: null });
  }
  return list;
}

/**
 * The single-Page reader the rest of the server still calls.
 *
 * Temporary: every caller gets converted to loadPageToken in stage 2 of
 * MULTI-PAGE-PLAN.md and this goes. Until then it answers only while there is
 * exactly one Page, and throws the moment a second one exists rather than
 * quietly returning the first — a caller that has not been converted yet must
 * fail loudly, not post to whichever Page happened to be stored first.
 */
export function loadCredentials() {
  const entries = Object.entries(pageStore());
  if (entries.length > 1) {
    throw new Error('loadCredentials() is ambiguous with more than one Page — use loadPageToken(fbPageId).');
  }

  const [storedId, entry] = entries[0] || ['', {}];
  const pageId = storedId || process.env.FB_PAGE_ID || '';
  const token = entry?.token || process.env.FB_PAGE_ACCESS_TOKEN || '';

  return {
    pageId,
    token,
    pageName: entry?.name || '',
    source: entry?.token ? 'dashboard' : (process.env.FB_PAGE_ACCESS_TOKEN ? '.env' : 'none'),
    savedAt: entry?.savedAt || null,
  };
}

export function saveCredentials({ pageId, token, pageName }) {
  savePageToken({ pageId, token, name: pageName });
  return loadCredentials();
}

export function clearCredentials() {
  const { pageId } = loadCredentials();
  if (pageId) removePageToken(pageId);
  return loadCredentials();
}

/* ------------------------------------------------------------------ *
 * The other integrations.
 *
 * Same two-places rule as Facebook: whatever the dashboard saved wins, .env
 * is the fallback, and `source` says which one answered so the UI can show
 * "from .env" instead of an empty box that looks unconfigured.
 * ------------------------------------------------------------------ */

/** The Anthropic key used to write captions. */
export function loadAnthropic() {
  const stored = readStore().anthropic || {};
  const apiKey = stored.apiKey || process.env.ANTHROPIC_API_KEY || '';
  return {
    apiKey,
    source: stored.apiKey ? 'dashboard' : (process.env.ANTHROPIC_API_KEY ? '.env' : 'none'),
    savedAt: stored.savedAt || null,
  };
}

export function saveAnthropic(apiKey) {
  if (!apiKey?.trim()) throw new Error('An API key is required.');
  writeStore({ anthropic: { apiKey: apiKey.trim(), savedAt: new Date().toISOString() } });
  return loadAnthropic();
}

export function clearAnthropic() {
  writeStore({ anthropic: {} });
  return loadAnthropic();
}

/**
 * The Telegram bot that carries backups and notifications.
 *
 * Two values, and both are needed: the token says which bot speaks, the chat id
 * says who it speaks to. A bot with no chat id can be verified and still cannot
 * send anything, so they are stored and checked together.
 */
export function loadTelegram() {
  const stored = readStore().telegram || {};
  const botToken = stored.botToken || process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = String(stored.chatId || process.env.TELEGRAM_CHAT_ID || '');
  return {
    botToken,
    chatId,
    source: stored.botToken ? 'dashboard' : (process.env.TELEGRAM_BOT_TOKEN ? '.env' : 'none'),
    savedAt: stored.savedAt || null,
  };
}

export function saveTelegram({ botToken, chatId }) {
  if (!botToken?.trim()) throw new Error('A bot token is required.');
  if (!String(chatId ?? '').trim()) throw new Error('A chat id is required — the bot needs someone to send to.');
  writeStore({
    telegram: {
      botToken: botToken.trim(),
      chatId: String(chatId).trim(),
      savedAt: new Date().toISOString(),
    },
  });
  return loadTelegram();
}

export function clearTelegram() {
  writeStore({ telegram: {} });
  return loadTelegram();
}

/** Never send a full token back to the browser. */
export function maskToken(token) {
  if (!token) return '';
  if (token.length <= 18) return `${token.slice(0, 4)}…`;
  return `${token.slice(0, 10)}…${token.slice(-6)} (${token.length} chars)`;
}
