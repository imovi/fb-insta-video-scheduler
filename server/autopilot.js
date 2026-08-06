import { DateTime } from 'luxon';
import { listVideos, getVideo } from './db.js';
import {
  loadConfig, saveCategoryIn, defaultCategoryIdIn, defaultPageId, POSTING_DISABLED,
} from './config.js';
import { enabledSlots } from './scheduler.js';
import { uploadOne, pageCanPost, releaseIfSpent } from './fbReels.js';
import { igUploadOne, igAutoPostWanted, pageCanPostToIg } from './igReels.js';
import { alertPosted, alertPostFailed } from './alerts.js';

/**
 * Posts the queue one video at a time, in serial order, at the configured slots.
 *
 * Why a worker instead of handing Facebook 100 scheduled videos at once: the
 * upload itself always happens now, whatever publish time you attach. Pushing
 * the whole queue in one go is what trips Facebook's "we limit how often you
 * can post" block. One upload per slot never does.
 *
 * The queue is a line, not a set of fixed appointments. Each slot takes
 * whichever video is next by serial. So posting something instantly simply
 * consumes it from the front, and the one behind it moves up to the next slot —
 * nothing needs rescheduling.
 */

const TICK_MS = 30_000;

let timer = null;
let running = false;

/** The last thing autopilot did, shown in the dashboard. */
let lastEvent = null;

export function autopilotStatus() {
  const config = loadConfig();
  return {
    enabled: Boolean(config.autoUpload),
    // Paused outranks enabled: autopilot can be switched on and still be held
    // still by the master switch, and the dashboard has to say which it is.
    paused: Boolean(config.systemPaused),
    // And this outranks both. Without it the dashboard of a standby copy read
    // "Autopilot: On" and listed a plan of times, none of which would ever
    // happen — the switch is in the environment, and the panel had no idea.
    postingDisabled: POSTING_DISABLED,
    running,
    lastEvent,
    timezone: config.timezone || 'Asia/Dhaka',
    pinned: upcomingPins().length + duePins().length,
    // Stepped over rather than lost — they need a person to look and press Retry.
    abandoned: abandoned().map((v) => ({
      id: v.id, filename: v.filename, attempts: v.attempts || 0, error: v.error,
    })),
    // The whole plan, in the order it will actually happen — this is what
    // answers "which video, what date, what time".
    upcoming: upcomingPlan(config),
    // One line per page: a page can be switched off on its own, and its
    // categories are only meaningful underneath it.
    pages: config.pages.map((page) => ({
      id: page.id,
      name: page.name,
      enabled: page.enabled,
      // Whether this page could post at all — a page with no token is the one
      // failure that looks exactly like an empty queue from the outside.
      canPost: pageCanPost(page.id),
      // The second destination, reported separately because it fails
      // separately: a page can be posting to Facebook perfectly while every
      // cross-post is being refused for a missing scope.
      instagram: {
        linked: Boolean(page.igUserId),
        username: page.igUsername || '',
        autoPost: Boolean(page.igAutoPost),
        canPost: page.igAutoPost ? pageCanPostToIg(page.id) : { ok: true, reason: null },
      },
      // One line per category: each has its own slots and its own queue, so a
      // single "next post" would hide what the others are doing.
      categories: page.categories.map((category) => {
        const queue = pendingQueue(page.id, category.id);
        const blocked = heldBack(page.id, category.id, config);
        return {
          id: category.id,
          name: category.name,
          enabled: category.enabled,
          waiting: queue.length,
          upNext: queue[0]?.filename ?? null,
          nextSlot: describeNextSlot(category, config),
          // What is sitting here that the queue will never reach, and why —
          // so "waiting 0" cannot pass for "nothing to do".
          blocked,
          blockedWhy: describeHeldBack(blocked),
        };
      }),
    })),
  };
}

const POSTABLE = ['ready', 'scheduled', 'failed'];

