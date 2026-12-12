import { DateTime } from 'luxon';
import { listVideos, updateVideo, now } from './db.js';
import {
  loadConfig, defaultCategoryIdIn, defaultPageId, getPage, getCategoryIn,
} from './config.js';
import { credentialsForPage } from './fbReels.js';

/**
 * Reads back how each reel actually did, and turns that into an answer to the
 * only question the numbers are for: when should the next one go out.
 *
 * Everything here is read-only against Facebook. It is safe to run from a
 * second copy of the app, and safe to run on a schedule — nothing it does can
 * publish, edit or delete a reel.
 */

const GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v23.0';

// Same stub seam as fbReels.js, and unset everywhere except in a test. Without
// it a throwaway copy cannot exercise this file at all without a live Page.
const GRAPH = `${process.env.FB_GRAPH_BASE || 'https://graph.facebook.com'}/${GRAPH_VERSION}`;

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

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/**
 * Every reel Facebook has, so there is something to ask about.
 *
 * `pageId` and `categoryId` both default to null, meaning "every one" — the
 * dashboard's overview mode. Reading across pages is safe in a way that writing
 * across them is not: nothing here can publish anything.
 */
export function liveVideos({ pageId = null, categoryId = null, config = loadConfig() } = {}) {
  const fallbackPage = defaultPageId(config);
  return listVideos().filter((v) => {
    if (!v.fb_video_id) return false;
    // The numbers read here are video ones; asking them of a photo post fails.
    if (v.media_type === 'photo') return false;
    const page = v.page_id || fallbackPage;
    if (pageId !== null && page !== pageId) return false;
    if (categoryId === null) return true;
    return (v.category_id || defaultCategoryIdIn(page, config)) === categoryId;
  });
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
 * Asks once per page whether its token may read insights.
 *
 * Per page rather than once overall, because the answer belongs to a token and
 * each page has its own: one Page's token can carry `read_insights` while the
 * next one does not, and a single cached "no" would hide watch time on the page
 * that could actually report it.
 *
 * Cached for the life of the process: the answer only changes when somebody
 * issues a new token, and that path already restarts nothing — so a failed
 * probe is retried on the next deploy rather than on every refresh.
 */
const watchPermission = new Map();   // page slug -> boolean

async function canReadWatchTime(pageId, token, sampleId) {
  if (watchPermission.has(pageId)) return watchPermission.get(pageId);
  try {
    const res = await fetch(
      `${GRAPH}/${sampleId}/video_insights?metric=${WATCH_METRIC}&access_token=${encodeURIComponent(token)}`,
    );
    watchPermission.set(pageId, res.ok);
  } catch {
    watchPermission.set(pageId, false);
  }
  return watchPermission.get(pageId);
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

/**
 * Reads every page's reels, one page at a time with that page's own token.
 *
 * A batch carries a single access token, so the pages cannot be mixed into one
 * — and should not be: a page whose token has died costs its own reels their
 * refresh and leaves every other page's numbers fresh.
 */
export async function refreshInsights({ pageId = null, ids = null, onProgress } = {}) {
  const config = loadConfig();

  let targets = liveVideos({ pageId, config });
  if (ids) targets = targets.filter((v) => ids.includes(v.id));

  const result = {
    total: targets.length,
    updated: 0,
    partial: 0,           // read, but without likes and comments
    failed: 0,
    errors: [],
    watchTime: false,     // whether average watch time came back on any page
    pages: [],            // one line per page, so a single dead token is visible
    at: now(),
  };
  if (!targets.length) return result;

  const fallbackPage = defaultPageId(config);
  const groups = new Map();
  for (const video of targets) {
    const slug = video.page_id || fallbackPage;
    if (!groups.has(slug)) groups.set(slug, []);
    groups.get(slug).push(video);
  }

  let seen = 0;
  for (const [slug, videos] of groups) {
    const name = getPage(slug, config)?.name || slug;

    let token;
    try {
      ({ token } = credentialsForPage(slug));
    } catch (err) {
      // No usable token for this page. Its reels are reported as failed and the
      // remaining pages carry on — one broken setup must not cost the rest.
      result.failed += videos.length;
      for (const video of videos) {
        result.errors.push({ id: video.id, filename: video.filename, page: name, message: err.message });
      }
      result.pages.push({ pageId: slug, name, read: 0, failed: videos.length, error: err.message });
      seen += videos.length;
      onProgress?.({ done: seen, total: result.total });
      continue;
    }

    const wantsWatch = await canReadWatchTime(slug, token, videos[0].fb_video_id);
    if (wantsWatch) result.watchTime = true;

    const first = await readPass(token, videos, {
      fields: FIELDS, wantsWatch, at: result.at, partial: false,
    });
    let read = first.done.length;
    let failed = 0;

    // Anything refused is asked again for the fields Facebook never restricts,
    // so a reel with comments turned off still reports its views.
    if (first.bad.length) {
      const second = await readPass(token, first.bad.map((b) => b.video), {
        fields: CORE_FIELDS, wantsWatch: false, at: result.at, partial: true,
      });

      read += second.done.length;
      result.partial += second.done.length;
      failed = second.bad.length;

      // The first refusal is the informative one — the retry only ever says the
      // same thing about a shorter list of fields.
      const firstMessage = new Map(first.bad.map((b) => [b.video.id, b.message]));
      for (const { video } of second.bad) {
        result.errors.push({
          id: video.id,
          filename: video.filename,
          page: name,
          message: firstMessage.get(video.id) || 'Facebook refused this one.',
        });
      }
    }

    result.updated += read;
    result.failed += failed;
    result.pages.push({ pageId: slug, name, read, failed });

    seen += videos.length;
    onProgress?.({ done: seen, total: result.total });
  }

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
 *
 * Ask this per page. Two Pages have different audiences in different habits,
 * and one ranking built from both is an average of two answers that describes
 * neither — the "best hour" it names may be nobody's best hour.
 */
export function bestTimes({ pageId = null, categoryId = null, config = loadConfig() } = {}) {
  const zone = config.timezone || 'Asia/Dhaka';
  const rows = liveVideos({ pageId, categoryId, config }).filter(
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
  // winner. Under "all pages" or "all categories" there is no single set of
  // slots to compare, and a category id alone no longer identifies one.
  const category = pageId && categoryId
    ? getCategoryIn(pageId, categoryId, config)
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
export function insightsSummary({ pageId = null, categoryId = null } = {}) {
  const config = loadConfig();
  const rows = liveVideos({ pageId, categoryId, config });
  const measured = rows.filter((v) => Number.isFinite(v.fb_views));

  // Watch time is a property of one page's token. Scoped to a page that is the
  // straight answer; across all of them the honest answer is "some can", so
  // "blocked" is only claimed when every page that has been asked said no.
  const asked = pageId !== null
    ? (watchPermission.has(pageId) ? [watchPermission.get(pageId)] : [])
    : [...watchPermission.values()];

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
    watchTime: asked.some(Boolean),
    // Only meaningful once we have actually asked and been told no.
    watchTimeBlocked: asked.length > 0 && !asked.some(Boolean),
    best: bestTimes({ pageId, categoryId, config }),
  };
}
