import { loadTelegram } from './credentials.js';

/**
 * The Telegram side: a bot that can say something to one chat.
 *
 * Two values make it work and both are easy to get slightly wrong, so this
 * module's job is mostly to tell them apart — a token that is not a bot, a
 * chat id the bot has never been spoken to, a group whose id lost its minus
 * sign. Each of those fails differently and the dashboard should say which.
 */

/**
 * Overridable so the upload path can be pointed at a local server and checked
 * without a real bot — the multipart body a file send builds is exactly the
 * part that is easy to get wrong and impossible to eyeball. Unset everywhere
 * except in a test.
 */
const API = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

function credentials() {
  const { botToken, chatId } = loadTelegram();
  if (!botToken) throw new Error('No bot token yet — add one under Settings → Telegram.');
  if (!chatId) throw new Error('No chat id yet — the bot has nobody to send to.');
  return { botToken, chatId };
}

/**
 * One call to the Bot API.
 *
 * Telegram answers 200 with `ok: false` for most mistakes rather than an HTTP
 * error, so the status code alone tells you very little — `description` is
 * where the real reason lives.
 */
async function call(botToken, method, params = {}) {
  let res;
  try {
    res = await fetch(`${API}/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  } catch (err) {
    // undici says "fetch failed" for everything from no DNS to a dropped
    // connection, and putting those two words in front of somebody checking a
    // token reads as "the token is broken". It is not — nothing was asked yet.
    throw new Error(`Could not reach Telegram (${err.cause?.code || 'network error'}). `
      + 'This is the connection, not the token — try again.');
  }

  const body = await res.json().catch(() => null);
  if (!body?.ok) {
    throw new Error(body?.description || `Telegram answered HTTP ${res.status}.`);
  }
  return body.result;
}

/**
 * Checks the two values separately, so a wrong one can be named.
 *
 * Returns a list of checks rather than throwing, matching the Facebook setup
 * panel: "something is wrong with Telegram" is not an answer anybody can act
 * on, and the two failures have completely different fixes.
 */
export async function checkTelegram() {
  const checks = [];
  const add = (label, state, detail) => checks.push({ label, state, detail });

  const { botToken, chatId } = loadTelegram();

  if (!botToken) {
    add('Bot token saved', 'fail', 'Nothing saved yet. Create a bot with @BotFather and paste its token.');
    return { ok: false, checks };
  }
  add('Bot token saved', 'pass', `${botToken.slice(0, 8)}… (${botToken.length} chars)`);

  // 1. Is the token a real bot?
  let bot;
  try {
    bot = await call(botToken, 'getMe');
    add('Token belongs to a bot', 'pass', `@${bot.username} (${bot.first_name})`);
  } catch (err) {
    add('Token belongs to a bot', 'fail', err.message);
    return { ok: false, checks };
  }

  if (!chatId) {
    add('Chat id saved', 'fail',
      'Nothing saved yet. Message your bot once, then open '
      + `https://api.telegram.org/bot<token>/getUpdates and copy chat.id from the answer.`);
    return { ok: false, checks, bot };
  }

  // 2. Can the bot actually reach that chat? This is where a bot nobody has
  //    spoken to fails — Telegram will not let a bot open a conversation.
  try {
    const chat = await call(botToken, 'getChat', { chat_id: chatId });
    const who = chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || chatId;
    add('Chat reachable', 'pass', `${who} (${chat.type})`);
  } catch (err) {
    add('Chat reachable', 'fail',
      /not found/i.test(err.message)
        ? `${err.message} — send your bot a message first; a bot cannot start the conversation. `
          + 'For a group the id starts with a minus sign.'
        : err.message);
    return { ok: false, checks, bot };
  }

  return { ok: checks.every((c) => c.state !== 'fail'), checks, bot };
}

/** Sends a message. The one function everything else here exists to support. */
export async function sendMessage(text, { silent = false } = {}) {
  const { botToken, chatId } = credentials();
  return call(botToken, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    // Long messages get a preview card for any link in them, which for a
    // notification about a reel is a second copy of what it already says.
    link_preview_options: { is_disabled: true },
    disable_notification: silent,
  });
}

/** Sends a file — for the backups this bot was added to carry. */
export async function sendDocument(buffer, filename, caption = '') {
  const { botToken, chatId } = credentials();

  const form = new FormData();
  form.append('chat_id', chatId);
  if (caption) {
    form.append('caption', caption);
    form.append('parse_mode', 'HTML');
  }
  form.append('document', new Blob([buffer]), filename);

  const res = await fetch(`${API}/bot${botToken}/sendDocument`, { method: 'POST', body: form });
  const body = await res.json().catch(() => null);
  if (!body?.ok) throw new Error(body?.description || `Telegram answered HTTP ${res.status}.`);
  return body.result;
}
