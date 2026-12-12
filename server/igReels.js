import fs from 'node:fs';
import { getVideo, updateVideo } from './db.js';
import { loadConfig, getPage, POSTING_DISABLED } from './config.js';
import { loadPageToken } from './credentials.js';
import { composeDescription } from './captioner.js';
import { isPhotoPost, createIgPhotoContainer } from './photoPosts.js';

/**
 * Posting the same reel to Instagram.
 *
 * This is a second destination for a video that already has a Page, a category,
 * a caption and a slot — not a second queue. Everything that decides *what* goes
 * out and *when* stays exactly where it was; this file only knows how to put one
 * already-chosen video on Instagram.
 *
 * The one thing Instagram does differently, and the reason this could not just
 * be a flag on fbReels.js: **there is no scheduled_publish_time.** Facebook
 * takes a future timestamp and publishes the reel itself, so the machine that
 * uploaded it can be off for a week. Instagram has no such field — a container
 * expires 24 hours after it is created, so it cannot even be prepared in
 * advance. Something has to be awake at the moment of publication and call
 * media_publish.
 *
 * That is survivable here only because autopilot already works that way: it
 * uploads one video per slot, in real time, with mode 'now' (see the comment at
 * the top of autopilot.js). Instagram fits that loop without changing it. What
 * it does mean is that a slot missed while the VPS is down is a post that never
 * happens on Instagram, where on Facebook it would still have gone out.
 *
 * Version and base are duplicated from fbReels.js rather than imported. Two
 * constant lines are a smaller cost than a new import edge into the file that
 * publishes to Facebook — this whole feature is meant to be removable by
 * deleting a file and reverting a branch.
 */
const GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v23.0';
const GRAPH = `${process.env.FB_GRAPH_BASE || 'https://graph.facebook.com'}/${GRAPH_VERSION}`;
const RUPLOAD = `${process.env.IG_RUPLOAD_BASE || 'https://rupload.facebook.com'}/ig-api-upload/${GRAPH_VERSION}`;

/**
 * Instagram's caption rules, which are not Facebook's.
 *
 * A Facebook description has no practical length limit and no tag ceiling, so
 * nothing upstream has ever had to care. Instagram rejects the whole publish
 * over either of these, after the bytes have already been uploaded — so they are
 * enforced here, before the container is even created.
 */
export const IG_CAPTION = {
  maxChars: 2200,
  maxHashtags: 30,
};

/** Instagram Reels accepts a good deal more than Facebook Reels does. */
export const IG_REELS_SPEC = {
  minDurationSec: 3,
  maxDurationSec: 900,          // 15 minutes
  containers: ['mp4', 'mov'],
  maxSizeBytes: 1024 * 1024 * 1024,
};

async function graphError(response) {
  let detail;
  try {
    const body = await response.json();
    detail = body?.error?.error_user_msg || body?.error?.message || JSON.stringify(body);
  } catch {
    detail = await response.text().catch(() => response.statusText);
  }
  return new Error(`Instagram API ${response.status}: ${detail}`);
}

/* ------------------------------------------------------------------ *
 * Credentials
 *
 * There is no separate Instagram token. An Instagram Business account that is
 * linked to a Page is published to with that **Page's** token — the same one
 * fbReels.js already holds — provided the token carries `instagram_basic` and
 * `instagram_content_publish`. So nothing new is stored, and a page that can
 * post to Facebook is one scope grant away from posting to Instagram.
 * ------------------------------------------------------------------ */

export function igCredentialsForPage(pageSlug) {
  const slug = String(pageSlug || '').trim();
  if (!slug) throw new Error('No page given — this is a bug, not a setup problem.');

  const page = getPage(slug);
  if (!page) throw new Error(`No page "${slug}" in the config.`);
  if (!page.pageId) {
    throw new Error(`"${page.name}" has no Facebook Page ID yet — add it in the Facebook setup panel.`);
  }
  if (!page.igUserId) {
    throw new Error(`"${page.name}" has no Instagram account linked yet — press "Find Instagram" in the Facebook setup panel.`);
  }

  const { token, source } = loadPageToken(page.pageId);
  if (!token) {
    throw new Error(`No access token for "${page.name}" yet — add it in the Facebook setup panel.`);
  }
  return { page, igUserId: page.igUserId, pageId: page.pageId, token, source };
}

function igCredentialsForVideo(video) {
  if (!video?.page_id) {
    throw new Error(`"${video?.filename || 'This video'}" belongs to no page — set one before posting it.`);
  }
  return igCredentialsForPage(video.page_id);
}

