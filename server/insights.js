import { DateTime } from 'luxon';
import { listVideos, updateVideo, now } from './db.js';
import { loadConfig, defaultCategoryId } from './config.js';
import { loadCredentials } from './credentials.js';

/**
 * Reads back how each reel actually did, and turns that into an answer to the
 * only question the numbers are for: when should the next one go out.
 *
 * Everything here is read-only against Facebook. It is safe to run from a
 * second copy of the app, and safe to run on a schedule — nothing it does can
 * publish, edit or delete a reel.
 */

const GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v23.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

/**
 * Facebook takes up to 50 sub-requests per batch. Asking for the videos one at
 * a time works and costs one round trip each; at a hundred published reels
 * that is a hundred requests against a rate limit for data that changes by the
 * hour.
 *
 * The `?ids=` shortcut would have been simpler still and is gone: Graph answers
 * it with "The ids query parameter is deprecated in v26.0+" even on v23.
 */
const BATCH_SIZE = 50;

const FIELDS = [
  'id',
  'created_time',
  'permalink_url',
  'length',
  'views',
  'likes.summary(true)',
  'comments.summary(true)',
].join(',');

/**
 * What to ask for when the full set is refused.
 *
 * Graph fails the whole request when it dislikes one field, so a single reel
 * with comments turned off answered "(#200) Missing Permissions" and cost us
 * its view count as well — the number that actually matters. Seen on a real
 * Page: five reels read fine, the sixth refused `comments.summary(true)` and
 * came back with nothing at all.
 *
 * So anything that fails is asked again for the numbers that are never
 * restricted. Better a reel with views and no comment count than a blank row.
 */
const CORE_FIELDS = ['id', 'created_time', 'permalink_url', 'length', 'views'].join(',');

/**
 * Average watch time lives behind `read_insights`, which a "manage your Page"
 * token does not carry. Without it Facebook answers the whole insights edge
 * with a 403, so it is asked for separately and its absence is reported rather
 * than allowed to fail the views and likes that do work.
 */
const WATCH_METRIC = 'post_video_avg_time_watched';

function credentials() {
  const { pageId, token } = loadCredentials();
  if (!pageId || !token) {
    throw new Error('No Page ID / access token yet — add them in the Facebook setup panel.');
  }
  return { pageId, token };
}

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/** Every reel Facebook has, so there is something to ask about. */
export function liveVideos({ categoryId = null, config = loadConfig() } = {}) {
  const fallback = defaultCategoryId(config);
  return listVideos().filter(
    (v) => v.fb_video_id
      && (categoryId === null || (v.category_id || fallback) === categoryId),
  );
}

/** One POST carrying up to 50 GETs. Returns the parsed bodies, in order. */
async function graphBatch(token, requests) {
  const res = await fetch(`${GRAPH}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ access_token: token, batch: JSON.stringify(requests) }),
  });

  const payload = await res.json().catch(() => null);

  // A batch that fails as a whole answers with an error object rather than an
  // array — a dead token, a malformed batch. That is worth stopping for.
  if (!Array.isArray(payload)) {
    throw new Error(payload?.error?.message || `Facebook answered HTTP ${res.status}.`);
  }

  return payload.map((part) => {
    let body = null;
    try {
      body = JSON.parse(part.body);
    } catch { /* Facebook sent something that is not JSON */ }
    return { code: part.code, body };
  });
}

/**
 * Asks once whether this token may read insights.
 *
 * Cached for the life of the process: the answer only changes when somebody
 * issues a new token, and that path already restarts nothing — so a failed
 * probe is retried on the next deploy rather than on every refresh.
 */
let watchPermission = null;

async function canReadWatchTime(token, sampleId) {
  if (watchPermission !== null) return watchPermission;
  try {
    const res = await fetch(
      `${GRAPH}/${sampleId}/video_insights?metric=${WATCH_METRIC}&access_token=${encodeURIComponent(token)}`,
    );
    watchPermission = res.ok;
  } catch {
    watchPermission = false;
  }
  return watchPermission;
}

/** Pulls the one number out of an insights answer, whatever shape it arrived in. */
function readWatchSeconds(body) {
  const value = body?.data?.[0]?.values?.[0]?.value;
  if (!Number.isFinite(Number(value))) return null;
  // Facebook reports this edge in milliseconds.
  return Number(value) / 1000;
}

/**
 * Reads the live numbers for every reel and writes them onto its queue row.
 *
 * Rows are updated as each batch lands rather than all at once at the end: a
 * refresh over a hundred reels takes a few seconds, and a failure halfway
 * through should leave the reels it did reach with fresh numbers.
 */
/**
 * Writes one video node onto its queue row.
 *
 * `partial` marks a row read with the reduced field set, so likes and comments
 * are left exactly as they were rather than being blanked — the request that
 * would have carried them was refused, which is not the same as them being
 * zero.
 */
function applyNode(video, body, watchBody, at, { partial = false } = {}) {
  const patch = {
    fb_views: Number.isFinite(Number(body.views)) ? Number(body.views) : null,
    insights_at: at,
  };

  if (!partial) {
    patch.fb_likes = body.likes?.summary?.total_count ?? null;
    patch.fb_comments = body.comments?.summary?.total_count ?? null;
  }

  // Facebook knows when it really went out; our own posted_at is when the
  // upload finished, which for a scheduled reel is hours earlier. Every
  // hour-of-day answer below depends on getting this right.
  if (body.created_time) {
    patch.posted_at = Math.floor(new Date(body.created_time).getTime() / 1000);
  }
  if (body.permalink_url && !video.fb_permalink) {
    patch.fb_permalink = `https://www.facebook.com${body.permalink_url}`;
  }
  if (watchBody) {
    const seconds = readWatchSeconds(watchBody);
    if (seconds !== null) patch.fb_avg_watch = seconds;
  }

  updateVideo(video.id, patch);
}

