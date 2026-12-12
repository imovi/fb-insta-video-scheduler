import fs from 'node:fs';
import path from 'node:path';
import { listVideos, updateVideo, getVideo } from './db.js';
import { loadConfig, getPage, POSTING_DISABLED } from './config.js';
import { loadPageToken } from './credentials.js';
import { composeDescription } from './captioner.js';
import { igAutoPostWanted } from './igReels.js';
import { MIN_LEAD_MINUTES } from './scheduler.js';
import { isPhotoPost, publishPhotosToPage } from './photoPosts.js';

const GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v23.0';

/**
 * Overridable so the expiry warnings can be driven against a stub. A token
 * with a week left is not something you can arrange on demand, and the branch
 * that fires at that moment is the one nobody would otherwise ever see run.
 * Unset everywhere except in a test.
 */
const GRAPH = `${process.env.FB_GRAPH_BASE || 'https://graph.facebook.com'}/${GRAPH_VERSION}`;

/**
 * The Facebook id and token for one page, by its config slug.
 *
 * Two identifiers meet here and it is worth being clear about which is which:
 * the slug is what the config and `videos.page_id` use, the Facebook Page id is
 * what the token belongs to and what Graph is addressed by. This is the only
 * place that turns one into the other.
 *
 * Every failure names the page. "No access token yet" is a very different
 * problem when three pages are configured and only one of them is broken.
 */
export function credentialsForPage(pageSlug) {
  const slug = String(pageSlug || '').trim();
  if (!slug) throw new Error('No page given — this is a bug, not a setup problem.');

  const page = getPage(slug);
  if (!page) throw new Error(`No page "${slug}" in the config.`);
  if (!page.pageId) {
    throw new Error(`"${page.name}" has no Facebook Page ID yet — add it in the Facebook setup panel.`);
  }

  const { token, source } = loadPageToken(page.pageId);
  if (!token) {
    throw new Error(`No access token for "${page.name}" yet — add it in the Facebook setup panel.`);
  }
  return { page, pageId: page.pageId, token, source };
}

/**
 * The credentials for whichever page a video belongs to.
 *
 * A row with no page cannot be published. It could be sent to the default page
 * instead, and that is exactly the guess this system must not make: the video
 * would go out to an audience nobody chose, and a reel cannot be unpublished
 * from the people who already saw it.
 */
function credentialsForVideo(video) {
  if (!video?.page_id) {
    throw new Error(`"${video?.filename || 'This video'}" belongs to no page — set one before posting it.`);
  }
  return credentialsForPage(video.page_id);
}

/**
 * Whether a page is set up well enough to post, without trying.
 *
 * Autopilot asks this before it hands a video to uploadOne, because uploadOne
 * marks a row failed and counts the attempt — three ticks with a missing token
 * would abandon three perfectly good videos for a problem that was never
 * theirs. A setup answer has to come back before anything is spent on it.
 */
