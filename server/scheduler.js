import { DateTime } from 'luxon';
import { listVideos, updateVideo } from './db.js';
import { loadConfig, defaultCategoryIdIn, defaultPageId } from './config.js';

// Facebook rejects a scheduled publish time that is too close or too far away.
// We keep a safety margin on the near side so the upload itself has time to finish.
export const MIN_LEAD_MINUTES = 20;
export const MAX_LEAD_DAYS = 180;

/**
 * The times to post at each day — only the slots left switched on. How many
 * posts a day go out is exactly how many of these there are.
 */
export function enabledSlots(category) {
  const times = (category?.timeSlots || []).filter((s) => s.enabled).map((s) => s.time);
  if (!times.length) {
    throw new Error(
      `Every time slot is switched off for ${category?.name || 'this category'} — switch at least one on.`,
    );
  }
  return times;
}

/**
 * Builds the list of publish timestamps, in order, starting from the configured
 * start date. Returns luxon DateTimes in the configured timezone.
 */
export function buildSlots(count, category, config = loadConfig()) {
  const zone = config.timezone || 'Asia/Dhaka';
  const slots = enabledSlots(category);
  const skip = new Set(config.skipWeekdays || []);

  const earliest = DateTime.now().setZone(zone).plus({ minutes: MIN_LEAD_MINUTES });
  let day = config.startDate
    ? DateTime.fromISO(config.startDate, { zone }).startOf('day')
    : earliest.startOf('day');

  if (!day.isValid) throw new Error(`Invalid start date: ${config.startDate}`);

  const out = [];
  let guard = 0;

  while (out.length < count) {
    if (guard++ > 2000) throw new Error('Could not build enough slots — check your settings.');

    if (!skip.has(day.weekday)) {
      for (const slot of slots) {
        const [h, m] = slot.split(':').map(Number);
        if (Number.isNaN(h) || Number.isNaN(m)) throw new Error(`Invalid time slot: ${slot}`);
        const at = day.set({ hour: h, minute: m, second: 0, millisecond: 0 });
        if (at > earliest) out.push(at);
        if (out.length >= count) break;
      }
    }
    day = day.plus({ days: 1 });
  }

  return out;
}

/**
 * Projects when each waiting video would go out, in serial order.
 *
 * Pages and their categories are laid out independently — each fills its own
 * slots — because that is exactly how autopilot posts them. Videos already
 * `posted` keep their existing time and are not touched.
 *
 * A switched-off page is skipped: handing its videos times autopilot will never
 * act on would put a date on the dashboard that is simply not going to happen.
 */
export function assignSchedule({ dryRun = false } = {}) {
  const config = loadConfig();
  const zone = config.timezone || 'Asia/Dhaka';
  const cutoff = DateTime.now().setZone(zone).plus({ days: MAX_LEAD_DAYS });
  const fallbackPageId = defaultPageId(config);

  const plan = [];
  const perCategory = [];

  for (const page of config.pages) {
    if (!page.enabled) continue;

    for (const category of page.categories) {
      const queue = listVideos().filter((v) => {
        if (!v.valid || !['ready', 'scheduled', 'failed'].includes(v.status)) return false;
        const videoPage = v.page_id || fallbackPageId;
        if (videoPage !== page.id) return false;
        return (v.category_id || defaultCategoryIdIn(videoPage, config)) === category.id;
      });
      if (!queue.length) continue;

      const slots = buildSlots(queue.length, category, config);
      perCategory.push({
        page: page.name,
        name: category.name,
        count: queue.length,
        perDay: slots.length && enabledSlots(category).length,
      });

      queue.forEach((video, i) => {
        const at = slots[i];
        plan.push({
          id: video.id,
          filename: video.filename,
          page: page.name,
          pageId: page.id,
          category: category.name,
          caption: video.caption,
          hashtags: video.hashtags,
          scheduled_at: Math.floor(at.toSeconds()),
          display: at.toFormat('ccc dd LLL yyyy, HH:mm'),
          beyondWindow: at > cutoff,
        });
      });
    }
  }

  plan.sort((a, b) => a.scheduled_at - b.scheduled_at);

  if (!dryRun) {
    for (const item of plan) {
      updateVideo(item.id, { scheduled_at: item.scheduled_at, status: 'scheduled' });
    }
  }

  return {
    total: plan.length,
    timezone: zone,
    categories: perCategory,
    beyondWindow: plan.filter((p) => p.beyondWindow).length,
    plan,
  };
}

export function formatSlot(unixSeconds, zone) {
  if (!unixSeconds) return null;
  return DateTime.fromSeconds(unixSeconds, { zone: zone || 'Asia/Dhaka' })
    .toFormat('ccc dd LLL yyyy, HH:mm');
}