/**
 * One batched read over a list of videos. Returns what failed rather than
 * throwing, so the caller can decide whether a smaller ask would do better.
 */
async function readPass(token, videos, { fields, wantsWatch, at, partial }) {
  const perVideo = wantsWatch ? 2 : 1;
  const done = [];
  const bad = [];

  for (const group of chunk(videos, Math.floor(BATCH_SIZE / perVideo))) {
    const requests = [];
    for (const video of group) {
      requests.push({
        method: 'GET',
        relative_url: `${video.fb_video_id}?fields=${encodeURIComponent(fields)}`,
      });
      if (wantsWatch) {
        requests.push({
          method: 'GET',
          relative_url: `${video.fb_video_id}/video_insights?metric=${WATCH_METRIC}`,
        });
      }
    }

    let parts;
    try {
      parts = await graphBatch(token, requests);
    } catch (err) {
      // The whole batch died — a dead token, a network drop. Hand every video
      // in it back so one bad group does not cost the rest of the queue.
      for (const video of group) bad.push({ video, message: err.message });
      continue;
    }

    group.forEach((video, i) => {
      const node = parts[i * perVideo];
      const watch = wantsWatch ? parts[i * perVideo + 1] : null;

      if (!node || node.code !== 200 || !node.body) {
        bad.push({
          video,
          message: node?.body?.error?.message || `Facebook answered ${node?.code ?? 'nothing'}.`,
        });
        return;
      }

      applyNode(video, node.body, watch?.code === 200 ? watch.body : null, at, { partial });
      done.push(video);
    });
  }

  return { done, bad };
}

export async function refreshInsights({ ids = null, onProgress } = {}) {
  const { token } = credentials();

  let targets = liveVideos();
  if (ids) targets = targets.filter((v) => ids.includes(v.id));

  const result = {
    total: targets.length,
    updated: 0,
    partial: 0,           // read, but without likes and comments
    failed: 0,
    errors: [],
    watchTime: false,     // whether average watch time came back at all
    at: now(),
  };
  if (!targets.length) return result;

  const wantsWatch = await canReadWatchTime(token, targets[0].fb_video_id);
  result.watchTime = wantsWatch;

  const first = await readPass(token, targets, {
    fields: FIELDS, wantsWatch, at: result.at, partial: false,
  });
  result.updated = first.done.length;
  onProgress?.({ done: result.updated, total: result.total });

  // Anything refused is asked again for the fields Facebook never restricts,
  // so a reel with comments turned off still reports its views.
  if (first.bad.length) {
    const second = await readPass(token, first.bad.map((b) => b.video), {
      fields: CORE_FIELDS, wantsWatch: false, at: result.at, partial: true,
    });

    result.updated += second.done.length;
    result.partial = second.done.length;
    result.failed = second.bad.length;

    // The first refusal is the informative one — the retry only ever says the
    // same thing about a shorter list of fields.
    const firstMessage = new Map(first.bad.map((b) => [b.video.id, b.message]));
    for (const { video } of second.bad) {
      result.errors.push({
        id: video.id,
        filename: video.filename,
        message: firstMessage.get(video.id) || 'Facebook refused this one.',
      });
    }
  }

  onProgress?.({ done: result.updated + result.failed, total: result.total });
  return result;
}