export function pageCanPost(pageSlug) {
  try {
    credentialsForPage(pageSlug);
    return { ok: true, reason: null };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function graphError(response) {
  let detail;
  try {
    const body = await response.json();
    detail = body?.error?.message || JSON.stringify(body);
  } catch {
    detail = await response.text().catch(() => response.statusText);
  }
  return new Error(`Facebook API ${response.status}: ${detail}`);
}

const REQUIRED_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
];

// `publish_video` is the old Page-video scope. Tokens from the "Manage
// everything on your Page" use case never carry it, yet /video_reels publishes
// fine on `pages_manage_posts` alone — verified against a live Page. Listing it
// as required only produced a red cross on a working setup.

/**
 * Full setup check for one page: is the token alive, does it actually belong to
 * the Page id the config claims, does it carry every permission an upload
 * needs, and when does it die. Returns a list of checks rather than throwing,
 * so the UI can show which one failed instead of a single opaque error.
 */
export async function checkConnection(pageSlug) {
  const checks = [];
  const add = (label, state, detail) => checks.push({ label, state, detail });

  let pageId;
  let token;
  try {
    let source;
    ({ pageId, token, source } = credentialsForPage(pageSlug));
    add('Credentials saved', 'pass', `Page ID ${pageId} (from ${source})`);
  } catch (err) {
    add('Credentials saved', 'fail', err.message);
    return { ok: false, checks, graphVersion: GRAPH_VERSION };
  }

  // 1. Can the token read the Page it claims to manage?
  let page = null;
  const pageRes = await fetch(
    `${GRAPH}/${pageId}?fields=id,name,category,followers_count&access_token=${encodeURIComponent(token)}`,
  );
  if (pageRes.ok) {
    page = await pageRes.json();
    add('Token can read the Page', 'pass', `${page.name} (${page.category || 'Page'})`);
  } else {
    const err = await graphError(pageRes);
    add('Token can read the Page', 'fail', err.message);
    return { ok: false, checks, graphVersion: GRAPH_VERSION };
  }

  // 2. Is the id we hold really this Page's id? A token filed under the wrong
  //    Page is the one setup mistake that publishes to a stranger's audience.
  if (String(page.id) === String(pageId)) {
    add('Page ID matches the token', 'pass', String(page.id));
  } else {
    add('Page ID matches the token', 'fail',
      `stored as ${pageId} but the token resolves to ${page.id}`);
  }

  // 3. Token type, expiry and scopes. Best effort — some token types cannot
  //    introspect themselves, and that is not a failure on its own.
  const debugRes = await fetch(
    `${GRAPH}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`,
  );

  if (debugRes.ok) {
    const { data } = await debugRes.json();

    const isPageToken = data?.type === 'PAGE';
    add('Token type', isPageToken ? 'pass' : 'warn',
      isPageToken ? 'PAGE token — correct for posting Reels' : `${data?.type || 'unknown'} — a PAGE token is what you want`);

    if (data?.expires_at === 0) {
      add('Token expiry', 'pass', 'Never expires');
    } else if (data?.expires_at) {
      const when = new Date(data.expires_at * 1000);
      const days = Math.round((data.expires_at * 1000 - Date.now()) / 86400000);
      add('Token expiry', days > 7 ? 'pass' : 'warn',
        `${when.toISOString().slice(0, 10)} (${days} day${days === 1 ? '' : 's'} left)`);
    } else {
      add('Token expiry', 'warn', 'Facebook did not report an expiry');
    }

    const scopes = data?.scopes || [];
    const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
    add('Required permissions', missing.length ? 'fail' : 'pass',
      missing.length ? `Missing: ${missing.join(', ')}` : REQUIRED_SCOPES.join(', '));
  } else {
    add('Token details', 'warn', 'Could not introspect the token — permissions and expiry unknown.');
  }

  // 4. Can we actually reach the Reels endpoint for this Page?
  const reelsRes = await fetch(
    `${GRAPH}/${pageId}/video_reels?limit=1&access_token=${encodeURIComponent(token)}`,
  );
  if (reelsRes.ok) {
    add('Reels endpoint reachable', 'pass', 'Ready to upload');
  } else {
    const err = await graphError(reelsRes);
    add('Reels endpoint reachable', 'fail', err.message);
  }

  return {
    ok: checks.every((c) => c.state !== 'fail'),
    checks,
    page,
    graphVersion: GRAPH_VERSION,
  };
}

/**
 * When one page's token dies, as a number rather than a sentence.
 *
 * checkConnection already reports this, but as display text for a panel
 * somebody has to open. Nothing opens it on a schedule, so a token quietly
 * reaching its last week is exactly the kind of thing nobody notices until
 * every post has already stopped.
 */
export async function tokenExpiry(pageSlug) {
  const { token } = credentialsForPage(pageSlug);

  const res = await fetch(
    `${GRAPH}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`,
  );
  if (!res.ok) throw await graphError(res);

  const { data } = await res.json();

  // A token can be dead for reasons that have nothing to do with a date — the
  // user token behind it was revoked, the password changed, the app lost a
  // permission. `is_valid` is the only field that catches those.
  if (data?.is_valid === false) {
    return { valid: false, neverExpires: false, expiresAt: null, daysLeft: 0 };
  }

  // Facebook reports 0 for "never", which is what a system user token gives.
  if (!data?.expires_at) {
    return { valid: true, neverExpires: true, expiresAt: null, daysLeft: null };
  }

  const expiresAt = Number(data.expires_at);
  return {
    valid: true,
    neverExpires: false,
    expiresAt,
    daysLeft: Math.floor((expiresAt * 1000 - Date.now()) / 86400000),
  };
}

/**
 * Trades a non-Page token for the Page's own token.
 *
 * A Business Manager System User token is a *user* token. It reads the Page
 * fine, so the setup checks all pass, but /video_reels rejects it with
 * "Invalid OAuth 2.0 Access Token" — that endpoint only accepts a PAGE token.
 * The Page token derived from a never-expiring system user token never expires
 * either, so this keeps the whole point of using a system user.
 *
 * Returns the token unchanged when it is already a Page token, or when the
 * exchange fails — the setup checker will report the real problem.
 */
export async function resolvePageToken(pageId, token) {
  try {
    const res = await fetch(
      `${GRAPH}/${pageId}?fields=access_token&access_token=${encodeURIComponent(token)}`,
    );
    if (!res.ok) return { token, exchanged: false };
    const data = await res.json();
    if (!data.access_token || data.access_token === token) return { token, exchanged: false };
    return { token: data.access_token, exchanged: true };
  } catch {
    return { token, exchanged: false };
  }
}

/**
 * Does this token actually belong to this Page?
 *
 * Asked before a token is stored, not after. Without it the wrong token saves
 * happily and the only thing that says so is the setup check, which somebody
 * has to remember to press — so a Page can sit there looking configured, with a
 * green token column, and simply never post.
 *
 * The check is `id`, not "did the call succeed": a token for another Page in
 * the same portfolio can often read a Page it cannot manage, so a 200 alone
 * proves nothing. Only the id coming back equal to the one being saved does.
 */
export async function verifyPageToken(fbPageId, token) {
  const id = String(fbPageId || '').trim();
  try {
    const res = await fetch(
      `${GRAPH}/${id}?fields=id,name&access_token=${encodeURIComponent(token)}`,
    );
    if (!res.ok) {
      const err = await graphError(res);
      return { ok: false, error: err.message };
    }
    const page = await res.json();
    if (String(page.id) !== id) {
      return { ok: false, error: `That token belongs to Page ${page.id} (${page.name}), not ${id}.` };
    }
    return { ok: true, name: page.name };
  } catch (err) {
    // A network failure is not a wrong token, and must not be reported as one.
    return { ok: false, error: `Could not reach Facebook to check the token — ${err.message}` };
  }
}

/** Phase 1 — reserve a video id and get the upload endpoint. */
async function startUpload({ pageId, token }) {
  const res = await fetch(`${GRAPH}/${pageId}/video_reels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ upload_phase: 'start', access_token: token }),
  });
  if (!res.ok) throw await graphError(res);

  const data = await res.json();
  if (!data.video_id || !data.upload_url) {
    throw new Error(`Unexpected start response: ${JSON.stringify(data)}`);
  }
  return data;
}

/** Asks the upload endpoint how many bytes it already has (used to resume). */
async function currentOffset(uploadUrl, token) {
  const res = await fetch(uploadUrl, {
    method: 'GET',
    headers: { Authorization: `OAuth ${token}` },
  });
  if (!res.ok) return 0;
  const data = await res.json().catch(() => ({}));
  // rupload answers with `offset`; the older Graph video endpoints use
  // `start_offset`. Read both so a retry resumes instead of restarting at 0.
  return Number(data.offset ?? data.start_offset ?? 0) || 0;
}

/**
 * Phase 2 — send the file bytes to rupload.facebook.com.
 *
 * The body has to be a Buffer, not a stream. A stream body makes Node send
 * `Transfer-Encoding: chunked` with no Content-Length, and rupload rejects that
 * with "Invalid Header format: expected either both Content-Length and
 * X-Entity-Length, or Transfer-Encoding alone". A Buffer gives undici a known
 * length, so Content-Length goes out and we can pair it with X-Entity-Length.
 */
async function transferFile(uploadUrl, token, filePath, sizeBytes, { attempts = 3 } = {}) {
  const bytes = await fs.promises.readFile(filePath);
  const filename = path.basename(filePath);
  let offset = 0;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      // On a retry Facebook may already hold the first `offset` bytes.
      const chunk = offset ? bytes.subarray(offset) : bytes;
      const res = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${token}`,
          offset: String(offset),
          file_size: String(sizeBytes),
          'X-Entity-Name': filename,
          'X-Entity-Length': String(sizeBytes),
          'X-Entity-Type': 'video/mp4',
        },
        body: chunk,
      });

      if (!res.ok) throw await graphError(res);

      const data = await res.json().catch(() => ({}));
      if (data.success === false) {
        throw new Error(`Upload rejected: ${JSON.stringify(data)}`);
      }
      return data;
    } catch (err) {
      if (attempt === attempts) throw err;
      // Resume from wherever Facebook says it stopped.
      offset = await currentOffset(uploadUrl, token).catch(() => 0);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

/** Phase 3 — publish or schedule the reel. */
async function finishUpload({ pageId, token }, { videoId, description, scheduledAt }) {
  const params = new URLSearchParams({
    upload_phase: 'finish',
    video_id: videoId,
    access_token: token,
    description,
  });

  if (scheduledAt) {
    params.set('video_state', 'SCHEDULED');
    params.set('scheduled_publish_time', String(scheduledAt));
  } else {
    params.set('video_state', 'PUBLISHED');
  }

  const res = await fetch(`${GRAPH}/${pageId}/video_reels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  if (!res.ok) throw await graphError(res);
  return res.json();
}

/** All three phases for one reel. Returns Facebook's id for it. */
async function sendReel(creds, video, scheduledAt) {
  const { video_id, upload_url } = await startUpload(creds);
  await transferFile(upload_url, creds.token, video.path, video.size_bytes);
  await finishUpload(creds, {
    videoId: video_id,
    description: composeDescription(video),
    scheduledAt,
  });
  return video_id;
}

/** Reels come back as a path, photo posts as a whole address. */
const fullPermalink = (url) => (url ? new URL(url, 'https://www.facebook.com').href : null);

async function fetchPermalink(videoId, token) {
  try {
    const res = await fetch(
      `${GRAPH}/${videoId}?fields=permalink_url&access_token=${encodeURIComponent(token)}`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return fullPermalink(data.permalink_url);
  } catch {
    return null;
  }
}

/**
 * Deletes the local file once every network that wants it has it.
 *
 * Only the bytes go. The row keeps the filename, spec, caption, times and the
 * Facebook link, so the queue still reads as a full history — it just cannot be
 * re-uploaded, which is fine for something already published.
 *
 * "Every network" is the part that changed when Instagram arrived. Instagram
 * has to be handed the same file, minutes later and by a different code path,
 * so freeing it the moment Facebook is done would make the cross-post
 * permanently impossible — and silently, since the row would look posted. So
 * this is called twice, once from each side, and only the last one through
 * actually deletes anything.
 *
 * The give-up count in igAutoPostWanted is what stops a cross-post that can
 * never succeed from pinning its video on disk forever.
 *
 * A failure here is never fatal: the reel is already live, and a leftover file
 * is a smaller problem than an upload reported as failed.
 */
export function releaseIfSpent(videoId) {
  if (!loadConfig().deleteAfterUpload) return false;

  const video = getVideo(videoId);
  if (!video || video.file_deleted) return false;
  if (!video.fb_video_id) return false;          // Facebook has not had it yet
  if (igAutoPostWanted(video)) return false;     // Instagram still needs it

  try {
    if (isPhotoPost(video)) fs.rmSync(video.path, { recursive: true, force: true });
    else if (fs.existsSync(video.path)) fs.unlinkSync(video.path);
    updateVideo(videoId, { file_deleted: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Uploads one video.
 *
 * mode 'schedule' — hands Facebook the video's `scheduled_at` time and lets
 *                   Facebook publish it later (no machine needs to stay on).
 * mode 'now'      — publishes immediately, ignoring any schedule slot.
 */
export async function uploadOne(videoId, { mode = 'schedule' } = {}) {
  // The master switch is enforced here rather than in the routes, because every
  // way of publishing — autopilot, Post now, a bulk upload, one row's button —
  // comes through this function. A check in the dashboard alone would only be
  // a greyed-out button, not a guarantee.
  //
  // AUTOPILOT=off is enforced in the same place and for the same reason. It
  // used to stop only the autopilot loop, so a standby copy still published
  // whenever somebody pressed Post now — which is the very collision the
  // variable exists to prevent, arrived at by hand instead of by timer.
  if (POSTING_DISABLED) {
    throw new Error(
      'This copy runs with AUTOPILOT=off — it can show the queue but never posts. '
      + 'Publish from the copy that is actually running the schedule.',
    );
  }
  if (loadConfig().systemPaused) {
    throw new Error('The system is paused — switch it back on to post anything.');
  }

  const video = getVideo(videoId);
  if (!video) throw new Error(`Video ${videoId} not found.`);

  // The video decides which Page this goes to, and so which token signs it.
  // Read before anything else is checked, so a row pointing at a page that has
  // no token stops here rather than halfway through an upload.
  const creds = credentialsForVideo(video);

  if (!video.valid) {
    throw new Error(isPhotoPost(video) ? 'The pictures do not meet the photo rules.' : 'Video does not meet the Reels spec.');
  }
  if (!video.caption) throw new Error('No caption written yet.');
  if (video.file_deleted) {
    throw new Error('The file was freed after it was posted — it cannot be uploaded again.');
  }
  if (!fs.existsSync(video.path)) throw new Error(`File missing: ${video.path}`);

  let scheduledAt = null;
  if (mode === 'schedule') {
    if (!video.scheduled_at) throw new Error('No schedule slot assigned yet.');
    const minAt = Math.floor(Date.now() / 1000) + MIN_LEAD_MINUTES * 60;
    if (video.scheduled_at < minAt) {
      throw new Error(
        `Scheduled time is less than ${MIN_LEAD_MINUTES} minutes away — re-run Schedule to shift it forward, or use Post now.`,
      );
    }
    scheduledAt = video.scheduled_at;
  }

  updateVideo(videoId, { status: 'uploading', error: null });

  try {
    const video_id = isPhotoPost(video)
      ? await publishPhotosToPage(creds, {
        folder: video.path, message: composeDescription(video), scheduledAt,
      })
      : await sendReel(creds, video, scheduledAt);

    const permalink = await fetchPermalink(video_id, creds.token);
    updateVideo(videoId, {
      status: mode === 'now' ? 'published' : 'posted',
      scheduled_at: scheduledAt,
      attempts: 0,                 // it worked — earlier failures no longer count
      // When it went. `scheduled_at` cannot answer this: a "post now" clears it,
      // and updated_at moves every time the row is edited afterwards.
      posted_at: Math.floor(Date.now() / 1000),
      pinned_at: null,             // the pin has been honoured, clear it
      fb_video_id: video_id,
      fb_permalink: permalink,
      error: null,
    });

    const freed = releaseIfSpent(videoId);

    return { id: videoId, mode, fb_video_id: video_id, permalink, freed };
  } catch (err) {
    // Counted so a video that can never upload stops holding up the queue —
    // see GIVE_UP_AFTER in autopilot.js.
    updateVideo(videoId, {
      status: 'failed',
      error: err.message,
      attempts: (video.attempts || 0) + 1,
    });
    throw err;
  }
}

/** Uploads and publishes right now — no schedule slot needed. */
export function postNow(videoId) {
  return uploadOne(videoId, { mode: 'now' });
}

/**
 * Uploads the whole scheduled queue, one at a time with a gap between each
 * so we don't trip Facebook's rate limits.
 */
export async function uploadBatch({ pageId = null, ids = null, limit = null, gapMs = 5000, mode = 'schedule', onProgress } = {}) {
  // Fail fast rather than repeating the same refusal once per video. uploadOne
  // enforces both of these too — that is the guarantee; these two lines are so
  // the answer is one clear sentence instead of a hundred identical ones.
  if (POSTING_DISABLED) {
    throw new Error(
      'This copy runs with AUTOPILOT=off — it can show the queue but never posts. '
      + 'Publish from the copy that is actually running the schedule.',
    );
  }
  // Only checkable up front when the batch is one page's. Left to uploadOne
  // otherwise, which asks per video — a batch spanning pages has as many
  // answers as it has pages, and picking one of them to check would be a guess.
  if (pageId) credentialsForPage(pageId);

  let queue = listVideos().filter((v) => {
    if (!v.valid || !v.caption) return false;
    if (!['ready', 'scheduled', 'failed'].includes(v.status)) return false;
    return mode === 'now' ? true : Boolean(v.scheduled_at);
  });
  if (pageId) queue = queue.filter((v) => v.page_id === pageId);
  if (ids) queue = queue.filter((v) => ids.includes(v.id));
  if (limit) queue = queue.slice(0, limit);

  const results = { total: queue.length, uploaded: 0, failed: 0, errors: [] };

  for (const [i, video] of queue.entries()) {
    try {
      await uploadOne(video.id, { mode });
      results.uploaded += 1;
    } catch (err) {
      results.failed += 1;
      results.errors.push({ id: video.id, filename: video.filename, message: err.message });
    }
    onProgress?.({ ...results, current: video.filename });
    if (i < queue.length - 1 && gapMs) {
      await new Promise((r) => setTimeout(r, gapMs));
    }
  }

  return results;
}

/* ------------------------------------------------------------------ *
 * Managing reels that are already on Facebook
 * ------------------------------------------------------------------ */

function requireRemote(videoId) {
  const video = getVideo(videoId);
  if (!video) throw new Error(`Video ${videoId} not found.`);
  if (!video.fb_video_id) throw new Error('This video has not been uploaded to Facebook yet.');
  return video;
}

/**
 * Pushes local edits to Facebook.
 *
 * - The caption can be changed on a scheduled reel and on a published one.
 * - The publish time can only be moved while the reel is still scheduled;
 *   Facebook rejects it once the reel has gone live.
 */
export async function updateRemote(videoId, { caption = true, schedule = false } = {}) {
  const video = requireRemote(videoId);
  const { token } = credentialsForVideo(video);

  const params = new URLSearchParams({ access_token: token });
  if (caption) params.set(isPhotoPost(video) ? 'message' : 'description', composeDescription(video));

  if (schedule) {
    if (video.status === 'published') {
      throw new Error('This reel is already live — its publish time can no longer be changed.');
    }
    if (!video.scheduled_at) throw new Error('No schedule slot assigned.');
    const minAt = Math.floor(Date.now() / 1000) + MIN_LEAD_MINUTES * 60;
    if (video.scheduled_at < minAt) {
      throw new Error(`New time must be at least ${MIN_LEAD_MINUTES} minutes from now.`);
    }
    params.set('scheduled_publish_time', String(video.scheduled_at));
  }

  const res = await fetch(`${GRAPH}/${video.fb_video_id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  if (!res.ok) throw await graphError(res);

  updateVideo(videoId, { error: null });
  return { ok: true, id: videoId, updated: { caption, schedule } };
}

/**
 * Deletes the reel from Facebook. Works for both scheduled (cancels it) and
 * already-published reels (removes the post). The local queue row is kept so
 * the video can be re-uploaded — use removeLocal to drop it entirely.
 */
export async function deleteRemote(videoId) {
  const video = requireRemote(videoId);
  const { token } = credentialsForVideo(video);

  const res = await fetch(
    `${GRAPH}/${video.fb_video_id}?access_token=${encodeURIComponent(token)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw await graphError(res);

  updateVideo(videoId, {
    status: video.scheduled_at ? 'scheduled' : 'ready',
    fb_video_id: null,
    fb_permalink: null,
    error: null,
  });
  return { ok: true, id: videoId };
}

/** Reads the live state of a reel back from Facebook. */
export async function refreshRemote(videoId) {
  const video = requireRemote(videoId);
  const { token } = credentialsForVideo(video);

  const fields = isPhotoPost(video)
    ? 'id,message,permalink_url,created_time,scheduled_publish_time,is_published'
    : 'id,description,permalink_url,created_time,scheduled_publish_time,published';
  const res = await fetch(
    `${GRAPH}/${video.fb_video_id}?fields=${fields}&access_token=${encodeURIComponent(token)}`,
  );
  if (!res.ok) throw await graphError(res);

  const remote = await res.json();
  updateVideo(videoId, {
    status: (remote.published ?? remote.is_published) === false ? 'posted' : 'published',
    fb_permalink: fullPermalink(remote.permalink_url) || video.fb_permalink,
    // Facebook knows exactly when it went out. For reels posted before this
    // column existed, asking it is the only way to fill the gap — and its
    // answer beats ours anyway.
    posted_at: remote.created_time
      ? Math.floor(new Date(remote.created_time).getTime() / 1000)
      : video.posted_at,
  });
  return remote;
}