/**
 * How many times a video may fail before the queue steps over it.
 *
 * A failed video stays postable so a passing problem — a timeout, a moment of
 * rate limiting — costs one slot rather than the whole video. But something
 * Facebook will never accept has to stop being first in line: the queue takes
 * whoever is at the front, so without this one bad file retries every tick
 * forever and the hundred behind it never go out.
 */
export const GIVE_UP_AFTER = 3;

const givenUp = (v) => v.status === 'failed' && (v.attempts || 0) >= GIVE_UP_AFTER;

/**
 * A video on hold keeps its place in the queue but never takes a slot, so the
 * one behind it moves up. Release it and it simply rejoins the line where its
 * serial puts it — every time is worked out fresh on each read, so nothing
 * needs rescheduling either way.
 */
const isPostable = (v) =>
  v.valid && v.caption && !v.file_deleted && !v.on_hold
  && POSTABLE.includes(v.status) && !givenUp(v);

/** Videos the queue has stepped over, waiting for a look and a Retry. */
export function abandoned() {
  return listVideos().filter(
    (v) => givenUp(v) && !v.file_deleted && !v.fb_video_id,
  );
}

/**
 * Videos in a category that cannot post as things stand, and why.
 *
 * "Waiting: 0" is true of an empty category and equally true of one holding
 * four videos nobody ever pressed Check on — and those two need completely
 * different things done about them. Without this the second reads as the
 * first, and the videos sit there indefinitely with the dashboard saying
 * everything is fine.
 *
 * `onHold` is listed with the rest but is not a fault: somebody asked for it.
 * It is here because "why is this category not posting?" is answered by the
 * whole list, and leaving out the deliberate one makes the number not add up.
 */
export function heldBack(pageId, categoryId, config = loadConfig()) {
  const fallbackPage = defaultPageId(config);
  const rows = listVideos().filter((v) => {
    if (v.fb_video_id) return false;            // already gone to Facebook
    const page = v.page_id || fallbackPage;
    if (page !== pageId) return false;
    return (v.category_id || defaultCategoryIdIn(page, config)) === categoryId;
  });

  const out = { unchecked: 0, invalid: 0, uncaptioned: 0, onHold: 0, abandoned: 0, total: 0 };
  for (const v of rows) {
    if (v.file_deleted) continue;               // the row is history, not a queue item
    let reason = null;
    if (v.status === 'new') reason = 'unchecked';
    else if (v.status === 'invalid' || !v.valid) reason = 'invalid';
    else if (givenUp(v)) reason = 'abandoned';
    else if (!v.caption) reason = 'uncaptioned';
    else if (v.on_hold) reason = 'onHold';
    if (reason) { out[reason] += 1; out.total += 1; }
  }
  return out;
}

/** The same, in words, or null when there is nothing to say. */
export function describeHeldBack(blocked) {
  if (!blocked?.total) return null;
  const parts = [];
  if (blocked.unchecked) parts.push(`${blocked.unchecked} never checked`);
  if (blocked.invalid) parts.push(`${blocked.invalid} fails the Reels spec`);
  if (blocked.uncaptioned) parts.push(`${blocked.uncaptioned} without a caption`);
  if (blocked.abandoned) parts.push(`${blocked.abandoned} given up on`);
  if (blocked.onHold) parts.push(`${blocked.onHold} on hold`);
  return parts.join(', ');
}

/**
 * Videos waiting for a serial slot, in the order they will go.
 *
 * Pinned videos are left out: they have their own time and must not also eat a
 * slot, or pinning one would silently push the whole line back.
 */
export function pendingQueue(pageId = null, categoryId = null) {
  const config = loadConfig();
  return listVideos().filter((v) => {
    if (!isPostable(v) || v.pinned_at) return false;
    const page = v.page_id || defaultPageId(config);
    if (pageId !== null && page !== pageId) return false;
    if (categoryId === null) return true;
    return (v.category_id || defaultCategoryIdIn(page, config)) === categoryId;
  });
}

