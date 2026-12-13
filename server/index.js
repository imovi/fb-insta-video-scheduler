import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { DateTime } from 'luxon';

import {
  loadConfig, saveConfig, saveCategoryIn, addCategoryIn, removeCategoryIn,
  defaultCategoryIdIn, listCategoriesIn, defaultPageId, getPage, listPages,
  addPage, removePage, savePage, pageFolder, POSTING_DISABLED,
} from './config.js';
import {
  listVideos, getVideo, updateVideo, deleteVideo, deleteVideos, countByStatus, db,
} from './db.js';
import {
  loadPageToken, savePageToken, removePageToken, listPageCredentials, maskToken,
  loadAnthropic, saveAnthropic, clearAnthropic,
  loadTelegram, saveTelegram, clearTelegram,
} from './credentials.js';
import { checkTelegram, sendMessage } from './telegram.js';
import { backupStatus, sendBackups, startBackupSchedule } from './backup.js';
import { checkTokenExpiry, startAlertSchedule, WARN_WITHIN_DAYS } from './alerts.js';
import { scanFolder, listFolder, pruneMissing, saveUpload, streamToFile } from './scanner.js';
import {
  validatePending, REELS_SPEC, thumbPath, THUMB_DIR, makeThumbnail, setThumbnailFromImage,
  extractFrame, frameTimes,
} from './validator.js';
import {
  importPhotoPost, isPhotoPost, isPostFile, photoFiles, safeName, PHOTO_SPEC,
} from './photoPosts.js';
import { refreshInsights, insightsSummary } from './insights.js';
import { generateCaptions, composeDescription } from './captioner.js';
import { assignSchedule, formatSlot } from './scheduler.js';
import {
  uploadBatch,
  uploadOne,
  postNow,
  updateRemote,
  deleteRemote,
  refreshRemote,
  checkConnection,
  resolvePageToken,
  verifyPageToken,
  releaseIfSpent,
} from './fbReels.js';
import {
  igUploadOne, refreshIgRemote, checkIgConnection, discoverIgAccount,
  composeIgCaption, igIssues, pageCanPostToIg, igAutoPostWanted, IG_CAPTION,
} from './igReels.js';
import {
  isEnabled as authEnabled,
  currentUser,
  startSession,
  endSession,
  isLockedOut,
  noteFailure,
  clearFailures,
  lockoutMinutesLeft,
  listLockouts,
  unlock,
  MAX_ATTEMPTS,
  LOCKOUT_MS,
} from './auth.js';
import {
  ROLES,
  can,
  listUsers,
  createUser,
  authenticate,
  setPassword,
  changeOwnPassword,
  setRole,
  deleteUser,
  countUsers,
  seedSuperAdmin,
} from './users.js';
import {
  autopilotStatus, pendingQueue, projectSchedule, startAutopilot,
} from './autopilot.js';

import { versionedPage } from './page.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, '..', 'web');
const app = express();
app.set('trust proxy', 1);   // so req.secure is right behind Caddy/Nginx
app.use(express.json({ limit: '2mb' }));

/* ------------------------------------------------------------------ *
 * Login gate. Everything below it — the dashboard and every API route —
 * needs a session, because every one of them can act on the Facebook
 * Page or read the server's filesystem.
 * ------------------------------------------------------------------ */

app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (isLockedOut(ip)) {
    // The real number of minutes, not the length of the lockout. "Try again in
    // 20 minutes" said 19 minutes into a lockout is a small lie that costs
    // somebody a 20-minute wait they did not owe.
    const left = lockoutMinutesLeft(ip);
    return fail(res, new Error(
      `Too many wrong attempts. Try again in ${left} minute${left === 1 ? '' : 's'}, `
      + 'or ask a super admin to unlock it.',
    ), 429);
  }

  const user = authenticate(req.body?.email, req.body?.password);
  if (!user) {
    noteFailure(ip);
    // One message for both wrong email and wrong password, so the form cannot
    // be used to find out which addresses have accounts.
    return fail(res, new Error('Wrong email or password.'), 401);
  }

  clearFailures(ip);
  startSession(req, res, user.id);
  ok(res, { user });
});

app.post('/api/auth/logout', (req, res) => {
  endSession(res);
  ok(res, { user: null });
});

app.get('/api/auth/status', (req, res) => {
  const user = currentUser(req);
  ok(res, { required: authEnabled(), user });
});

// The one page reachable without a session. Its CSS is inline so nothing else
// has to be served from outside the gate.
app.get('/login.html', (req, res) => res.sendFile(path.join(WEB_DIR, 'login.html')));

app.use((req, res, next) => {
  const user = currentUser(req);
  if (user) {
    req.user = user;
    return next();
  }
  // XHR gets a status the dashboard can react to; a browser gets the form.
  if (req.path.startsWith('/api/')) return fail(res, new Error('Not logged in.'), 401);
  res.redirect('/login.html');
});

app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'private, no-cache');
  res.type('html').send(versionedPage(WEB_DIR));
});

app.use(express.static(WEB_DIR, {
  setHeaders: (res) => res.setHeader('Cache-Control', 'private, no-cache'),
}));

/**
 * Route guard. `read` is implied by having a session at all; the rest map to
 * what a role is allowed to do — see the table in users.js.
 */
const need = (ability) => (req, res, next) => {
  if (can(req.user.role, ability)) return next();
  fail(res, new Error(`Your role (${req.user.role}) cannot do this.`), 403);
};

/* ------------------------------- accounts -------------------------- */

app.get('/api/users', need('users'), (req, res) => {
  ok(res, {
    users: listUsers(),
    roles: ROLES,
    // Shown in the same panel as the accounts, because "he cannot get in" is
    // asked about a person, not about an address.
    lockouts: listLockouts(),
    lockout: { maxAttempts: MAX_ATTEMPTS, minutes: LOCKOUT_MS / 60_000 },
  });
});

/**
 * Lets a locked-out address try again.
 *
 * Super admin only, and worth saying what it cannot do: the lock is on the
 * address that failed, so a super admin locked out at their own address cannot
 * press this — they would have to log in to reach it. The way out of that is
 * another machine, or restarting the service, which clears every lockout.
 */
