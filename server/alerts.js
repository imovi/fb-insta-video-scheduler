import { loadConfig, saveConfig } from './config.js';
import { loadCredentials, loadTelegram } from './credentials.js';
import { sendMessage } from './telegram.js';
import { tokenExpiry } from './fbReels.js';

/**
 * The messages worth interrupting somebody for.
 *
 * This is a one-person system with no second pair of eyes, which is the whole
 * argument for it: when posting stops, nothing else notices. The dashboard says
 * so perfectly well to anyone who opens it, and nobody opens it at 3am.
 *
 * Deliberately few. An alert that arrives every hour stops being read, and the
 * one that mattered arrives in the middle of the ones that did not.
 */

/** Telegram parses the message as HTML, so a filename with & or < must not. */
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * Sends, unless alerts are switched off or Telegram was never set up.
 *
 * Never throws. Every caller is in the middle of posting a reel or finishing a
 * scheduled job, and a notification that fails must not take that down with it
 * — the point of the alert is that the work carries on.
 */
async function notify(text) {
  try {
    const config = loadConfig();
    if (config.telegramAlerts === false) return false;

    const { botToken, chatId } = loadTelegram();
    if (!botToken || !chatId) return false;

    await sendMessage(text);
    return true;
  } catch (err) {
    console.error(`  alert not sent: ${err.message}`);
    return false;
  }
}

/* ------------------------------ posting ---------------------------- */

/**
 * A reel went out.
 *
 * Carries what is next, because "which one just posted?" and "what is coming?"
 * are the same question asked a second apart, and answering both here saves
 * opening the dashboard to find out.
 */
export function alertPosted({ filename, category, permalink, nextUp }) {
  const lines = [
    `✅ <b>Posted</b> — ${esc(filename)}`,
    category ? `<i>${esc(category)}</i>` : '',
    permalink ? `<a href="${esc(permalink)}">see it on Facebook</a>` : '',
  ].filter(Boolean);

  if (nextUp) {
    lines.push('', `Next: ${esc(nextUp.filename)} at ${esc(nextUp.at)}`);
  } else {
    lines.push('', 'Nothing left in the queue after this one.');
  }

  return notify(lines.join('\n'));
}

/**
 * A reel did not go out.
 *
 * Two quite different messages behind one function. A single failure costs one
 * slot and is usually nothing — a timeout, a moment of rate limiting — and says
 * so. Running out of attempts means the queue has stepped over that video and
 * will never come back to it on its own, which needs a person.
 */
export function alertPostFailed({ filename, category, message, attempts, giveUpAfter, gaveUp }) {
  if (gaveUp) {
    return notify([
      `🛑 <b>Given up on</b> — ${esc(filename)}`,
      category ? `<i>${esc(category)}</i>` : '',
      `Failed ${attempts} times, so the queue moved on without it.`,
      '',
      `<code>${esc(message)}</code>`,
      '',
      'It will not be tried again. Fix the reason, then press Retry on that row.',
    ].filter(Boolean).join('\n'));
  }

  return notify([
    `⚠️ <b>Post failed</b> — ${esc(filename)}`,
    category ? `<i>${esc(category)}</i>` : '',
    `Try ${attempts} of ${giveUpAfter}. The next slot will try again.`,
    '',
    `<code>${esc(message)}</code>`,
  ].filter(Boolean).join('\n'));
}

/* ---------------------------- token expiry ------------------------- */

/**
 * How close to the end is worth mentioning.
 *
 * Seven days is enough to notice, ask what a Page token even is, and go through
 * the Graph explorer without hurrying. A warning the day before would arrive
 * exactly when it is least useful.
 */
export const WARN_WITHIN_DAYS = 7;

/** At most one token message a day: the answer does not change hour to hour. */
const REMIND_EVERY_MS = 24 * 60 * 60 * 1000;

function tokenAlertDue(config) {
  const last = config.tokenAlertAt;
  return !last || Date.now() - last * 1000 >= REMIND_EVERY_MS;
}

/**
 * Looks at the token and says something only if there is something to say.
 *
 * Returns what it found either way, so the caller can log it — a check that
 * quietly does nothing looks identical to a check that never ran.
 */
export async function checkTokenExpiry({ force = false } = {}) {
  const config = loadConfig();
  if (!loadCredentials().token) return { skipped: 'no token saved' };

  let info;
  try {
    info = await tokenExpiry();
  } catch (err) {
    // Could not ask. Worth one message, on the same daily budget: a token that
    // cannot be introspected is often one that has already been revoked.
    if (force || tokenAlertDue(config)) {
      await notify([
        '⚠️ <b>Cannot check the Facebook token</b>',
        '',
        `<code>${esc(err.message)}</code>`,
        '',
        'Posting may already have stopped. Settings → Facebook → Check Page &amp; token.',
      ].join('\n'));
      saveConfig({ tokenAlertAt: Math.floor(Date.now() / 1000) });
    }
    return { error: err.message };
  }

  if (info.neverExpires) return { ...info, alerted: false };

  if (!info.valid) {
    if (force || tokenAlertDue(config)) {
      await notify([
        '🛑 <b>The Facebook token is dead</b>',
        '',
        'Facebook says it is no longer valid, so nothing can be posted at all.',
        'Settings → Facebook → Change token.',
      ].join('\n'));
      saveConfig({ tokenAlertAt: Math.floor(Date.now() / 1000) });
      return { ...info, alerted: true };
    }
    return { ...info, alerted: false };
  }

  if (info.daysLeft > WARN_WITHIN_DAYS) return { ...info, alerted: false };

  if (force || tokenAlertDue(config)) {
    const when = new Date(info.expiresAt * 1000).toISOString().slice(0, 10);
    await notify([
      info.daysLeft <= 0
        ? '🛑 <b>The Facebook token has expired</b>'
        : `⏳ <b>The Facebook token expires in ${info.daysLeft} day${info.daysLeft === 1 ? '' : 's'}</b>`,
      '',
      `Expiry date: ${when}`,
      info.daysLeft <= 0
        ? 'Nothing can be posted until it is replaced.'
        : 'After that, posting stops with no other warning.',
      '',
      'Settings → Facebook → Change token.',
    ].join('\n'));
    saveConfig({ tokenAlertAt: Math.floor(Date.now() / 1000) });
    return { ...info, alerted: true };
  }

  return { ...info, alerted: false };
}

/**
 * Checks the token once a day.
 *
 * Every six hours would be four chances a day to be told the same thing. The
 * window being warned about is a week wide; once a day is plenty of resolution.
 */
export function startAlertSchedule() {
  const CHECK_MS = 6 * 60 * 60 * 1000;   // the daily budget is enforced inside

  const run = () => {
    checkTokenExpiry()
      .then((r) => { if (r?.alerted) console.log('  alert: token expiry warning sent'); })
      .catch((err) => console.error(`  token check failed: ${err.message}`));
  };

  // Not at boot — a deploy restarts this process, and the first thing a fresh
  // start should do is serve the dashboard, not spend three round trips on
  // Facebook.
  setTimeout(run, 120_000).unref?.();
  setInterval(run, CHECK_MS).unref?.();
}