/**
 * The pages autopilot is allowed to post to right now.
 *
 * A switched-off page has to stop its pinned videos too. A pin bypasses the
 * slots by design, so without this it would sail straight past the one switch
 * that was meant to hold that page still.
 */
function livePageIds(config = loadConfig()) {
  return new Set(config.pages.filter((p) => p.enabled).map((p) => p.id));
}

const onLivePage = (v, live, fallback) => live.has(v.page_id || fallback);

/** Pinned videos whose moment has arrived, earliest first. */
export function duePins(nowSeconds = Math.floor(Date.now() / 1000)) {
  const config = loadConfig();
  const live = livePageIds(config);
  const fallback = defaultPageId(config);
  return listVideos()
    .filter((v) => isPostable(v) && v.pinned_at && v.pinned_at <= nowSeconds && onLivePage(v, live, fallback))
    .sort((a, b) => a.pinned_at - b.pinned_at);
}

/** Pinned videos still waiting for their time. */
export function upcomingPins() {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const config = loadConfig();
  const live = livePageIds(config);
  const fallback = defaultPageId(config);
  return listVideos()
    .filter((v) => isPostable(v) && v.pinned_at && v.pinned_at > nowSeconds && onLivePage(v, live, fallback))
    .sort((a, b) => a.pinned_at - b.pinned_at);
}

/** Every slot time on a given day, as DateTimes in the configured zone. */
function slotsOnDay(day, category) {
  return enabledSlots(category).map((time) => {
    const [h, m] = time.split(':').map(Number);
    return day.set({ hour: h, minute: m, second: 0, millisecond: 0 });
  });
}

/** The first slot strictly after `from`. */
function firstSlotAfter(from, category, config) {
  const zone = config.timezone || 'Asia/Dhaka';
  const skip = new Set(config.skipWeekdays || []);
  let day = from.setZone(zone).startOf('day');

  for (let i = 0; i < 400; i += 1) {
    if (!skip.has(day.weekday)) {
      for (const at of slotsOnDay(day, category)) {
        if (at > from) return at;
      }
    }
    day = day.plus({ days: 1 });
  }
  return null;
}

/**
 * The most recent slot at or before `at`.
 *
 * Looking backwards rather than forwards is what keeps a catch-up sane. If the
 * machine was off for two days, several slots came and went — walking forward
 * would fire one post per tick until it caught up, which is a burst that looks
 * exactly like the spam Facebook blocks. Taking only the latest missed slot
 * means downtime costs those posts instead of replaying them all at once.
 */
function latestSlotAtOrBefore(at, category, config) {
  const zone = config.timezone || 'Asia/Dhaka';
  const skip = new Set(config.skipWeekdays || []);
  let day = at.setZone(zone).startOf('day');

  for (let i = 0; i < 400; i += 1) {
    if (!skip.has(day.weekday)) {
      const passed = slotsOnDay(day, category).filter((s) => s <= at);
      if (passed.length) return passed[passed.length - 1];
    }
    day = day.minus({ days: 1 });
  }
  return null;
}

/** The slot autopilot should act on right now, or null if there is nothing owed. */
function dueSlot(category, config, nowDt) {
  const slot = latestSlotAtOrBefore(nowDt, category, config);
  if (!slot) return null;

  const marker = category.autoLastPostedAt
    ? DateTime.fromSeconds(category.autoLastPostedAt, { zone: config.timezone || 'Asia/Dhaka' })
    : null;

  if (marker && slot <= marker) return null;   // already used this slot
  return slot;
}

function describeNextSlot(category, config) {
  try {
    const zone = config.timezone || 'Asia/Dhaka';
    const nowDt = DateTime.now().setZone(zone);

    const owed = dueSlot(category, config, nowDt);
    if (owed) return { at: owed.toFormat('ccc dd LLL yyyy, HH:mm'), due: true };

    const next = firstSlotAfter(nowDt, category, config);
    return next ? { at: next.toFormat('ccc dd LLL yyyy, HH:mm'), due: false } : null;
  } catch {
    return null;   // every slot switched off, or no valid times
  }
}

