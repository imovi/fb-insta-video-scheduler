import { loadConfig, saveConfig } from './config.js';
import { loadTelegram } from './credentials.js';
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
export function alertPosted({ filename, page, category, permalink, instagram, nextUp }) {
  // The page leads the subtitle. With more than one Page posting, "which
  // audience just saw this?" is the first thing worth knowing, and it is the
  // one thing a filename cannot tell you.
  const where = [page, category].filter(Boolean).map(esc).join(' / ');

  // The cross-post is reported on the success message rather than as an alert
  // of its own. It is the same reel and the same moment, and a second
  // notification thirty seconds later would only teach you to skim both.
  //
  // A failed cross-post is deliberately not escalated: Facebook still went out,
  // so this is not the "posting has stopped" emergency the alerts exist for.
  const igLine = !instagram ? ''
    : instagram.ok
      ? (instagram.permalink
        ? `<a href="${esc(instagram.permalink)}">see it on Instagram</a>`
        : 'Also on Instagram.')
      : `⚠️ Instagram did not take it: <code>${esc(instagram.message)}</code>`;

  const lines = [
    `✅ <b>Posted</b> — ${esc(filename)}`,
    where ? `<i>${where}</i>` : '',
    permalink ? `<a href="${esc(permalink)}">see it on Facebook</a>` : '',
    igLine,
  ].filter(Boolean);

  if (nextUp) {
    const nextWhere = nextUp.page ? ` — ${esc(nextUp.page)}` : '';
    lines.push('', `Next: ${esc(nextUp.filename)} at ${esc(nextUp.at)}${nextWhere}`);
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
export function alertPostFailed({ filename, page, category, message, attempts, giveUpAfter, gaveUp }) {
  const where = [page, category].filter(Boolean).map(esc).join(' / ');

  if (gaveUp) {
    return notify([
      `🛑 <b>Given up on</b> — ${esc(filename)}`,
      where ? `<i>${where}</i>` : '',
      `Failed ${attempts} times, so the queue moved on without it.`,
      '',
      `<code>${esc(message)}</code>`,
      '',
      'It will not be tried again. Fix the reason, then press Retry on that row.',
    ].filter(Boolean).join('\n'));
  }

  return notify([
    `⚠️ <b>Post failed</b> — ${esc(filename)}`,
    where ? `<i>${where}</i>` : '',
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
/** What one page's token turned out to be. Never throws — see checkTokenExpiry. */
async function inspectPage(page) {
  if (!page.pageId) return { page: page.name, state: 'unconfigured' };

  try {
    const info = await tokenExpiry(page.id);
    if (info.neverExpires) return { page: page.name, state: 'ok', info };
    if (!info.valid) return { page: page.name, state: 'dead', info };
    if (info.daysLeft <= 0) return { page: page.name, state: 'expired', info };
    if (info.daysLeft <= WARN_WITHIN_DAYS) return { page: page.name, state: 'expiring', info };
    return { page: page.name, state: 'ok', info };
  } catch (err) {
    // A page nobody has pasted a token for yet is a setup step, not a fault.
    // Saying so every day would train the owner to ignore this whole channel.
    if (/no access token|no facebook page id/i.test(err.message)) {
      return { page: page.name, state: 'unconfigured', error: err.message };
    }
    return { page: page.name, state: 'unreadable', error: err.message };
  }
}

/** One line per page with something wrong, worst first. */
function describe({ page, state, info, error }) {
  switch (state) {
    case 'dead':
      return `🛑 <b>${esc(page)}</b> — Facebook says the token is no longer valid.`;
    case 'expired':
      return `🛑 <b>${esc(page)}</b> — the token has expired. Nothing can post.`;
    case 'expiring': {
      const when = new Date(info.expiresAt * 1000).toISOString().slice(0, 10);
      const days = info.daysLeft;
      return `⏳ <b>${esc(page)}</b> — expires in ${days} day${days === 1 ? '' : 's'} (${when}).`;
    }
    case 'unreadable':
      return `⚠️ <b>${esc(page)}</b> — could not be checked: <code>${esc(error)}</code>`;
    default:
      return null;
  }
}

/**
 * Looks at every page's token and says something only if there is something to
 * say — once, about all of them together.
 *
 * One message rather than one per page, on the same daily budget. Three pages
 * whose tokens were pasted the same afternoon will expire the same week, and
 * three separate warnings about it is how a channel stops being read.
 *
 * Switched-off pages are skipped: they are not posting, so their token running
 * out changes nothing until somebody switches them back on.
 *
 * Returns what it found either way, so the caller can log it — a check that
 * quietly does nothing looks identical to a check that never ran.
 */
export async function checkTokenExpiry({ force = false } = {}) {
  const config = loadConfig();
  const pages = config.pages.filter((p) => p.enabled);
  if (!pages.length) return { skipped: 'no pages enabled', pages: [] };

  const results = [];
  for (const page of pages) results.push(await inspectPage(page));

  if (results.every((r) => r.state === 'unconfigured')) {
    return { skipped: 'no token saved', pages: results };
  }

  const problems = results.filter((r) => describe(r));
  if (!problems.length) return { pages: results, alerted: false };
  if (!force && !tokenAlertDue(config)) return { pages: results, alerted: false };

  const many = problems.length > 1;
  await notify([
    many
      ? `⚠️ <b>${problems.length} Facebook tokens need attention</b>`
      : '<b>A Facebook token needs attention</b>',
    '',
    ...problems.map(describe),
    '',
    'Settings → Facebook → Check Page &amp; token.',
  ].join('\n'));

  saveConfig({ tokenAlertAt: Math.floor(Date.now() / 1000) });
  return { pages: results, alerted: true };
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