/**
 * Whether a page is set up well enough to post to Instagram, without trying.
 *
 * Same contract and same reason as pageCanPost in fbReels.js: autopilot asks
 * before it spends an attempt, so a missing link is reported as a setup problem
 * rather than counted against the video.
 */
export function pageCanPostToIg(pageSlug) {
  try {
    igCredentialsForPage(pageSlug);
    return { ok: true, reason: null };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * How many times a cross-post may fail before it stops being owed.
 *
 * Mirrors GIVE_UP_AFTER in autopilot.js, and matters for a second reason there:
 * "delete the file after posting" waits for Instagram, so a cross-post that
 * could never succeed would otherwise pin its video on disk forever.
 */
export const IG_GIVE_UP_AFTER = 3;

/**
 * Is a cross-post to Instagram still owed for this video?
 *
 * Three things have to hold: the page is set up for it, the reel is not already
 * there, and it has not already failed its way out of the queue's patience.
 *
 * `igAutoPost` is what makes it automatic. With it off Instagram is still
 * reachable one row at a time from the queue, which is the whole of what you
 * want while trying this out on a laptop.
 */
export function igAutoPostWanted(video, config = loadConfig()) {
  const page = getPage(video?.page_id, config);
  if (!page?.igAutoPost || !page.igUserId) return false;
  if (video.ig_media_id) return false;
  // Published by hand with Instagram left unticked. Nothing is coming for this
  // row — autopilot only reaches videos still in the queue, and this one is
  // out. Without this the file would be held for a cross-post that can never
  // arrive, which is how "delete after upload" ends up deleting nothing.
  if (video.ig_status === 'skipped') return false;
  return (video.ig_attempts || 0) < IG_GIVE_UP_AFTER;
}

/* ------------------------------------------------------------------ *
 * Setup
 * ------------------------------------------------------------------ */

/**
 * Finds the Instagram account attached to a Page, so nobody has to go hunting
 * for a 17-digit id.
 *
 * The id this returns is the **IG User id**, which is not the Instagram
 * username and not the Page id. It only exists once the Instagram account is a
 * Business or Creator account *and* has been connected to this Page in
 * Instagram's own settings — a personal account linked for cross-posting does
 * not produce one, which is the most common reason this comes back empty.
 */
export async function discoverIgAccount(pageSlug) {
  const page = getPage(pageSlug);
  if (!page) throw new Error(`No page "${pageSlug}" in the config.`);
  if (!page.pageId) throw new Error(`"${page.name}" has no Facebook Page ID yet.`);

  const { token } = loadPageToken(page.pageId);
  if (!token) throw new Error(`No access token for "${page.name}" yet.`);

  const res = await fetch(
    `${GRAPH}/${page.pageId}?fields=instagram_business_account{id,username,name}&access_token=${encodeURIComponent(token)}`,
  );
  if (!res.ok) throw await graphError(res);

  const data = await res.json();
  const account = data.instagram_business_account;
  if (!account?.id) {
    throw new Error(
      `No Instagram Business account is connected to "${page.name}". `
      + 'In the Instagram app: Settings → Account type → switch to Business or Creator, '
      + 'then connect it to this Facebook Page.',
    );
  }
  return { id: String(account.id), username: account.username || '', name: account.name || '' };
}

/**
 * What a token must carry to publish.
 *
 * Note the spelling. The app's "API setup with Facebook login" page lists this
 * as `instagram_content_publishing`, which is wrong — the permission in the
 * app's own Permissions and features table, and the string that comes back from
 * debug_token, is `instagram_content_publish`. Checking for Meta's typo would
 * mark every working token as broken.
 */
const IG_SCOPES = ['instagram_basic', 'instagram_content_publish'];

/**
 * Listed by Meta as required for this use case, and reported as a warning
 * rather than a failure.
 *
 * The same judgement `publish_video` got on the Facebook side, for the same
 * reason: a scope that the docs demand and the endpoint does not is one that,
 * treated as required, puts a red cross on a setup that publishes perfectly.
 * If a cross-post fails with a permissions error and this line is the only
 * amber one, this is the scope to go and add.
 */
const IG_SCOPES_ADVISED = ['business_management'];

/**
 * Full setup check for one page's Instagram side.
 *
 * Shaped like checkConnection in fbReels.js — a list of checks rather than a
 * throw — because the same panel draws both and the useful answer is *which*
 * step is wrong, not that something is.
 *
 * This is also the whole of what can be verified without publishing anything,
 * which makes it the one thing worth running on a laptop with AUTOPILOT=off.
 */
export async function checkIgConnection(pageSlug) {
  const checks = [];
  const add = (label, state, detail) => checks.push({ label, state, detail });

  let igUserId;
  let token;
  let page;
  try {
    ({ page, igUserId, token } = igCredentialsForPage(pageSlug));
    add('Instagram account linked', 'pass', `IG user ${igUserId}`);
  } catch (err) {
    add('Instagram account linked', 'fail', err.message);
    return { ok: false, checks, graphVersion: GRAPH_VERSION };
  }

  // 1. Does the token actually reach this account, and is it the right kind?
  //    A personal account cannot be published to by any token, and that failure
  //    otherwise only shows up as a rejected container much later.
  let account = null;
  const accRes = await fetch(
    `${GRAPH}/${igUserId}?fields=id,username,name,followers_count&access_token=${encodeURIComponent(token)}`,
  );
  if (accRes.ok) {
    account = await accRes.json();
    add('Token can read the account', 'pass', `@${account.username || account.id}`);
  } else {
    const err = await graphError(accRes);
    add('Token can read the account', 'fail', err.message);
    return { ok: false, checks, account: null, graphVersion: GRAPH_VERSION };
  }

  // 2. The two scopes publishing needs. The Page token this reuses was very
  //    likely made before Instagram was ever in the picture, so missing scopes
  //    is the expected first answer here, not an exotic failure.
  const debugRes = await fetch(
    `${GRAPH}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(token)}`,
  );
  if (debugRes.ok) {
    const { data } = await debugRes.json();
    const scopes = data?.scopes || [];
    const missing = IG_SCOPES.filter((s) => !scopes.includes(s));
    add('Instagram permissions', missing.length ? 'fail' : 'pass',
      missing.length
        ? `Missing: ${missing.join(', ')} — regenerate the Page token with these ticked`
        : IG_SCOPES.join(', '));

    const advised = IG_SCOPES_ADVISED.filter((s) => !scopes.includes(s));
    if (advised.length) {
      add('Also asked for by Meta', 'warn',
        `${advised.join(', ')} — not needed by any call this app makes, but add it if publishing is refused on permissions.`);
    }
  } else {
    add('Instagram permissions', 'warn', 'Could not introspect the token — permissions unknown.');
  }

  // 3. How much of today's publishing allowance is left. Not a pass/fail on its
  //    own, but the one number that explains a refusal nothing else accounts
  //    for: the limit is per account and it is not generous.
  let limit = null;
  const limRes = await fetch(
    `${GRAPH}/${igUserId}/content_publishing_limit?fields=quota_usage,config&access_token=${encodeURIComponent(token)}`,
  );
  if (limRes.ok) {
    const body = await limRes.json();
    const row = body?.data?.[0];
    const used = Number(row?.quota_usage ?? 0);
    const cap = Number(row?.config?.quota_total ?? 100);
    limit = { used, cap, left: Math.max(0, cap - used) };
    add('Posts left today', limit.left > 0 ? 'pass' : 'warn',
      `${limit.left} of ${cap} (rolling 24 hours)`);
  } else {
    add('Posts left today', 'warn', 'Could not read the publishing limit.');
  }

  return {
    ok: checks.every((c) => c.state !== 'fail'),
    checks,
    account,
    limit,
    graphVersion: GRAPH_VERSION,
  };
}

/* ------------------------------------------------------------------ *
 * The caption
 * ------------------------------------------------------------------ */

/**
 * The Facebook description, brought inside Instagram's rules.
 *
 * Same words on both platforms is the point — a video's caption was written
 * once, for that video, and rewriting it per network is work nobody asked for.
 * Two things do have to change:
 *
 *   - **The link comes out when it does not fit.** Instagram does not make URLs
 *     in a caption clickable anyway, so it is the cheapest thing to drop, and it
 *     goes first rather than letting a 2200-character truncation eat the tags.
 *   - **Tags are capped at 30.** Instagram counts them and refuses the publish
 *     over the limit; the extras are dropped from the end, so the fixed tags a
 *     category leads with survive.
 *
 * Truncation is last and marked with an ellipsis, so a cut caption reads as cut
 * rather than as a sentence that stops.
 */
export function composeIgCaption(video, config = loadConfig()) {
  const tags = (video.hashtags || []).slice(0, IG_CAPTION.maxHashtags);

  const full = composeDescription({ ...video, hashtags: tags }, config);
  if (full.length <= IG_CAPTION.maxChars) return full;

  const noLink = [video.caption?.trim(), tags.join(' ')].filter(Boolean).join('\n\n');
  if (noLink.length <= IG_CAPTION.maxChars) return noLink;

  return `${noLink.slice(0, IG_CAPTION.maxChars - 1).trimEnd()}…`;
}

/**
 * What is wrong with this video for Instagram specifically, as a list.
 *
 * The Reels spec check in validator.js is Facebook's and is stricter on every
 * axis that matters, so a video marked `valid` clears Instagram's video rules
 * already. What it does not check is the caption, because Facebook has no
 * caption rules to check — and that is the one that fails here.
 */
export function igIssues(video, config = loadConfig()) {
  const issues = [];
  if (!video.caption) issues.push('No caption written yet.');
  if ((video.hashtags || []).length > IG_CAPTION.maxHashtags) {
    issues.push(`${video.hashtags.length} hashtags — Instagram allows ${IG_CAPTION.maxHashtags}, the rest will be dropped.`);
  }
  if (video.duration && video.duration > IG_REELS_SPEC.maxDurationSec) {
    issues.push(`${video.duration.toFixed(0)}s long (Instagram allows ${IG_REELS_SPEC.maxDurationSec}s)`);
  }
  if (video.caption && composeDescription(video, config).length > IG_CAPTION.maxChars) {
    issues.push(`Caption is over ${IG_CAPTION.maxChars} characters — the link will be dropped to fit.`);
  }
  return issues;
}

/* ------------------------------------------------------------------ *
 * Publishing
 * ------------------------------------------------------------------ */

/**
 * Step 1 — reserve a container and get somewhere to send the bytes.
 *
 * `upload_type=resumable` is what makes a local file possible at all. Without
 * it Instagram only accepts `video_url`, meaning the file would have to be
 * served from a public HTTPS address first — which this app has no business
 * doing, and which would not work from a laptop regardless.
 */
async function createContainer({ igUserId, token }, caption) {
  const res = await fetch(`${GRAPH}/${igUserId}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      media_type: 'REELS',
      upload_type: 'resumable',
      caption,
      access_token: token,
    }),
  });
  if (!res.ok) throw await graphError(res);

  const data = await res.json();
  if (!data.id) throw new Error(`Unexpected container response: ${JSON.stringify(data)}`);
  // Meta returns the upload target as `uri`, but has not always — fall back to
  // the documented shape so a missing field is not a dead end.
  return { containerId: String(data.id), uploadUri: data.uri || `${RUPLOAD}/${data.id}` };
}

/**
 * Step 2 — send the file to rupload.
 *
 * A Buffer, not a stream, for the reason spelled out in fbReels.js: a stream
 * body makes Node send chunked encoding with no Content-Length, and rupload
 * refuses that.
 *
 * A retry restarts at offset 0 rather than resuming. Instagram's resumable
 * endpoint does not document an offset query the way Facebook's does, and a
 * container is good for 24 hours — so re-sending the file is both simpler and
 * safe, where guessing at a resume protocol would not be.
 */
async function transferFile(uploadUri, token, filePath, sizeBytes, { attempts = 3 } = {}) {
  const bytes = await fs.promises.readFile(filePath);

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(uploadUri, {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${token}`,
          offset: '0',
          file_size: String(sizeBytes),
        },
        body: bytes,
      });
      if (!res.ok) throw await graphError(res);

      const data = await res.json().catch(() => ({}));
      if (data.success === false) {
        throw new Error(`Upload rejected: ${JSON.stringify(data)}`);
      }
      return data;
    } catch (err) {
      if (attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

const POLL_EVERY_MS = 5000;
const POLL_UP_TO_MS = 5 * 60_000;

/**
 * Step 3 — wait for Instagram to finish processing the video.
 *
 * Unavoidable, and the reason a cross-post is not instant: media_publish on a
 * container that is still IN_PROGRESS is simply refused, so there is nothing to
 * do but ask until it says FINISHED. Five minutes is the ceiling; a 90-second
 * reel is normally ready inside thirty.
 *
 * ERROR carries a real explanation in `status` — an unsupported codec, audio
 * Instagram will not clear — and that sentence is worth far more than "the
 * container failed", so it is passed through whole.
 */
async function waitForContainer(containerId, token) {
  const deadline = Date.now() + POLL_UP_TO_MS;

  while (Date.now() < deadline) {
    const res = await fetch(
      `${GRAPH}/${containerId}?fields=status_code,status&access_token=${encodeURIComponent(token)}`,
    );
    if (!res.ok) throw await graphError(res);

    const { status_code: code, status } = await res.json();
    if (code === 'FINISHED') return;
    if (code === 'PUBLISHED') return;          // somebody already published it
    if (code === 'ERROR') throw new Error(status || 'Instagram could not process this video.');
    if (code === 'EXPIRED') throw new Error('The upload container expired before it could be published.');

    await new Promise((r) => setTimeout(r, POLL_EVERY_MS));
  }

  throw new Error(
    `Instagram was still processing this video after ${POLL_UP_TO_MS / 60_000} minutes. `
    + 'It may still publish on its own — check the account before uploading it again.',
  );
}

/** Steps 1 to 3 for one reel: reserve, send, wait. */
async function sendIgReel(creds, video, caption) {
  const { containerId, uploadUri } = await createContainer(creds, caption);
  await transferFile(uploadUri, creds.token, video.path, video.size_bytes);
  await waitForContainer(containerId, creds.token);
  return containerId;
}

/** Step 4 — publish the finished container. */
async function publishContainer({ igUserId, token }, containerId) {
  const res = await fetch(`${GRAPH}/${igUserId}/media_publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ creation_id: containerId, access_token: token }),
  });
  if (!res.ok) throw await graphError(res);

  const data = await res.json();
  if (!data.id) throw new Error(`Unexpected publish response: ${JSON.stringify(data)}`);
  return String(data.id);
}

async function fetchIgPermalink(mediaId, token) {
  try {
    const res = await fetch(
      `${GRAPH}/${mediaId}?fields=permalink&access_token=${encodeURIComponent(token)}`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.permalink || null;
  } catch {
    return null;
  }
}

/**
 * Puts one video on Instagram, now.
 *
 * There is no scheduled variant and there will not be one — see the note at the
 * top of this file. Whatever is holding the clock, by the time this is called
 * the answer is already "post it".
 *
 * The master switches are enforced here for the same reason fbReels.js enforces
 * them in uploadOne: every path to Instagram — autopilot, the queue button, a
 * future bulk action — comes through this function, and a check anywhere else
 * would only be a greyed-out button rather than a guarantee. In particular a
 * standby copy running with AUTOPILOT=off must not reach Instagram either, or
 * the switch that exists to stop two machines posting the same queue would only
 * be covering half of it.
 */
export async function igUploadOne(videoId) {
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

  const creds = igCredentialsForVideo(video);

  if (video.ig_media_id) throw new Error('This video is already on Instagram.');
  if (!video.valid) {
    throw new Error(isPhotoPost(video) ? 'The pictures do not meet the photo rules.' : 'Video does not meet the Reels spec.');
  }
  if (!video.caption) throw new Error('No caption written yet.');
  if (video.file_deleted) {
    throw new Error('The file was freed after it was posted — it cannot be uploaded again.');
  }
  if (!fs.existsSync(video.path)) throw new Error(`File missing: ${video.path}`);

  const caption = composeIgCaption(video);
  updateVideo(videoId, { ig_status: 'uploading', ig_error: null });

  try {
    const containerId = isPhotoPost(video)
      ? await createIgPhotoContainer(creds, { folder: video.path, caption })
      : await sendIgReel(creds, video, caption);
    const mediaId = await publishContainer(creds, containerId);
    const permalink = await fetchIgPermalink(mediaId, creds.token);

    updateVideo(videoId, {
      ig_media_id: mediaId,
      ig_permalink: permalink,
      ig_status: 'published',
      ig_posted_at: Math.floor(Date.now() / 1000),
      ig_attempts: 0,
      ig_error: null,
    });

    return { id: videoId, ig_media_id: mediaId, permalink };
  } catch (err) {
    updateVideo(videoId, {
      ig_status: 'failed',
      ig_error: err.message,
      ig_attempts: (video.ig_attempts || 0) + 1,
    });
    throw err;
  }
}

/**
 * Reads a published reel's state back from Instagram.
 *
 * Note what is missing: there is no delete. The Instagram Graph API has no
 * endpoint for removing media — once media_publish returns, the only way to
 * take that reel down is by hand in the app. Worth knowing before pressing
 * anything, because it is the one asymmetry with Facebook that cannot be
 * papered over here.
 */
export async function refreshIgRemote(videoId) {
  const video = getVideo(videoId);
  if (!video) throw new Error(`Video ${videoId} not found.`);
  if (!video.ig_media_id) throw new Error('This video has not been posted to Instagram yet.');

  const { token } = igCredentialsForVideo(video);
  const res = await fetch(
    `${GRAPH}/${video.ig_media_id}?fields=id,permalink,timestamp,like_count,comments_count&access_token=${encodeURIComponent(token)}`,
  );
  if (!res.ok) throw await graphError(res);

  const remote = await res.json();
  updateVideo(videoId, {
    ig_permalink: remote.permalink || video.ig_permalink,
    ig_posted_at: remote.timestamp
      ? Math.floor(new Date(remote.timestamp).getTime() / 1000)
      : video.ig_posted_at,
  });
  return remote;
}