/**
 * Works out when each waiting video will actually go out.
 *
 * Autopilot never reads a stored time — it takes whoever is at the front of a
 * category's line when that category's slot arrives. So the only honest answer
 * to "when does this one post?" is to replay that: walk each category's future
 * slots and hand them out in queue order.
 *
 * Recomputed on every read rather than stored, because it moves the moment
 * anything changes — a video posted early, a pin added, a slot switched off.
 *
 * Returns a Map of video id -> unix seconds. Videos with no answer (a paused
 * category, every slot switched off) are simply absent.
 */
export function projectSchedule(config = loadConfig()) {
  const zone = config.timezone || 'Asia/Dhaka';
  const nowDt = DateTime.now().setZone(zone);
  const projection = new Map();

  // A pinned video already has its answer and does not consume a slot.
  for (const video of duePins()) projection.set(video.id, video.pinned_at);
  for (const video of upcomingPins()) projection.set(video.id, video.pinned_at);

  // Pages fill their slots side by side, exactly as categories do inside one:
  // nothing here is shared between them, so a busy page never delays another.
  for (const page of config.pages) {
    if (!page.enabled) continue;

    for (const category of page.categories) {
      if (!category.enabled) continue;

      const queue = pendingQueue(page.id, category.id);
      if (!queue.length) continue;

      try {
        // Start at the slot autopilot would use next: one already owed, else the
        // next one on the clock.
        let at = dueSlot(category, config, nowDt) || firstSlotAfter(nowDt, category, config);

        for (const video of queue) {
          if (!at) break;
          projection.set(video.id, Math.floor(at.toSeconds()));
          at = firstSlotAfter(at, category, config);
        }
      } catch {
        // Every slot switched off for this category — nothing to project.
      }
    }
  }

  return projection;
}

/**
 * The projection as a readable timeline: every waiting video, in the order it
 * will go out, with the date and time it lands on.
 *
 * Pages and categories post side by side, so their lines are interleaved here
 * rather than listed one after the other — the dashboard needs the real order
 * of events, not a per-page or per-category grouping.
 */
export function upcomingPlan(config = loadConfig()) {
  const zone = config.timezone || 'Asia/Dhaka';
  const nowSeconds = Math.floor(Date.now() / 1000);
  const projection = projectSchedule(config);
  const fallbackPageId = defaultPageId(config);
  const pageNames = new Map(config.pages.map((p) => [p.id, p.name]));
  // Keyed by page as well as category, because two pages may both have a
  // category called "light" and only the pair identifies one of them.
  const categoryNames = new Map(
    config.pages.flatMap((p) => p.categories.map((c) => [`${p.id}/${c.id}`, c.name])),
  );

  return listVideos()
    .filter((video) => projection.has(video.id))
    .map((video) => {
      const at = projection.get(video.id);
      const when = DateTime.fromSeconds(at, { zone });
      const pageId = video.page_id || fallbackPageId;
      const categoryId = video.category_id || defaultCategoryIdIn(pageId, config);
      return {
        id: video.id,
        filename: video.filename,
        serial: video.serial,
        pageId,
        page: pageNames.get(pageId) || '—',
        categoryId,
        category: categoryNames.get(`${pageId}/${categoryId}`) || '—',
        at,
        date: when.toFormat('ccc dd LLL yyyy'),
        time: when.toFormat('HH:mm'),
        display: when.toFormat('ccc dd LLL yyyy, HH:mm'),
        pinned: Boolean(video.pinned_at),
        // Its moment has already passed — the next tick posts it.
        due: at <= nowSeconds,
      };
    })
    .sort((a, b) => a.at - b.at);
}