/* ------------------------------------------------------------------ *
 * Best time to post
 * ------------------------------------------------------------------ */

/**
 * How much evidence before a suggestion is worth acting on.
 *
 * These are deliberately low enough to be reachable and high enough that one
 * lucky reel cannot move a whole hour to the top. Below them the panel says how
 * far off it is rather than showing a ranking nobody should trust — a "best
 * time" drawn from three posts is a coin toss with a chart around it.
 */
export const MIN_POSTS_TOTAL = 8;
export const MIN_POSTS_PER_HOUR = 2;

function median(numbers) {
  if (!numbers.length) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Groups everything that has gone out by the hour of day it went out at, and
 * ranks those hours by how they did.
 *
 * The median rather than the average: view counts are wildly skewed — one reel
 * catching the algorithm can be twenty times the others — and an average lets
 * that single reel crown whatever hour it happened to land in.
 *
 * Only reels with a real view count are counted. A reel Facebook has but has
 * not published yet has no numbers, and treating its zero as a bad result would
 * punish whichever hour it is scheduled for.
 */
export function bestTimes({ categoryId = null, config = loadConfig() } = {}) {
  const zone = config.timezone || 'Asia/Dhaka';
  const rows = liveVideos({ categoryId, config }).filter(
    (v) => v.posted_at && Number.isFinite(v.fb_views),
  );

  const buckets = new Map();   // hour -> view counts
  for (const video of rows) {
    const hour = DateTime.fromSeconds(video.posted_at, { zone }).hour;
    if (!buckets.has(hour)) buckets.set(hour, []);
    buckets.get(hour).push(video.fb_views);
  }

  const hours = [...buckets.entries()]
    .map(([hour, views]) => ({
      hour,
      time: `${String(hour).padStart(2, '0')}:00`,
      posts: views.length,
      median: Math.round(median(views)),
      best: Math.max(...views),
    }))
    .sort((a, b) => a.hour - b.hour);

  const overall = Math.round(median(rows.map((v) => v.fb_views)));

  // Ranked, but only hours that have been tried more than once — a single post
  // says nothing about an hour, however well it did.
  const ranked = hours
    .filter((h) => h.posts >= MIN_POSTS_PER_HOUR)
    .sort((a, b) => b.median - a.median);

  const enough = rows.length >= MIN_POSTS_TOTAL && ranked.length > 0;

  // Which of the category's own slots these hours correspond to, so the panel
  // can say "this slot of yours is the weak one" rather than only naming a
  // winner. Under "all categories" there is no single set of slots to compare.
  const category = categoryId
    ? config.categories.find((c) => c.id === categoryId)
    : null;
  const currentSlots = (category?.timeSlots || [])
    .filter((s) => s.enabled)
    .map((s) => {
      const hour = Number(s.time.split(':')[0]);
      const seen = hours.find((h) => h.hour === hour);
      return { time: s.time, hour, posts: seen?.posts ?? 0, median: seen?.median ?? null };
    });

  return {
    timezone: zone,
    posts: rows.length,
    enough,
    minPosts: MIN_POSTS_TOTAL,
    minPerHour: MIN_POSTS_PER_HOUR,
    overallMedian: overall,
    hours,
    // The suggestion itself: as many hours as the category posts per day, so it
    // can be dropped straight into the slot list.
    suggested: ranked.slice(0, Math.max(1, currentSlots.length || 3)).map((h) => h.time).sort(),
    ranked,
    currentSlots,
  };
}

/** Everything the Insights tab draws, in one read. */
export function insightsSummary({ categoryId = null } = {}) {
  const config = loadConfig();
  const rows = liveVideos({ categoryId, config });
  const measured = rows.filter((v) => Number.isFinite(v.fb_views));

  const totals = measured.reduce((acc, v) => ({
    views: acc.views + (v.fb_views || 0),
    likes: acc.likes + (v.fb_likes || 0),
    comments: acc.comments + (v.fb_comments || 0),
  }), { views: 0, likes: 0, comments: 0 });

  return {
    live: rows.length,
    measured: measured.length,
    totals,
    medianViews: Math.round(median(measured.map((v) => v.fb_views))),
    // Null until a refresh has run; the panel says "never" rather than lying
    // with a zero timestamp.
    lastRefresh: measured.reduce((latest, v) => Math.max(latest, v.insights_at || 0), 0) || null,
    watchTime: watchPermission === true,
    // Only meaningful once we have actually asked and been told no.
    watchTimeBlocked: watchPermission === false,
    best: bestTimes({ categoryId, config }),
  };
}
