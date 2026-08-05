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
 * Facebook's fields sit at the top level because they were there first and a
 * running install would lose its Page token if they moved. Everything added
 * since gets its own nested object, which is why reading is split in two.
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

export function loadCredentials() {
  const stored = readStore();

  const pageId = stored.pageId || process.env.FB_PAGE_ID || '';
  const token = stored.token || process.env.FB_PAGE_ACCESS_TOKEN || '';

  return {
    pageId,
    token,
    pageName: stored.pageName || '',
    source: stored.token ? 'dashboard' : (process.env.FB_PAGE_ACCESS_TOKEN ? '.env' : 'none'),
    savedAt: stored.savedAt || null,
  };
}

export function saveCredentials({ pageId, token, pageName }) {
  if (!pageId?.trim()) throw new Error('Page ID is required.');
  if (!token?.trim()) throw new Error('Page access token is required.');

  writeStore({
    pageId: pageId.trim(),
    token: token.trim(),
    pageName: pageName?.trim() || '',
    savedAt: new Date().toISOString(),
  });
  return loadCredentials();
}

/**
 * Removes the dashboard-saved Page token, falling back to .env if one is there.
 *
 * Clears the Facebook fields rather than deleting the file — the AI key and the
 * Telegram bot live in it too, and forgetting one integration should not
 * silently forget the other two.
 */
export function clearCredentials() {
  writeStore({ pageId: '', token: '', pageName: '', savedAt: null });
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