/**
 * Tells the owner what just happened, and never gets in the way.
 *
 * Only autopilot reports to Telegram. A post made by hand already has somebody
 * watching the screen it failed on; this is for the ones that happen while
 * nobody is looking, which is all of them.
 *
 * The `nextUp` line is worked out after the post, so it describes the queue as
 * it now stands rather than as it was a moment ago.
 */
function report(video, err = null, instagram = null) {
  try {
    const config = loadConfig();
    const pageId = video.page_id || defaultPageId(config);
    const page = config.pages.find((p) => p.id === pageId);
    const category = (page?.categories || []).find(
      (c) => c.id === (video.category_id || defaultCategoryIdIn(pageId, config)),
    );

    if (!err) {
      const [next] = upcomingPlan(config);
      alertPosted({
        filename: video.filename,
        page: page?.name,
        category: category?.name,
        permalink: getVideo(video.id)?.fb_permalink,
        instagram,
        nextUp: next
          ? { filename: next.filename, at: next.display, page: next.page }
          : null,
      });
      return;
    }

    const attempts = getVideo(video.id)?.attempts || 0;
    alertPostFailed({
      filename: video.filename,
      page: page?.name,
      category: category?.name,
      message: err.message,
      attempts,
      giveUpAfter: GIVE_UP_AFTER,
      gaveUp: attempts >= GIVE_UP_AFTER,
    });
  } catch {
    // Reporting is the least important thing happening here.
  }
}

/**
 * Hands a reel that has just gone to Facebook on to Instagram.
 *
 * Runs inside the same tick, immediately after the Facebook upload, because
 * that is the only moment Instagram can be posted at — it has no scheduled
 * publish time, so there is no "later" to defer this to. It is slow: Instagram
 * processes the video before it will publish it, and that wait is measured in
 * tens of seconds. Autopilot's own guard against overlapping ticks (`running`)
 * is what makes that safe to sit through.
 *
 * Never throws, and never turns a successful post into a failed one. The
 * Facebook reel is already live and cannot be recalled, so an Instagram
 * failure is news rather than an error: the row carries its own ig_status and
 * ig_error, the queue is untouched, and the slot is not replayed.
 *
 * Returns a phrase for the event line, and what the alert should say.
 */
async function crossPost(video) {
  const fresh = getVideo(video.id);
  if (!fresh || !igAutoPostWanted(fresh)) return { suffix: '', instagram: null };

  try {
    const { permalink } = await igUploadOne(fresh.id);
    return { suffix: ' + Instagram', instagram: { ok: true, permalink } };
  } catch (err) {
    return { suffix: ` (Instagram failed: ${err.message})`, instagram: { ok: false, message: err.message } };
  } finally {
    // Whichever way it went, Instagram was the last thing waiting on the file —
    // either it has it now, or it has run out of attempts. See releaseIfSpent,
    // which decides which of those is true rather than being told.
    releaseIfSpent(fresh.id);
  }
}

/**
 * One pass: post a single video if a slot has come due.
 *
 * Deliberately at most one per tick — if the machine was off for two days we
 * catch up one slot at a time rather than firing a burst that looks like spam.
 */