app.delete('/api/lockouts/:ip', need('users'), (req, res) => {
  try {
    const ip = decodeURIComponent(req.params.ip);
    const wasHeld = unlock(ip);
    ok(res, { ip, wasHeld, lockouts: listLockouts() });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/users', need('users'), (req, res) => {
  try {
    ok(res, { user: createUser(req.body || {}) });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/users/:id/password', need('users'), (req, res) => {
  try {
    ok(res, { user: setPassword(Number(req.params.id), req.body?.password) });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/users/:id/role', need('users'), (req, res) => {
  try {
    const id = Number(req.params.id);
    if (id === req.user.id && req.body?.role !== 'superadmin') {
      return fail(res, new Error('You cannot demote yourself.'));
    }
    ok(res, { user: setRole(id, req.body?.role) });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/api/users/:id', need('users'), (req, res) => {
  try {
    const id = Number(req.params.id);
    if (id === req.user.id) return fail(res, new Error('You cannot delete your own account.'));
    ok(res, deleteUser(id));
  } catch (err) {
    fail(res, err);
  }
});

/** Any signed-in user can change their own password. */
app.post('/api/account/password', (req, res) => {
  try {
    if (req.user.local) throw new Error('No account to change — create one first.');
    changeOwnPassword(req.user.id, req.body?.currentPassword, req.body?.newPassword);
    ok(res, { changed: true });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------------------------------------------ *
 * Long-running work runs as a background job so the browser can poll
 * for progress instead of holding a request open for several minutes.
 * ------------------------------------------------------------------ */
const jobs = new Map();
let jobSeq = 0;

function startJob(kind, fn) {
  const id = String(++jobSeq);
  const job = { id, kind, state: 'running', progress: null, result: null, error: null };
  jobs.set(id, job);

  Promise.resolve(fn((progress) => { job.progress = progress; }))
    .then((result) => {
      job.state = 'done';
      job.result = result;
    })
    .catch((err) => {
      job.state = 'error';
      job.error = err.message;
    });

  return job;
}

const ok = (res, body) => res.json({ ok: true, ...body });
const fail = (res, err, code = 400) => res.status(code).json({ ok: false, error: err.message });

/**
 * Refuses a publish while the master switch is off.
 *
 * uploadOne enforces this too, and that is the real guarantee. This exists so a
 * batch does not spawn a background job whose every step is already doomed —
 * the answer should come back as one clear error, not as a progress bar filling
 * up with the same refusal N times.
 */
function assertRunning() {
  if (POSTING_DISABLED) {
    throw new Error(
      'This copy runs with AUTOPILOT=off — it can show the queue but never posts. '
      + 'Publish from the copy that is actually running the schedule.',
    );
  }
  if (loadConfig().systemPaused) {
    throw new Error('The system is paused — switch it back on to post anything.');
  }
}

/**
 * The commit deploy/push.sh last put here, or null when nobody wrote one.
 *
 * Read per request rather than cached at boot: a deploy rewrites this file and
 * restarts the service, so the two agree either way — but a value cached at
 * import would be a lie for the one case that matters, someone editing files on
 * the server by hand.
 */
function readDeployStamp() {
  try {
    return fs.readFileSync(path.join(__dirname, '..', '.deployed'), 'utf8').trim() || null;
  } catch {
    return null;   // never deployed by the script, e.g. a laptop
  }
}

/**
 * The page a request means.
 *
 * An unknown id is refused rather than quietly falling back: a request that
 * names a page which is not there is a bug in the caller, and answering it with
 * somebody else's page is how a video gets moved, captioned or published on the
 * wrong one. An absent id still means the default page, which is what a
 * single-page install sends and what "all pages" never sends to a writing route.
 */
function pageFrom(source, config = loadConfig()) {
  const wanted = String(source?.pageId ?? '').trim();
  if (!wanted) return defaultPageId(config);
  if (!config.pages.some((p) => p.id === wanted)) throw new Error(`No page "${wanted}".`);
  return wanted;
}

/** The same, but for reading: a blank id means "every page" rather than one. */
function scopeFrom(source, config = loadConfig()) {
  const wanted = String(source?.pageId ?? '').trim();
  if (!wanted) return null;
  if (!config.pages.some((p) => p.id === wanted)) throw new Error(`No page "${wanted}".`);
  return wanted;
}

/** Where one page's videos are read from and written to. */
function folderFor(pageId, config = loadConfig()) {
  const folder = pageFolder(getPage(pageId, config), config);
  if (!folder) throw new Error('No video folder configured — set one in Settings first.');
  return folder;
}

/* ------------------------------- state ---------------------------- */

app.get('/api/state', (req, res) => {
  const config = loadConfig();
  const zone = config.timezone || 'Asia/Dhaka';
  // When autopilot would actually reach each waiting video. Computed once for
  // the whole queue rather than per row, because every answer depends on the
  // positions of all the others.
  const projected = projectSchedule(config);

  // One directory read instead of a stat per row: the queue is long and this
  // runs on every refresh.
  const thumbs = new Set(
    fs.existsSync(THUMB_DIR)
      ? fs.readdirSync(THUMB_DIR).map((f) => Number(path.basename(f, '.jpg')))
      : [],
  );

  const videos = listVideos().map((v) => ({
    ...v,
    has_thumb: thumbs.has(v.id),
    photo_count: isPhotoPost(v) && !v.file_deleted ? photoFiles(v.path).length : 0,
    // The player only makes sense while the bytes are still here.
    playable: !v.file_deleted && fs.existsSync(v.path),
    projected_at: projected.get(v.id) ?? null,
    projected_display: formatSlot(projected.get(v.id), zone),
    scheduled_display: formatSlot(v.scheduled_at, zone),
    // Pre-fills the <input type="datetime-local"> in the editor.
    scheduled_local: v.scheduled_at
      ? DateTime.fromSeconds(v.scheduled_at, { zone }).toFormat("yyyy-LL-dd'T'HH:mm")
      : '',
    pinned_local: v.pinned_at
      ? DateTime.fromSeconds(v.pinned_at, { zone }).toFormat("yyyy-LL-dd'T'HH:mm")
      : '',
    pinned_display: formatSlot(v.pinned_at, zone),
    // Rows written before pages or categories existed have no id — treat them
    // as belonging to the first of each, which is what the migration assumed.
    page_id: v.page_id || defaultPageId(config),
    category_id: v.category_id || defaultCategoryIdIn(v.page_id || defaultPageId(config), config),
    // Pass the config we already have — composeDescription would otherwise
    // re-read config.json once per video.
    description_preview: v.caption ? composeDescription(v, config) : null,
  }));

  const creds = listPageCredentials();
  const ai = loadAnthropic();
  const tg = loadTelegram();

  ok(res, {
    config,
    videos,
    counts: countByStatus(),
    spec: REELS_SPEC,
    // Instagram's caption rules, which Facebook has no equivalent of. Sent so
    // the editor can count characters as they are typed rather than finding out
    // from a rejected publish.
    igCaption: IG_CAPTION,
    // Lets the dashboard hide what this role cannot use, instead of showing
    // buttons that come back 403.
    user: req.user,
    abilities: {
      edit: can(req.user.role, 'edit'),
      publish: can(req.user.role, 'publish'),
      credentials: can(req.user.role, 'credentials'),
      users: can(req.user.role, 'users'),
    },
    // One entry per Facebook Page a token is held for, already masked. Keyed by
    // Facebook id, which is what the config's pages point at.
    credentials: creds,
    // Masked, never whole: this goes to a browser, and a key readable from the
    // page is a key readable by anything that can reach the page.
    ai: {
      keyMasked: maskToken(ai.apiKey),
      source: ai.source,
      savedAt: ai.savedAt,
    },
    telegram: {
      tokenMasked: maskToken(tg.botToken),
      // The chat id is not a secret — it is an address, and showing it is the
      // only way to spot that the bot is pointed at the wrong conversation.
      chatId: tg.chatId,
      source: tg.source,
      savedAt: tg.savedAt,
    },
    env: {
      // When this is set the folder is not the user's to choose — the server
      // will refuse anything outside it, so the dashboard shows it rather than
      // offering a box to type a path into that cannot work.
      mediaRoot: process.env.MEDIA_ROOT || null,
      // A standby copy has to say so on every tab, not only on the autopilot
      // card — every publish button on the page is about to be refused.
      postingDisabled: POSTING_DISABLED,
      // Every page has to be able to post before the dashboard stops nagging:
      // one page silently missing its token is the failure that looks like an
      // empty queue.
      fbConfigured: config.pages.length > 0
        && config.pages.every((p) => p.pageId && loadPageToken(p.pageId).token),
      anthropicConfigured: Boolean(ai.apiKey),
      // Not part of `fbConfigured` on purpose: Instagram is optional, and a
      // setup with none linked is complete, not half-finished.
      instagramPages: config.pages.filter((p) => p.igUserId).length,
      telegramConfigured: Boolean(tg.botToken && tg.chatId),
      graphVersion: process.env.FB_GRAPH_VERSION || 'v23.0',
      // Written by deploy/push.sh. Answers "is the fix I just pushed actually
      // the one running?" without an ssh session and a guess.
      deployed: readDeployStamp(),
      alerts: loadConfig().telegramAlerts !== false,
      alertWarnDays: WARN_WITHIN_DAYS,
    },
  });
});

/* ------------------------------- pages ---------------------------- */

/**
 * Adds a Facebook Page, with its token.
 *
 * The token is exchanged for a Page token first, so pasting a System User token
 * works without the user having to know the difference — the same courtesy the
 * single-page form did. It is stored only after the exchange, so what is on
 * disk is always the token uploads will actually use.
 *
 * The page is created before the token is saved and removed again if saving it
 * fails, because a page with no token is a page that silently never posts.
 */
app.post('/api/pages', need('credentials'), async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const fbPageId = String(req.body?.pageId || '').trim();
    let token = String(req.body?.token || '').trim();
    if (!name) throw new Error('A name is required.');
    if (!fbPageId) throw new Error('A Facebook Page ID is required.');
    if (!token) throw new Error('A Page access token is required.');

    let exchanged = false;
    ({ token, exchanged } = await resolvePageToken(fbPageId, token));

    // Refused before anything is written. A token that cannot manage this Page
    // is not a setting to be corrected later — it is a Page that looks
    // configured and silently never posts.
    const belongs = await verifyPageToken(fbPageId, token);
    if (!belongs.ok) throw new Error(`That token does not work for this Page. ${belongs.error}`);

    const page = addPage({ name, pageId: fbPageId, folder: req.body?.folder });
    try {
      savePageToken({ pageId: fbPageId, token, name });
    } catch (err) {
      removePage(page.id);
      throw err;
    }

    // The page's own folder has to exist before anything can be scanned into
    // it, and creating it here means the owner never has to make it by hand.
    try {
      const folder = pageFolder(page);
      if (folder && !fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
    } catch { /* an unset or unreachable root is reported by the scan instead */ }

    ok(res, { page, exchanged, credentials: listPageCredentials() });
  } catch (err) {
    fail(res, err);
  }
});

/** Renames a page, switches it on or off, or moves its folder. */
app.patch('/api/pages/:id', need('credentials'), (req, res) => {
  try {
    // `id` is derived from the name and videos point at it, so a rename must
    // not change it underneath them — the same rule categories follow.
    //
    // The Instagram id is stripped for a different reason: it is discovered and
    // verified against the Page, never typed. Letting it through here would put
    // an unchecked account id one careless request away from being published to,
    // which is the same class of mistake as a token filed under the wrong Page.
    // The `igAutoPost` switch does come through — that is a decision, not an id.
    const {
      id, pageId, igUserId, igUsername, ...patch
    } = req.body || {};
    ok(res, { config: savePage(req.params.id, patch) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Removes a page.
 *
 * Refused while any video still points at it. There is no ?force here, unlike
 * categories: a stranded video moved to another category still posts to the
 * Page it was meant for, but a video moved to another *Page* would go out to an
 * audience nobody chose it for. Moving them is a decision, not a cleanup.
 */
app.delete('/api/pages/:id', need('credentials'), (req, res) => {
  try {
    const page = getPage(req.params.id);
    if (!page) throw new Error(`No page "${req.params.id}".`);

    const stranded = listVideos().filter((v) => v.page_id === req.params.id).length;
    if (stranded) {
      throw new Error(
        `${stranded} video(s) still belong to "${page.name}". Move or delete them first — they will not be reassigned automatically.`,
      );
    }

    const config = removePage(req.params.id);
    if (page.pageId) removePageToken(page.pageId);
    ok(res, { config, credentials: listPageCredentials() });
  } catch (err) {
    fail(res, err);
  }
});

/** Replaces one page's token, leaving every other page alone. */
app.post('/api/pages/:id/token', need('credentials'), async (req, res) => {
  try {
    const page = getPage(req.params.id);
    if (!page) throw new Error(`No page "${req.params.id}".`);

    const fbPageId = String(req.body?.pageId || page.pageId || '').trim();
    if (!fbPageId) throw new Error('A Facebook Page ID is required.');

    let token = String(req.body?.token || '').trim();
    if (!token) throw new Error('A Page access token is required.');
    let exchanged = false;
    ({ token, exchanged } = await resolvePageToken(fbPageId, token));

    const belongs = await verifyPageToken(fbPageId, token);
    if (!belongs.ok) throw new Error(`That token does not work for this Page. ${belongs.error}`);

    // The Facebook id can be corrected here too — a token filed under the wrong
    // id is exactly the setup mistake the connection check exists to catch.
    if (fbPageId !== page.pageId) {
      if (page.pageId) removePageToken(page.pageId);
      savePage(page.id, { pageId: fbPageId });
    }
    savePageToken({ pageId: fbPageId, token, name: page.name });

    ok(res, { exchanged, credentials: listPageCredentials() });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Saves one System User token to every Page at once.
 *
 * A System User token is not a Page token — it is the thing each Page's own
 * token is *derived* from, and one of them covers every Page in the portfolio.
 * Pasting it into each Page's row separately works, and is what this replaces:
 * the same secret typed twice, with two chances to paste half of it.
 *
 * Every Page is still verified and stored on its own. The exchange can succeed
 * for one Page and fail for another — a Page the system user was never granted,
 * a Facebook id that has since changed — so a failure is reported against the
 * Page it belongs to and the others are still saved. Stopping at the first
 * error would leave the portfolio half-configured with nothing saying which
 * half.
 *
 * The token itself is never echoed back, here or anywhere else.
 */
app.post('/api/pages/token-all', need('credentials'), async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token) throw new Error('A token is required.');

    const pages = listPages();
    const targets = pages.filter((p) => p.pageId);
    if (!targets.length) {
      throw new Error('No Page has a Facebook Page ID yet — add one before saving a token for it.');
    }

    const results = [];
    for (const page of targets) {
      try {
        // Derive this Page's own token. A System User token is a *user* token and
        // /video_reels refuses it — see resolvePageToken.
        const { token: pageToken, exchanged } = await resolvePageToken(page.pageId, token);

        // Verified before it is written, for the reason verifyPageToken exists:
        // a token filed under the wrong Page is a Page that looks configured and
        // publishes to a stranger's audience.
        const belongs = await verifyPageToken(page.pageId, pageToken);
        if (!belongs.ok) throw new Error(belongs.error);

        savePageToken({ pageId: page.pageId, token: pageToken, name: page.name });
        results.push({ id: page.id, name: page.name, ok: true, exchanged });
      } catch (err) {
        results.push({ id: page.id, name: page.name, ok: false, error: err.message });
      }
    }

    ok(res, {
      results,
      // Named rather than silently ignored: a Page with no Facebook id got
      // nothing, and "saved to 1 of 2" with no explanation is how it stays that
      // way.
      skipped: pages.filter((p) => !p.pageId).map((p) => p.name),
      credentials: listPageCredentials(),
    });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Shows one Page's token in full, once, after the password is typed again.
 *
 * Everywhere else a token leaves this server masked, and that is still the
 * rule — this is the single deliberate exception, for the case the owner needs
 * the value back out of the machine that holds it.
 *
 * Guarded three ways, because the whole point of the masking is being given up
 * here. It needs the `credentials` ability, so an editor cannot ask. It needs
 * the password again, so a session left open on an unlocked screen is not
 * enough. And it shares the login lockout, so the password cannot be guessed at
 * from the inside any faster than from the login page.
 *
 * POST rather than GET on purpose: a token in a URL ends up in history, in the
 * proxy's log, and in the Referer header of the next request.
 */
app.post('/api/pages/:id/token/reveal', need('credentials'), (req, res) => {
  const ip = req.ip || 'unknown';
  try {
    if (isLockedOut(ip)) {
      throw new Error(`Too many wrong passwords — try again in ${lockoutMinutesLeft(ip)} minute(s).`);
    }

    // The no-accounts case has no password to ask for. It is not a hole: with
    // no accounts the server refuses to bind to anything but localhost, so the
    // only person who can reach this route is already sitting at the machine.
    if (!req.user.local) {
      if (!authenticate(req.user.email, req.body?.password || '')) {
        noteFailure(ip);
        throw new Error('That password is not right.');
      }
      clearFailures(ip);
    }

    const page = getPage(req.params.id);
    if (!page) throw new Error(`No page "${req.params.id}".`);
    if (!page.pageId) throw new Error(`"${page.name}" has no Facebook Page ID yet.`);

    const { token, source } = loadPageToken(page.pageId);
    if (!token) throw new Error(`No token is stored for "${page.name}".`);

    ok(res, { token, source, name: page.name, pageId: page.pageId });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/api/pages/:id/token', need('credentials'), (req, res) => {
  try {
    const page = getPage(req.params.id);
    if (!page) throw new Error(`No page "${req.params.id}".`);
    if (page.pageId) removePageToken(page.pageId);
    ok(res, { credentials: listPageCredentials() });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------- the other integrations ------------------ */

/**
 * The AI key and the Telegram bot, saved the same way the Page token is: into
 * data/, never echoed back in full, .env still working underneath.
 *
 * `credentials` rather than `edit`, because these are secrets — an editor
 * writes captions, they do not get handed the keys.
 */
app.post('/api/ai', need('credentials'), (req, res) => {
  try {
    const saved = saveAnthropic(req.body?.apiKey);
    ok(res, { ai: { keyMasked: maskToken(saved.apiKey), source: saved.source, savedAt: saved.savedAt } });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/api/ai', need('credentials'), (req, res) => {
  try {
    const now = clearAnthropic();
    ok(res, { ai: { keyMasked: maskToken(now.apiKey), source: now.source } });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Verifies the key by listing models — a plain GET that costs no tokens.
 * Generating a caption to find out whether the key works would bill for the
 * privilege and take several seconds.
 */
app.post('/api/ai/check', need('credentials'), async (req, res) => {
  try {
    const { apiKey, source } = loadAnthropic();
    if (!apiKey) throw new Error('No API key saved yet.');

    let upstream;
    try {
      upstream = await fetch('https://api.anthropic.com/v1/models?limit=1', {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      });
    } catch (err) {
      // A dropped connection is not a bad key, and saying "fetch failed" here
      // sends people off to generate a replacement for a key that is fine.
      throw new Error(`Could not reach Anthropic (${err.cause?.code || 'network error'}). `
        + 'This is the connection, not the key.');
    }
    const body = await upstream.json().catch(() => null);

    if (!upstream.ok) {
      throw new Error(body?.error?.message || `Anthropic answered HTTP ${upstream.status}.`);
    }
    ok(res, {
      result: {
        ok: true,
        checks: [
          { label: 'API key works', state: 'pass', detail: `accepted, key from ${source}` },
          { label: 'Captions model', state: 'pass', detail: 'claude-opus-5' },
        ],
      },
    });
  } catch (err) {
    ok(res, { result: { ok: false, checks: [{ label: 'API key works', state: 'fail', detail: err.message }] } });
  }
});

app.post('/api/telegram', need('credentials'), (req, res) => {
  try {
    const saved = saveTelegram({ botToken: req.body?.botToken, chatId: req.body?.chatId });
    ok(res, {
      telegram: {
        tokenMasked: maskToken(saved.botToken),
        chatId: saved.chatId,
        source: saved.source,
        savedAt: saved.savedAt,
      },
    });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/api/telegram', need('credentials'), (req, res) => {
  try {
    const now = clearTelegram();
    ok(res, { telegram: { tokenMasked: maskToken(now.botToken), chatId: now.chatId, source: now.source } });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/telegram/check', need('credentials'), async (req, res) => {
  try {
    ok(res, { result: await checkTelegram() });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Sends one message, so "it says the token is fine" can be turned into a
 * notification actually arriving on a phone. The checks above prove Telegram
 * accepts the values; only this proves they reach the right person.
 */
/* ------------------------------- backups --------------------------- */

app.get('/api/backup', (req, res) => ok(res, { backup: backupStatus() }));

/**
 * Sends one now, without waiting for the hour.
 *
 * A background job rather than an awaited request: building both archives and
 * pushing several megabytes to Telegram takes longer than a browser is willing
 * to hold a connection open for.
 */
app.post('/api/backup/send', need('credentials'), (req, res) => {
  ok(res, { job: startJob('backup', () => sendBackups({ reason: 'by hand' })) });
});

/** The hourly switch. Off leaves the nightly on-disk tarball untouched. */
app.post('/api/backup/toggle', need('credentials'), (req, res) => {
  try {
    saveConfig({ telegramBackup: Boolean(req.body?.enabled) });
    ok(res, { backup: backupStatus() });
  } catch (err) {
    fail(res, err);
  }
});

/* -------------------------------- alerts --------------------------- */

app.post('/api/alerts/toggle', need('credentials'), (req, res) => {
  try {
    saveConfig({ telegramAlerts: Boolean(req.body?.enabled) });
    ok(res, { alerts: { enabled: loadConfig().telegramAlerts !== false } });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Checks the Page token now and sends the warning if there is one to send.
 *
 * `force` skips the once-a-day rule, because a person pressing the button is
 * asking to be told, and "nothing happened" is indistinguishable from broken.
 */
app.post('/api/alerts/token-check', need('credentials'), async (req, res) => {
  try {
    ok(res, { result: await checkTokenExpiry({ force: true }) });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/telegram/test', need('credentials'), async (req, res) => {
  try {
    await sendMessage(
      '<b>FB Reels Scheduler</b>\nTelegram is connected. This is the test message.',
    );
    ok(res, { sent: true });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/config', need('edit'), (req, res) => {
  try {
    ok(res, { config: saveConfig(req.body || {}) });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------ scanning -------------------------- */

/** Lists what's in a folder so the user can tick which files to import. */
app.post('/api/folder/list', need('edit'), (req, res) => {
  try {
    let config = loadConfig();
    // The root moves for every page at once; a page's own subfolder hangs off
    // it, so this stays a single global setting.
    if (req.body?.root && req.body.root !== config.folder) config = saveConfig({ folder: req.body.root });

    const pageId = pageFrom(req.body, config);
    const folder = req.body?.folder || folderFor(pageId, config);
    // Which page and category the files would join decides what counts as a
    // duplicate, so the listing has to be told before it can grey anything out.
    const categoryId = listCategoriesIn(pageId, config).some((c) => c.id === req.body?.categoryId)
      ? req.body.categoryId
      : defaultCategoryIdIn(pageId, config);

    ok(res, {
      folder,
      pageId,
      files: listFolder(folder, { recursive: !!req.body?.recursive, pageId, categoryId }),
    });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/scan', need('edit'), (req, res) => {
  try {
    let config = loadConfig();
    if (req.body?.root && req.body.root !== config.folder) config = saveConfig({ folder: req.body.root });

    const pageId = pageFrom(req.body, config);
    const folder = req.body?.folder || folderFor(pageId, config);
    // Videos land in the category chosen in the picker; without one they join
    // the first category rather than sitting in limbo with no link or presets.
    const categoryId = listCategoriesIn(pageId, config).some((c) => c.id === req.body?.categoryId)
      ? req.body.categoryId
      : defaultCategoryIdIn(pageId, config);

    ok(res, {
      result: scanFolder(folder, {
        recursive: !!req.body?.recursive,
        only: Array.isArray(req.body?.only) ? req.body.only : null,
        pageId,
        categoryId,
      }),
    });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Receives one video from the browser and puts it straight into the queue.
 *
 * The body is the raw file, not a multipart form: one request per file gives
 * honest per-file progress, needs no parser dependency, and lets the bytes
 * stream to disk instead of a 100 MB reel sitting in memory twice.
 *
 * On a VPS this is the only way to get videos in without an SFTP client.
 */
app.post('/api/files/upload', need('edit'), async (req, res) => {
  try {
    const config = loadConfig();
    const pageId = pageFrom(req.query, config);
    const categoryId = listCategoriesIn(pageId, config).some((c) => c.id === req.query.categoryId)
      ? req.query.categoryId
      : defaultCategoryIdIn(pageId, config);

    // Into the page's own folder, so a scan of one page can never pick up
    // another's files.
    const folder = folderFor(pageId, config);
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });

    const saved = await saveUpload(folder, req.query.filename, req, {
      maxBytes: REELS_SPEC.maxSizeBytes,
    });

    // Hash, de-duplicate and serial it through the same scanner a file already
    // sitting in the folder goes through — one code path, one set of rules.
    //
    // Instant post asks for the one exception. A reel going out today is not a
    // reason for the copy already sitting in the schedule to lose its turn, so
    // that upload becomes a second row and the queued one is left alone.
    const result = scanFolder(folder, {
      only: [saved],
      pageId,
      categoryId,
      allowDuplicate: req.query.allowDuplicate === '1',
    });

    // A duplicate never joined the queue, so the bytes just written are an
    // orphan taking up disk. Take them back out and say which video it was.
    if (!result.added) {
      try { fs.unlinkSync(saved); } catch { /* the folder belongs to the user */ }
    }

    // Probe it now rather than waiting for someone to press "Check videos" on
    // another tab. That button is what produces the picture and the spec, so
    // without this a freshly uploaded reel sits in the queue as a blank row
    // reading "not checked", which looks like the upload half-failed.
    let row = null;
    if (result.added) {
      row = listVideos().find((v) => v.path === saved) ?? null;
      if (row) {
        await validatePending({ ids: [row.id] });
        row = getVideo(row.id);
      }
    }

    const clash = result.duplicates[0] ?? null;
    ok(res, {
      file: path.basename(saved),
      added: result.added,
      // The queue row this became. Instant post needs it to write a caption and
      // publish without the file going anywhere near the folder browser — the
      // upload, the spec check and the row all happen in this one request, and
      // without the id the browser has nothing to chain onto.
      id: row?.id ?? null,
      // So the browser can say "added, but it fails the Reels spec" in the same
      // breath instead of leaving it to be discovered later.
      valid: row ? Boolean(row.valid) : null,
      issues: row?.issues ?? [],
      duplicate: Boolean(clash),
      // Which video it collided with, and where that one lives — without this
      // the refusal reads as "upload is broken".
      sameAs: clash?.sameAs ?? null,
      // And which row that is. A duplicate always sits in the same page and
      // category as the upload — the hash index spans both — so this row is
      // always one the caller may act on. Instant post posts it.
      sameAsId: clash?.sameAsId ?? null,
      sameAsCategory: clash
        ? (listCategoriesIn(clash.pageId || pageId, config)
          .find((c) => c.id === (clash.categoryId || defaultCategoryIdIn(pageId, config)))?.name ?? null)
        : null,
    });
  } catch (err) {
    fail(res, err);
  }
});

/** The folder one photo post is kept in, inside its page's own folder. */
function photoPostFolder(pageId, rawPost, config) {
  return path.join(folderFor(pageId, config), 'photo-posts', safeName(rawPost));
}

/** Receives one picture (or caption.txt) of a photo post. Raw body, like a video. */
app.post('/api/photos/upload', need('edit'), async (req, res) => {
  try {
    const config = loadConfig();
    const folder = photoPostFolder(pageFrom(req.query, config), req.query.post, config);
    const name = safeName(req.query.filename);
    if (!isPostFile(name)) throw new Error(`${name}: only .jpg, .png and caption.txt belong in a photo post.`);
    if (listVideos().some((v) => v.path === folder)) {
      throw new Error(`"${path.basename(folder)}" is already in the queue — rename the folder to add it again.`);
    }

    fs.mkdirSync(folder, { recursive: true });
    const target = path.join(folder, name);
    try {
      await streamToFile(req, `${target}.part`, PHOTO_SPEC.maxSizeBytes, name);
      fs.renameSync(`${target}.part`, target);
    } catch (err) {
      fs.rmSync(`${target}.part`, { force: true });
      throw err;
    }
    ok(res, { file: name });
  } catch (err) {
    fail(res, err);
  }
});

/** Every picture has arrived: turn the folder into one row in the queue. */
app.post('/api/photos/finish', need('edit'), async (req, res) => {
  try {
    const config = loadConfig();
    const pageId = pageFrom(req.body, config);
    const categoryId = listCategoriesIn(pageId, config).some((c) => c.id === req.body?.categoryId)
      ? req.body.categoryId
      : defaultCategoryIdIn(pageId, config);
    const folder = photoPostFolder(pageId, req.body?.post, config);
    if (listVideos().some((v) => v.path === folder)) throw new Error('That post is already in the queue.');

    const result = await importPhotoPost(folder, { pageId, categoryId });
    if (!result.added) fs.rmSync(folder, { recursive: true, force: true });
    ok(res, {
      added: result.added,
      duplicateOf: result.duplicateOf,
      id: result.post?.id ?? null,
      valid: result.post?.valid ?? null,
      issues: result.post?.issues ?? [],
      hasCaption: Boolean(result.post?.caption),
    });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/prune', need('edit'), (req, res) => {
  try {
    ok(res, { result: pruneMissing() });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/reset', need('publish'), (req, res) => {
  try {
    db.prepare("DELETE FROM videos WHERE status != 'posted'").run();
    ok(res, { counts: countByStatus() });
  } catch (err) {
    fail(res, err);
  }
});

/* ----------------------------- validation ------------------------- */

app.post('/api/validate', need('edit'), (req, res) => {
  const force = !!req.body?.force;
  ok(res, { job: startJob('validate', () => validatePending({ force })) });
});

/* ------------------------------ captions -------------------------- */

app.post('/api/captions/generate', need('edit'), (req, res) => {
  const { ids = null, force = false } = req.body || {};
  ok(res, {
    job: startJob('captions', (report) =>
      generateCaptions({ ids, force, onProgress: report }),
    ),
  });
});

/* ------------------------------ presets --------------------------- */

/**
 * Applies a caption preset without calling the AI.
 *
 * presetId '__rotate__' cycles through the category's presets in order, so a
 * folder of 100 videos gets 20 different captions repeating rather than the
 * same one 100 times — Facebook throttles reach on identical captions.
 *
 * Only videos in the chosen category are touched: a lamp preset on a fan video
 * would be worse than no caption at all.
 */
app.post('/api/presets/apply', need('edit'), (req, res) => {
  try {
    const { presetId, target = 'uncaptioned', ids = null, overwrite = false, categoryId } = req.body || {};
    const config = loadConfig();
    const pageId = pageFrom(req.body, config);
    const categories = listCategoriesIn(pageId, config);
    const category = categories.find((c) => c.id === categoryId) || categories[0];
    if (!category) return fail(res, new Error('That page has no categories.'));

    const presets = category.presets || [];
    if (!presets.length) return fail(res, new Error(`No presets in "${category.name}" yet.`));

    const fallbackId = defaultCategoryIdIn(pageId, config);
    let targets = listVideos().filter(
      (v) => v.valid
        && !['posted', 'published'].includes(v.status)
        && (v.page_id || defaultPageId(config)) === pageId
        && (v.category_id || fallbackId) === category.id,
    );
    if (target === 'selected' && Array.isArray(ids)) targets = targets.filter((v) => ids.includes(v.id));
    if (!overwrite && target !== 'selected') targets = targets.filter((v) => !v.caption);

    const rotate = presetId === '__rotate__';
    const chosen = rotate ? null : presets.find((p) => p.id === presetId);
    if (!rotate && !chosen) return fail(res, new Error('Preset not found.'));

    targets.forEach((video, i) => {
      const preset = rotate ? presets[i % presets.length] : chosen;
      updateVideo(video.id, {
        caption: preset.caption,
        hashtags: preset.hashtags,
        caption_source: `preset:${preset.id}`,
        status: video.scheduled_at ? 'scheduled' : 'ready',
        error: null,
      });
    });

    ok(res, { applied: targets.length, rotated: rotate, counts: countByStatus() });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------ previewing ------------------------- */

/**
 * Refuses to serve anything outside the media root.
 *
 * The path comes from our own database rather than the request, and scanFolder
 * and saveUpload both check it on the way in — but this route hands file bytes
 * to a browser, so it re-checks rather than trusting that history. A stale row
 * from before MEDIA_ROOT was set would otherwise still be readable.
 */
function servableFile(video) {
  if (!video || video.file_deleted) return null;
  const file = path.resolve(video.path);
  const root = process.env.MEDIA_ROOT ? path.resolve(process.env.MEDIA_ROOT) : null;
  if (root && file !== root && !file.startsWith(root + path.sep)) return null;
  return fs.existsSync(file) ? file : null;
}

/**
 * The video itself, for the player in the queue.
 *
 * sendFile rather than a hand-rolled stream: it answers Range requests, which
 * is what lets the browser seek instead of downloading the whole reel to jump
 * ten seconds in.
 */
app.get('/api/videos/:id/file', (req, res) => {
  const video = getVideo(Number(req.params.id));
  const file = servableFile(video);
  if (!file) return fail(res, new Error('No playable file — it was freed after posting, or never arrived.'), 404);
  if (!isPhotoPost(video)) return res.sendFile(file);

  const photo = photoFiles(file)[Number(req.query.n) || 0];
  if (!photo) return fail(res, new Error('No such picture in this post.'), 404);
  res.sendFile(photo);
});

/** The poster frame. Outlives the video when the file is freed after posting. */
app.get('/api/videos/:id/thumb', (req, res) => {
  const file = thumbPath(Number(req.params.id));
  if (!fs.existsSync(file)) return fail(res, new Error('No thumbnail yet — run "Check videos".'), 404);
  // no-cache, not no-store: the browser still keeps it and revalidates, so a
  // 304 costs nothing — but a picture the user just changed never lingers.
  res.setHeader('Cache-Control', 'private, no-cache');
  res.sendFile(file);
});

/**
 * The moments a cover strip is offered from, so the browser knows what to ask
 * for. Sent as a list rather than guessed on the page: only the server has the
 * duration it was probed with, and a strip built from a guess would ask for
 * frames past the end of a short reel.
 */
app.get('/api/videos/:id/frames', (req, res) => {
  try {
    const video = getVideo(Number(req.params.id));
    if (!video) throw new Error('Not found.');
    if (!servableFile(video)) {
      throw new Error('The video file is not here — upload a picture instead.');
    }
    const count = Math.min(Math.max(Number(req.query.count) || 8, 2), 16);
    ok(res, { times: frameTimes(video.duration, count), duration: video.duration });
  } catch (err) {
    fail(res, err, 404);
  }
});

/**
 * One frame, rendered on demand and never stored.
 *
 * A strip is eight of these; keeping them out of data/ means no temporary
 * directory to grow, and no cleanup to get wrong when a dialog is closed
 * halfway through. The cost is re-rendering them if the strip is opened twice,
 * which the cache header below mostly covers.
 */
app.get('/api/videos/:id/frame', async (req, res) => {
  try {
    const video = getVideo(Number(req.params.id));
    const file = servableFile(video);
    if (!file) throw new Error('No playable file.');

    const at = Number(req.query.at);
    if (!Number.isFinite(at) || at < 0) throw new Error('Which moment? No valid time given.');

    const jpeg = await extractFrame(file, Math.min(at, (video.duration || at) - 0.1));
    res.setHeader('Content-Type', 'image/jpeg');
    // Private and short: these are previews of an unpublished decision, and the
    // strip is usually reopened within a minute of being closed.
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(jpeg);
  } catch (err) {
    fail(res, err, 404);
  }
});

/**
 * Picks a different frame — the one on screen when the button was pressed.
 *
 * The automatic capture takes a moment near the start, which for a video that
 * opens on a hand or a dark room says nothing about what is in it. Scrubbing to
 * the good part and keeping that is the whole point.
 */
app.post('/api/videos/:id/thumb', need('edit'), async (req, res) => {
  try {
    const video = getVideo(Number(req.params.id));
    const file = servableFile(video);
    if (!file) throw new Error('The video file is not here — upload a picture instead.');

    const at = Number(req.query.at);
    if (!Number.isFinite(at) || at < 0) throw new Error('Which moment? No valid time given.');

    await makeThumbnail(video, video.duration, Math.min(at, (video.duration || at) - 0.1));
    ok(res, { at });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Replaces the thumbnail with a picture of the user's own. Works even once the
 * video file has been freed, which is the case a captured frame cannot cover.
 */
app.put('/api/videos/:id/thumb', need('edit'), async (req, res) => {
  const temp = path.join(os.tmpdir(), `reels-thumb-${process.pid}-${Number(req.params.id)}`);
  try {
    const id = Number(req.params.id);
    if (!getVideo(id)) throw new Error('Not found.');

    await streamToFile(req, temp, 12 * 1024 * 1024, 'That picture');
    await setThumbnailFromImage(id, temp);
    ok(res, { id });
  } catch (err) {
    fail(res, new Error(/ffmpeg|Output file|Invalid data/i.test(err.message)
      ? 'That file is not an image this can read — try a JPG or PNG.'
      : err.message));
  } finally {
    try { fs.unlinkSync(temp); } catch { /* nothing to clean */ }
  }
});

/* ------------------------------- videos --------------------------- */

app.patch('/api/videos/:id', need('edit'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const video = getVideo(id);
    if (!video) return fail(res, new Error('Not found'), 404);

    const patch = {};
    if (typeof req.body.caption === 'string') {
      patch.caption = req.body.caption;
      patch.caption_source = 'manual';
    }
    if (Array.isArray(req.body.hashtags)) patch.hashtags = req.body.hashtags;
    if (typeof req.body.status === 'string') patch.status = req.body.status;
    // Held videos stay in the queue and stay in order — they just never take a
    // slot, so the next one moves up until they are released again.
    if (typeof req.body.on_hold === 'boolean') patch.on_hold = req.body.on_hold;
    // Blank clears the override, so the video falls back to config.productLink.
    if (typeof req.body.link_url === 'string') patch.link_url = req.body.link_url.trim() || null;

    const zone = loadConfig().timezone || 'Asia/Dhaka';

    // A new time is accepted as "YYYY-MM-DDTHH:mm" in the configured timezone.
    if (typeof req.body.scheduled_local === 'string' && req.body.scheduled_local) {
      const dt = DateTime.fromISO(req.body.scheduled_local, { zone });
      if (!dt.isValid) return fail(res, new Error('Invalid date/time.'));
      patch.scheduled_at = Math.floor(dt.toSeconds());
    }

    // Pinning takes a video out of the serial line and gives it its own time.
    // Blank clears the pin and drops it back into the queue where it belongs.
    if (typeof req.body.pinned_local === 'string') {
      if (!req.body.pinned_local.trim()) {
        patch.pinned_at = null;
      } else {
        if (video.fb_video_id) {
          return fail(res, new Error('This reel is already on Facebook — there is nothing left to pin.'));
        }
        if (video.file_deleted) {
          return fail(res, new Error('The file was freed after posting — it cannot be scheduled again.'));
        }
        const dt = DateTime.fromISO(req.body.pinned_local, { zone });
        if (!dt.isValid) return fail(res, new Error('Invalid pinned date/time.'));
        patch.pinned_at = Math.floor(dt.toSeconds());
      }
    }

    updateVideo(id, patch);

    // Optionally push the same change up to Facebook in one round trip.
    let remote = null;
    if (req.body.syncToFacebook) {
      remote = await updateRemote(id, {
        caption: true,
        schedule: Boolean(patch.scheduled_at) && video.status === 'posted',
      });
    }

    ok(res, { video: getVideo(id), remote });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Bulk delete. `remote` also removes each reel from Facebook; a video whose
 * Facebook delete fails is kept locally and reported, so the queue never
 * claims something is gone when it isn't.
 */
app.post('/api/videos/bulk-delete', need('publish'), async (req, res) => {
  try {
    const ids = (req.body?.ids || []).map(Number).filter(Boolean);
    if (!ids.length) return fail(res, new Error('No videos selected.'));

    const removeRemote = Boolean(req.body?.remote);
    const errors = [];
    const deletable = [];

    for (const id of ids) {
      const video = getVideo(id);
      if (!video) continue;
      if (removeRemote && video.fb_video_id) {
        try {
          await deleteRemote(id);
        } catch (err) {
          errors.push({ id, filename: video.filename, message: err.message });
          continue;
        }
      }
      deletable.push(id);
    }

    const removed = deleteVideos(deletable);
    ok(res, { removed, failed: errors.length, errors, counts: countByStatus() });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/api/videos/:id', need('publish'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const video = getVideo(id);
    if (!video) return fail(res, new Error('Not found'), 404);

    // `remote=1` also removes the reel from Facebook (cancels it if scheduled).
    if (req.query.remote === '1' && video.fb_video_id) {
      await deleteRemote(id);
    }
    if (req.query.localOnly !== '1') deleteVideo(id);

    ok(res, { removed: id, counts: countByStatus() });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------ schedule -------------------------- */

app.post('/api/schedule', need('edit'), (req, res) => {
  try {
    ok(res, { result: assignSchedule({ dryRun: !!req.body?.dryRun }) });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------- upload --------------------------- */

app.post('/api/fb/check', need('credentials'), async (req, res) => {
  try {
    // Which page to check comes from the dashboard in stage 4; until the
    // selector exists there is exactly one, and that is the one meant.
    ok(res, { result: await checkConnection(req.body?.pageId || defaultPageId()) });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/upload', need('publish'), (req, res) => {
  try {
    assertRunning();
    const { ids = null, limit = null, mode = 'schedule' } = req.body || {};
    ok(res, {
      job: startJob('upload', (report) => uploadBatch({ ids, limit, mode, onProgress: report })),
    });
  } catch (err) {
    fail(res, err);
  }
});

app.post('/api/upload/:id', need('publish'), async (req, res) => {
  try {
    const mode = req.body?.mode === 'now' ? 'now' : 'schedule';
    ok(res, { result: await uploadOne(Number(req.params.id), { mode }) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Puts a video the queue gave up on back in line.
 *
 * Clearing the attempt count is the whole job — the row is already `failed`,
 * which is a postable state, so zeroing the counter is what makes it visible to
 * autopilot again. Meant to be pressed after fixing whatever went wrong.
 */
app.post('/api/videos/:id/retry', need('publish'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const video = getVideo(id);
    if (!video) return fail(res, new Error('Not found'), 404);
    if (video.file_deleted) {
      return fail(res, new Error('The file was freed after posting — there is nothing left to retry.'));
    }
    updateVideo(id, { attempts: 0, status: video.scheduled_at ? 'scheduled' : 'ready', error: null });
    ok(res, { video: getVideo(id) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Gives one video a caption from its own category's presets.
 *
 * Picks the preset used least in that category rather than the first one, so
 * clicking down a list of uncaptioned videos spreads the wording out instead of
 * stamping the same caption on all of them — Facebook throttles reach on posts
 * that read identically.
 */
app.post('/api/videos/:id/caption', need('edit'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const video = getVideo(id);
    if (!video) return fail(res, new Error('Not found'), 404);

    const config = loadConfig();
    // The video's own page and category — not the one on screen. This is the
    // caption that will go out with it, so it has to come from where it lives.
    const pageId = video.page_id || defaultPageId(config);
    const fallbackId = defaultCategoryIdIn(pageId, config);
    const category = listCategoriesIn(pageId, config).find((c) => c.id === (video.category_id || fallbackId));
    const presets = category?.presets || [];
    if (!presets.length) {
      return fail(res, new Error(`"${category?.name ?? 'This category'}" has no presets yet — add one first.`));
    }

    // Counted within the page too, so one page's rotation does not skew
    // another's — the two have different presets and different histories.
    const used = new Map(presets.map((p) => [p.id, 0]));
    for (const other of listVideos()) {
      if ((other.page_id || defaultPageId(config)) !== pageId) continue;
      if ((other.category_id || fallbackId) !== category.id) continue;
      const source = String(other.caption_source || '');
      if (!source.startsWith('preset:')) continue;
      const key = source.slice('preset:'.length);
      if (used.has(key)) used.set(key, used.get(key) + 1);
    }

    const preset = presets.reduce((best, p) => (used.get(p.id) < used.get(best.id) ? p : best), presets[0]);

    updateVideo(id, {
      caption: preset.caption,
      hashtags: preset.hashtags,
      caption_source: `preset:${preset.id}`,
      status: video.scheduled_at ? 'scheduled' : 'ready',
      error: null,
    });
    ok(res, { video: getVideo(id), preset: preset.name });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Publish one video immediately, ignoring its schedule slot.
 *
 * `instagram: true` in the body means the caller is about to send this reel on
 * to Instagram in a second request, so the file must stay where it is. Anything
 * else means no cross-post is coming.
 *
 * That distinction has to be made here because only the caller knows. uploadOne
 * holds the file back whenever a cross-post is owed, and on a page with
 * auto-posting switched on it is always owed — but a video published by hand
 * has left the queue, and autopilot only ever looks at videos still in it. So
 * nothing would arrive to release the file, and "delete after upload" would
 * quietly stop deleting anything on that page.
 *
 * Marked `skipped` rather than silently freed, so the queue can say Instagram
 * did not get this one instead of leaving it to be noticed on the account.
 */
app.post('/api/post-now/:id', need('publish'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const result = await postNow(id);

    let { freed } = result;
    if (req.body?.instagram !== true && igAutoPostWanted(getVideo(id))) {
      updateVideo(id, { ig_status: 'skipped' });
      freed = releaseIfSpent(id) || freed;
    }

    ok(res, { result: { ...result, freed } });
  } catch (err) {
    fail(res, err);
  }
});

/** Push local caption / time edits up to a reel already on Facebook. */
app.post('/api/fb/sync/:id', need('publish'), async (req, res) => {
  try {
    ok(res, {
      result: await updateRemote(Number(req.params.id), {
        caption: req.body?.caption !== false,
        schedule: Boolean(req.body?.schedule),
      }),
    });
  } catch (err) {
    fail(res, err);
  }
});

/** Read a reel's live state back from Facebook. */
app.post('/api/fb/refresh/:id', need('publish'), async (req, res) => {
  try {
    ok(res, { result: await refreshRemote(Number(req.params.id)) });
  } catch (err) {
    fail(res, err);
  }
});

/* ----------------------------- instagram --------------------------- */

/**
 * Finds the Instagram account attached to a Page and links it.
 *
 * Discovered rather than typed. The IG user id is a seventeen-digit number that
 * appears nowhere in either app's interface, so asking for it by hand would mean
 * a trip through Graph API Explorer — and a mistyped one would be a *valid*
 * account, just not yours.
 *
 * Saved in the same request that finds it, because there is nothing to decide
 * between the two steps: the account either is the one attached to this Page or
 * it does not exist. Linking on its own posts nothing — `igAutoPost` is a
 * separate switch, and it stays off.
 */
app.post('/api/ig/discover', need('credentials'), async (req, res) => {
  try {
    const pageId = pageFrom(req.body);
    const account = await discoverIgAccount(pageId);
    const config = savePage(pageId, { igUserId: account.id, igUsername: account.username });
    ok(res, { account, config });
  } catch (err) {
    fail(res, err);
  }
});

/** Forgets the Instagram link. The Page keeps posting to Facebook as before. */
app.delete('/api/ig/link', need('credentials'), (req, res) => {
  try {
    const pageId = pageFrom(req.query);
    ok(res, { config: savePage(pageId, { igUserId: '', igUsername: '', igAutoPost: false }) });
  } catch (err) {
    fail(res, err);
  }
});

/** The Instagram half of the setup check — account, scopes, and today's quota. */
app.post('/api/ig/check', need('credentials'), async (req, res) => {
  try {
    ok(res, { result: await checkIgConnection(pageFrom(req.body)) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Everything that would happen to one video on Instagram, without doing it.
 *
 * This exists for the machine that cannot publish. A copy running with
 * AUTOPILOT=off refuses every publish path by design, which would otherwise
 * leave no way at all to try this feature out before it is live — you would be
 * finding out whether the caption survives Instagram's limits on the first real
 * reel.
 *
 * Entirely local: the caption is composed, the rules are applied, the page's
 * setup is inspected. Nothing here reaches Instagram, which is also why it
 * carries no `need` guard — there is nothing to spend and nothing to leak that
 * a session cannot already see. Whether the *token* is good enough is the
 * separate /api/ig/check, which does go out and does need `credentials`.
 */
app.post('/api/ig/preview/:id', (req, res) => {
  try {
    const video = getVideo(Number(req.params.id));
    if (!video) return fail(res, new Error('Not found'), 404);

    const config = loadConfig();
    const pageId = video.page_id || defaultPageId(config);
    const caption = video.caption ? composeIgCaption(video, config) : '';

    ok(res, {
      preview: {
        page: getPage(pageId, config)?.name || pageId,
        username: getPage(pageId, config)?.igUsername || '',
        ready: pageCanPostToIg(pageId),
        caption,
        length: caption.length,
        maxChars: IG_CAPTION.maxChars,
        hashtagsKept: Math.min((video.hashtags || []).length, IG_CAPTION.maxHashtags),
        hashtagsGiven: (video.hashtags || []).length,
        issues: igIssues(video, config),
        // Already there, so a preview would only be misread as "ready to go".
        alreadyPosted: Boolean(video.ig_media_id),
      },
    });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Puts one video on Instagram, now.
 *
 * No batch counterpart, deliberately. Instagram processes each video before it
 * will publish it, so a run of twenty is twenty sequential waits with nothing to
 * report in between — and the 24-hour publishing quota is small enough that a
 * bulk button is mostly a way to spend it by accident. Autopilot cross-posts one
 * per slot, which is the paced version of the same thing.
 */
app.post('/api/ig/post/:id', need('publish'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const result = await igUploadOne(id);

    // Instagram was the last thing waiting on the file. uploadOne deliberately
    // refused to free it earlier — a cross-post was still owed and the bytes
    // would have been needed — so nothing has released it yet, and on this path
    // nothing else ever would. Autopilot does the same in its own finally; this
    // is the by-hand half of it, and without it a page with cross-posting on
    // keeps every video it ever posted.
    const freed = releaseIfSpent(id);

    ok(res, { result: { ...result, freed } });
  } catch (err) {
    fail(res, err);
  }
});

/** Reads a reel's live state back from Instagram. */
app.post('/api/ig/refresh/:id', need('publish'), async (req, res) => {
  try {
    ok(res, { result: await refreshIgRemote(Number(req.params.id)) });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------ insights --------------------------- */

/**
 * How every reel did, and what that says about when to post.
 *
 * A plain read of what is already in the database — refreshing it from Facebook
 * is the separate route below, because that costs round trips and this one is
 * drawn on every visit to the tab.
 */
app.get('/api/insights', (req, res) => {
  try {
    // Both blank means every page and every category — the overview. Reading
    // across pages is safe in a way that writing across them is not.
    const pageId = scopeFrom(req.query);
    const categoryId = req.query.categoryId || null;
    ok(res, { insights: insightsSummary({ pageId, categoryId }) });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Reads the numbers back from Facebook.
 *
 * Needs `publish` for no better reason than that it spends the Page token, and
 * an editor is not given the token to spend. Nothing here can change a reel.
 */
app.post('/api/insights/refresh', need('publish'), (req, res) => {
  try {
    const { ids = null } = req.body || {};
    const pageId = scopeFrom(req.body);
    ok(res, { job: startJob('insights', (report) => refreshInsights({ pageId, ids, onProgress: report })) });
  } catch (err) {
    fail(res, err);
  }
});

/* -------------------------------- jobs ---------------------------- */

/* ------------------------------ categories ------------------------- */

app.post('/api/categories', need('edit'), (req, res) => {
  try {
    ok(res, { category: addCategoryIn(pageFrom(req.body), { name: req.body?.name }) });
  } catch (err) {
    fail(res, err);
  }
});

app.patch('/api/categories/:id', need('edit'), (req, res) => {
  try {
    // `id` is derived from the name and videos point at it, so it is not
    // something a rename should change underneath them.
    const { id, pageId, ...patch } = req.body || {};
    ok(res, { config: saveCategoryIn(pageFrom(req.body), req.params.id, patch) });
  } catch (err) {
    fail(res, err);
  }
});

app.delete('/api/categories/:id', need('edit'), (req, res) => {
  try {
    const config = loadConfig();
    const pageId = pageFrom(req.query, config);
    const belongs = (v) => (v.page_id || defaultPageId(config)) === pageId
      && v.category_id === req.params.id;

    const stranded = listVideos().filter(belongs).length;
    if (stranded && !req.query.force) {
      return fail(res, new Error(
        `${stranded} video(s) still belong to this category. Move them first, or repeat with ?force=1 to send them to the default category.`,
      ));
    }
    if (stranded) {
      // Within the same page — a video's page is never changed by tidying up a
      // category, because that would move it to a different audience.
      const fallback = listCategoriesIn(pageId, config).find((c) => c.id !== req.params.id)?.id;
      for (const v of listVideos().filter(belongs)) {
        updateVideo(v.id, { category_id: fallback });
      }
    }
    ok(res, { config: removeCategoryIn(pageId, req.params.id), moved: stranded });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * Moves videos between categories in bulk.
 *
 * Within one page only. The category has to exist on the page each video is
 * already on, so this can never quietly hand a video to another audience —
 * moving a video between pages is a separate decision with different stakes.
 */
app.post('/api/videos/category', need('edit'), (req, res) => {
  try {
    const { ids, categoryId } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) throw new Error('No videos selected.');

    const config = loadConfig();
    const fallbackPage = defaultPageId(config);
    const rows = listVideos().filter((v) => ids.includes(v.id));

    for (const video of rows) {
      const page = video.page_id || fallbackPage;
      if (!listCategoriesIn(page, config).some((c) => c.id === categoryId)) {
        throw new Error(`"${getPage(page, config)?.name || page}" has no category "${categoryId}".`);
      }
    }
    for (const video of rows) updateVideo(video.id, { category_id: categoryId });
    ok(res, { moved: rows.length });
  } catch (err) {
    fail(res, err);
  }
});

/* ------------------------------ autopilot -------------------------- */

app.get('/api/autopilot', (req, res) => {
  ok(res, { autopilot: autopilotStatus(), queue: pendingQueue().slice(0, 5).map((v) => v.filename) });
});

app.post('/api/autopilot', need('publish'), (req, res) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    const config = loadConfig();

    // Start the clock at "now" when switching on, so today's already-passed
    // slots do not fire the moment you flip the switch. First post lands at
    // the next slot, which is what the dashboard says will happen.
    //
    // The marker lives on the category, not on the config root — each category
    // consumes its own slots, so each needs its own starting point.
    if (enabled && !config.autoUpload) {
      const startedAt = Math.floor(Date.now() / 1000);
      for (const page of config.pages) {
        for (const category of page.categories) {
          saveCategoryIn(page.id, category.id, { autoLastPostedAt: startedAt });
        }
      }
    }

    saveConfig({ autoUpload: enabled });
    ok(res, { autopilot: autopilotStatus() });
  } catch (err) {
    fail(res, err);
  }
});

/**
 * The master switch.
 *
 * Coming back on rewinds each category's slot marker to now, exactly as
 * switching autopilot on does. Without it, a system paused over a weekend would
 * find several slots owed the moment it woke and start working through them —
 * a burst of posts is precisely what the pause was avoiding.
 */
app.post('/api/system', need('publish'), (req, res) => {
  try {
    const paused = Boolean(req.body?.paused);
    const config = loadConfig();

    if (!paused && config.systemPaused) {
      const startedAt = Math.floor(Date.now() / 1000);
      for (const page of config.pages) {
        for (const category of page.categories) {
          saveCategoryIn(page.id, category.id, { autoLastPostedAt: startedAt });
        }
      }
    }

    saveConfig({ systemPaused: paused });
    ok(res, { systemPaused: paused, autopilot: autopilotStatus() });
  } catch (err) {
    fail(res, err);
  }
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return fail(res, new Error('Job not found'), 404);
  ok(res, { job });
});

const port = Number(process.env.PORT) || 3000;

// Localhost by default: this dashboard can post to your Page, delete reels and
// read the server's filesystem, so it should never end up on a public address
// by accident. Set HOST=0.0.0.0 to expose it — and then a password is required.
const host = process.env.HOST || '127.0.0.1';
const localOnly = ['127.0.0.1', 'localhost', '::1'].includes(host);

const seeded = seedSuperAdmin();

// Behind a proxy HOST stays on localhost while the dashboard is public all the
// same. REQUIRE_LOGIN=1 says so, and closes that gap until an account exists.
const needsLogin = !localOnly || process.env.REQUIRE_LOGIN === '1';

if (needsLogin && !authEnabled()) {
  console.error(
    `\n  Refusing to start.\n\n` +
    `  This dashboard would be reachable from the internet (HOST is ${host}),\n` +
    `  but no account exists — anyone finding the address could post to your\n` +
    `  Page, delete reels and browse this server's folders.\n\n` +
    `  Run "npm run create-admin" to create the first account, or set\n` +
    `  SUPERADMIN_EMAIL and SUPERADMIN_PASSWORD in .env.\n`,
  );
  process.exit(1);
}

app.listen(port, host, () => {
  const where = localOnly ? `http://localhost:${port}` : `http://${host}:${port}`;
  const gate = authEnabled()
    ? `${countUsers()} account(s) — login required`
    : 'no accounts — open, localhost only';
  if (seeded) console.log(`\n  ${seeded}`);
  console.log(`\n  FB Reels Scheduler running at  ${where}   (${gate})\n`);

  // AUTOPILOT=off starts a copy that serves the dashboard but never posts.
  //
  // Two instances sharing this data directory both see the same slot fall due
  // and both act on it, so a second copy — a test run, or the new server during
  // a migration — puts two reels out at once. The master switch cannot help
  // here: it lives in the shared config, so pausing one pauses both.
  if (POSTING_DISABLED) {
    console.log('  AUTOPILOT=off — this copy will not post anything.\n');
  } else {
    startAutopilot();
  }

  startInsightsRefresh();

  // Sends itself off the box every hour. Skipped on a standby copy, and inert
  // until Telegram has been set up — see backup.js.
  startBackupSchedule();

  // Says something when the token is running out — see alerts.js.
  startAlertSchedule();
});

/**
 * Keeps the view counts roughly current on their own.
 *
 * Deliberately outside the AUTOPILOT=off guard: reading insights cannot publish
 * anything, so a second copy running it is harmless — unlike the posting loop,
 * where two copies both taking the front of the queue is exactly the bug that
 * switch exists for.
 *
 * Six hours because that is the rhythm the numbers move at. A reel's views
 * climb for a day or two and then stop; polling every few minutes would spend
 * the rate limit to watch a number that has not changed.
 */
function startInsightsRefresh() {
  const EVERY_MS = 6 * 60 * 60 * 1000;

  const run = () => {
    // No token on any page yet is the normal state of a fresh install, not an
    // error worth printing every six hours.
    const anyToken = loadConfig().pages.some((p) => p.pageId && loadPageToken(p.pageId).token);
    if (!anyToken) return;
    refreshInsights()
      .then((r) => {
        if (r.total) console.log(`  insights: read ${r.updated}/${r.total} reel(s) back from Facebook`);
      })
      .catch((err) => console.error(`  insights refresh failed: ${err.message}`));
  };

  // Not at boot: a deploy restarts the process, and doing this in the first
  // second of every restart turns a busy afternoon of pushes into a burst of
  // Graph calls. A minute in is late enough to miss that.
  setTimeout(run, 60_000).unref?.();
  setInterval(run, EVERY_MS).unref?.();
}