async function tick() {
  if (running) return;
  const config = loadConfig();
  if (config.systemPaused || !config.autoUpload) return;

  const zone = config.timezone || 'Asia/Dhaka';
  const nowDt = DateTime.now().setZone(zone);

  // Pinned videos come first and are independent of the slots: you asked for
  // that exact time, so it goes then, and the serial line is untouched.
  const pin = duePins()[0];
  if (pin) {
    const ready = pageCanPost(pin.page_id || defaultPageId(config));
    if (!ready.ok) {
      // Stopped before uploadOne, which would mark the row failed and spend one
      // of its three attempts on a setup problem that is not the video's fault.
      lastEvent = { at: nowDt.toISO(), state: 'error', message: `${pin.filename}: ${ready.reason}` };
      return;
    }

    running = true;
    try {
      await uploadOne(pin.id, { mode: 'now' });
      const { suffix, instagram } = await crossPost(pin);
      lastEvent = { at: nowDt.toISO(), state: 'posted', message: `Posted ${pin.filename} (pinned time)${suffix}` };
      report(pin, null, instagram);
    } catch (err) {
      lastEvent = { at: nowDt.toISO(), state: 'error', message: `${pin.filename}: ${err.message}` };
      report(pin, err);
    } finally {
      running = false;
    }
    return;   // one post per tick, whatever kind
  }

  // Every page's every category owns its own slots, so they are all checked
  // independently. When several fall due in the same tick the oldest goes first
  // and the rest wait for the next one — still one post at a time, which is the
  // whole point. Nothing starves waiting its turn: a tick is 30 seconds, and a
  // slot stays owed until the category that owns it actually posts.
  const owed = [];
  for (const page of config.pages) {
    if (!page.enabled) continue;
    for (const category of page.categories) {
      if (!category.enabled) continue;
      try {
        const due = dueSlot(category, config, nowDt);
        if (due) owed.push({ page, category, due });
      } catch (err) {
        lastEvent = {
          at: nowDt.toISO(),
          state: 'error',
          message: `${page.name} / ${category.name}: ${err.message}`,
        };
      }
    }
  }
  if (!owed.length) return;

  // Oldest slot first; ties broken by the order the pages are configured in, so
  // the same clash always resolves the same way rather than by array luck.
  owed.sort((a, b) => a.due - b.due);
  const { page, category, due } = owed[0];
  const where = `${page.name} / ${category.name}`;

  const advance = () => saveCategoryIn(page.id, category.id, { autoLastPostedAt: Math.floor(due.toSeconds()) });

  const ready = pageCanPost(page.id);
  if (!ready.ok) {
    // The marker deliberately stays put: this slot is owed until the page can
    // actually take it, so fixing the token posts it rather than skipping it.
    lastEvent = { at: nowDt.toISO(), state: 'error', message: `${where}: ${ready.reason}` };
    return;
  }

  const queue = pendingQueue(page.id, category.id);
  if (!queue.length) {
    lastEvent = { at: nowDt.toISO(), state: 'idle', message: `${where}: slot came up but nothing is waiting.` };
    // Move the marker on anyway, or every later tick re-checks this same slot.
    advance();
    return;
  }

  const video = queue[0];
  running = true;
  try {
    // 'now' because the slot has arrived: publish it rather than handing
    // Facebook a scheduled time it would only reject as too close.
    await uploadOne(video.id, { mode: 'now' });
    // The slot is spent the moment Facebook accepts it. Advancing before the
    // cross-post matters: Instagram can take a minute, and a crash in the
    // middle of that must not leave this slot owed and re-post the reel.
    advance();
    const { suffix, instagram } = await crossPost(video);
    lastEvent = { at: nowDt.toISO(), state: 'posted', message: `Posted ${video.filename} (${where})${suffix}` };
    report(video, null, instagram);
  } catch (err) {
    // uploadOne has marked the row failed and counted the attempt. The marker
    // deliberately does not move, so this slot comes round again on the next
    // tick — and by then either this video retries, or it has used up its
    // attempts and the queue hands the slot to the one behind it.
    const tries = (getVideo(video.id)?.attempts) || 0;
    const done = tries >= GIVE_UP_AFTER;
    lastEvent = {
      at: nowDt.toISO(),
      state: 'error',
      message: done
        ? `${video.filename}: failed ${tries} times — skipped, the queue moves on. ${err.message}`
        : `${video.filename}: ${err.message} (try ${tries} of ${GIVE_UP_AFTER})`,
    };
    report(video, err);
  } finally {
    running = false;
  }
}

export function startAutopilot() {
  if (timer) return;
  timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  timer.unref?.();
  tick().catch(() => {});
}

export function stopAutopilot() {
  if (timer) clearInterval(timer);
  timer = null;
}
