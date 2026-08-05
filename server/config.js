import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(__dirname, '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

/**
 * Whether this copy is allowed to put anything on Facebook.
 *
 * `AUTOPILOT=off` marks a standby: a copy that shows the queue but must never
 * publish, because another copy is the one really posting and two of them
 * taking the same video out of the same queue is how two reels once went out
 * one second apart.
 *
 * It lives here rather than beside the code that reads it because three
 * different modules need the same answer and importing it from any of them
 * would close a cycle. Read once, at load: an environment variable does not
 * change under a running process, and re-reading it per call would only invite
 * someone to think it can be flipped without a restart.
 */
export const POSTING_DISABLED = process.env.AUTOPILOT === 'off';

/**
 * Ready-made caption + hashtag sets. Preset 1 is the one the account owner
 * wrote; the rest are variations on it, each leading with a different angle so
 * the same product doesn't post the same words ten times in a row.
 *
 * These are only defaults — presets can be edited, deleted, and added from the
 * dashboard, and the list is stored in data/config.json after the first save.
 */
export const DEFAULT_PRESETS = [
  {
    id: 'p1',
    name: 'Original',
    caption: 'LED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#unboxing', '#denled', '#LED', '#decor', '#review', '#fypシ'],
  },
  {
    id: 'p2',
    name: 'Unboxing hook',
    caption: 'Opened the box and it was worth it.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#unboxing', '#denled', '#LED', '#gadget', '#review', '#fypシ'],
  },
  {
    id: 'p3',
    name: 'Magnet feature',
    caption: 'Sticks anywhere the magnet holds.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#magnetic', '#denled', '#LED', '#gadget', '#decor', '#fypシ'],
  },
  {
    id: 'p4',
    name: 'Rechargeable',
    caption: 'One charge, hours of light. No cable in the way.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#rechargeable', '#denled', '#LED', '#portable', '#review', '#fypシ'],
  },
  {
    id: 'p5',
    name: 'Desk setup',
    caption: 'One light changed the whole desk.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#desklamp', '#denled', '#LED', '#studydesk', '#decor', '#fypシ'],
  },
  {
    id: 'p6',
    name: 'Bedroom mood',
    caption: 'The room hits different at night now.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#nightlight', '#denled', '#LED', '#roomdecor', '#moodlight', '#fypシ'],
  },
  {
    id: 'p7',
    name: 'Gift idea',
    caption: 'Gift this and they will actually remember it.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#giftideas', '#denled', '#LED', '#decor', '#unboxing', '#fypシ'],
  },
  {
    id: 'p8',
    name: 'Portable / travel',
    caption: 'Fits in the bag, goes wherever you go.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#portable', '#denled', '#LED', '#travel', '#gadget', '#fypシ'],
  },
  {
    id: 'p9',
    name: 'Light modes',
    caption: 'Three light modes on one button.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#ledlight', '#denled', '#LED', '#gadget', '#review', '#fypシ'],
  },
  {
    id: 'p10',
    name: 'Value for money',
    caption: 'Did not expect this build quality at this price.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#review', '#denled', '#LED', '#onlineshopping', '#bangladesh', '#fypシ'],
  },
  {
    id: 'p11',
    name: 'Reading light',
    caption: 'Easy on the eyes — perfect for reading at night.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#reading', '#denled', '#LED', '#nightlight', '#studydesk', '#fypシ'],
  },
  {
    id: 'p12',
    name: 'No tools needed',
    caption: 'No drill, no screws, no wires. It just sticks.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#magnetic', '#denled', '#LED', '#homedecor', '#gadget', '#fypシ'],
  },
  {
    id: 'p13',
    name: 'Power cut',
    caption: 'Load shedding hits and the room stays bright.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#rechargeable', '#denled', '#LED', '#bangladesh', '#nightlight', '#fypシ'],
  },
  {
    id: 'p14',
    name: 'Kids room',
    caption: 'Soft enough to leave on while they sleep.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#nightlight', '#denled', '#LED', '#roomdecor', '#moodlight', '#fypシ'],
  },
  {
    id: 'p15',
    name: 'Warm vs white',
    caption: 'Warm for winding down, white for getting things done.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#ledlight', '#denled', '#LED', '#moodlight', '#desklamp', '#fypシ'],
  },
  {
    id: 'p16',
    name: 'Small space',
    caption: 'Hostel room, one shelf, zero space for a lamp. Solved.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#portable', '#denled', '#LED', '#studydesk', '#roomdecor', '#fypシ'],
  },
  {
    id: 'p17',
    name: 'Kitchen shelf',
    caption: 'Stuck it under the shelf and the whole counter lit up.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#homedecor', '#denled', '#LED', '#magnetic', '#gadget', '#fypシ'],
  },
  {
    id: 'p18',
    name: 'Outdoor / camping',
    caption: 'Hangs off a tent pole and lasts the whole night.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#portable', '#denled', '#LED', '#rechargeable', '#gadget', '#fypシ'],
  },
  {
    id: 'p19',
    name: 'Late night work',
    caption: 'Working past midnight without wrecking your eyes.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#studydesk', '#denled', '#LED', '#desklamp', '#reading', '#fypシ'],
  },
  {
    id: 'p20',
    name: 'Cash on delivery',
    caption: 'Order it, pay when it reaches your hand.\nLED Magnetic Hanging Night Light & Desk Lamp.',
    hashtags: ['#onlineshopping', '#denled', '#LED', '#bangladesh', '#review', '#fypシ'],
  },
];

/**
 * A category is one product's campaign: its own posting times, its own link,
 * its own hashtags and its own caption presets. Categories run side by side —
 * each posts at its own slots, so adding a second product does not slow the
 * first one down or mix the two into one stream.
 *
 * Anything not listed here (timezone, skip days, the video folder, how many
 * hashtags per caption) stays global, because it describes how you work rather
 * than what you are selling.
 */
export const DEFAULT_CATEGORY = {
  id: 'light',
  name: 'Light',
  enabled: true,

  // Each slot carries its own on/off switch, so posts-per-day for this
  // category is simply how many are enabled.
  timeSlots: [
    { time: '08:00', enabled: true },
    { time: '20:00', enabled: true },
    { time: '23:00', enabled: true },
  ],
  autoLastPostedAt: null,   // unix seconds of the last slot autopilot consumed

  // Appended to every description in this category, between the caption and the
  // hashtags. A video can override it with its own link_url.
  productLink: '',
  linkLabel: 'Order here:', // line above the link; blank = link only

  fixedHashtags: ['#denled', '#LED'],
  hashtagPool: [
    '#unboxing', '#review', '#decor', '#fypシ', '#nightlight', '#desklamp',
    '#roomdecor', '#homedecor', '#gadget', '#magnetic', '#rechargeable',
    '#portable', '#moodlight', '#studydesk', '#giftideas', '#ledlight',
    '#bangladesh', '#onlineshopping',
  ],

  styleSamples: [],         // your own sample captions — the AI copies this voice
  captionInstructions: '',  // free-form extra guidance for the AI
  presets: DEFAULT_PRESETS,
};

export const DEFAULT_CONFIG = {
  // Folder that holds the videos, e.g. "D:\\videos\\reels"
  folder: '',

  timezone: 'Asia/Dhaka',
  startDate: '',            // "YYYY-MM-DD"; empty = tomorrow
  skipWeekdays: [],         // luxon weekday numbers, 1 = Monday ... 7 = Sunday

  // Autopilot: post one video per slot, per category, in serial order.
  autoUpload: false,

  // Master switch. Paused means nothing reaches Facebook at all — autopilot
  // stops and every publish path refuses, whatever autopilot and the categories
  // say. It is one flip rather than unticking each category, which is what you
  // want when something is wrong, or when a second copy of this app is about to
  // start up somewhere else and both must not post the same queue.
  systemPaused: false,

  // Free the video file once Facebook has it. The queue row stays — filename,
  // caption, spec, times and the Facebook link are all kept — so the history
  // survives while the disk does not fill up. Meant for a VPS.
  deleteAfterUpload: false,

  language: 'English',
  hashtagCount: 6,          // total tags per caption (fixed + rotating)

  // Hourly off-site backup over Telegram. On by default and inert until a bot
  // token and chat id exist, so setting Telegram up is itself the opt-in —
  // nothing leaves this machine before somebody has said where to send it.
  telegramBackup: true,
  telegramBackupAt: null,   // unix seconds of the last one that actually landed

  // Telegram messages when a reel goes out, when one fails, and when the Page
  // token is running out. Same opt-in as the backups: nothing is sent until a
  // bot and a chat exist.
  telegramAlerts: true,
  tokenAlertAt: null,       // last token warning, so it is not repeated hourly

  categories: [DEFAULT_CATEGORY],
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * Brings time slots to the `{ time, enabled }` shape and puts them in clock
 * order, so a day's posts always come out earliest-first.
 *
 * Older configs stored plain strings — `["11:00", "17:00", "21:00"]` — with a
 * separate `dailyCount` that simply truncated the list. Those become switched-on
 * slots, and an old dailyCount is honoured by leaving only its first N on, so
 * upgrading does not silently start posting more often than before.
 */
function normalizeSlots(raw, legacyDailyCount) {
  const list = Array.isArray(raw) ? raw : [];
  const cameFromStrings = list.some((s) => typeof s === 'string');

  let slots = list
    .map((s) => (typeof s === 'string' ? { time: s, enabled: true } : s))
    .filter((s) => s && typeof s.time === 'string' && /^\d{1,2}:\d{2}$/.test(s.time.trim()))
    .map((s) => {
      const [h, m] = s.time.trim().split(':');
      return {
        time: `${String(Number(h)).padStart(2, '0')}:${m}`,
        enabled: s.enabled !== false,
      };
    });

  if (!slots.length) return DEFAULT_CATEGORY.timeSlots.map((s) => ({ ...s }));

  slots.sort((a, b) => a.time.localeCompare(b.time));

  if (cameFromStrings && Number.isFinite(legacyDailyCount)) {
    slots = slots.map((s, i) => ({ ...s, enabled: i < legacyDailyCount }));
  }
  return slots;
}

/** Turns a name into a stable, url-safe id: "Desk Fan 2024" -> "desk-fan-2024". */
export function slugify(name) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `category-${Date.now()}`;
}

function normalizeCategory(raw) {
  const cat = { ...DEFAULT_CATEGORY, ...raw };
  cat.id = String(cat.id || slugify(cat.name));
  cat.name = String(cat.name || 'Untitled').trim() || 'Untitled';
  cat.enabled = cat.enabled !== false;
  cat.timeSlots = normalizeSlots(raw?.timeSlots);
  cat.presets = Array.isArray(cat.presets) ? cat.presets : [];
  for (const key of ['fixedHashtags', 'hashtagPool', 'styleSamples']) {
    if (!Array.isArray(cat[key])) cat[key] = [];
  }
  return cat;
}

/**
 * Upgrades a pre-categories config.
 *
 * Everything that is now per-category used to sit at the top level for the one
 * product being posted. Those values become the first category rather than
 * being dropped, so an existing setup keeps posting exactly as it did.
 */
function migrateToCategories(raw) {
  if (Array.isArray(raw.categories) && raw.categories.length) {
    return raw.categories.map(normalizeCategory);
  }

  const looksFlat = raw.timeSlots || raw.presets || raw.productLink || raw.fixedHashtags;
  if (!looksFlat) return [normalizeCategory(DEFAULT_CATEGORY)];

  return [normalizeCategory({
    id: DEFAULT_CATEGORY.id,
    name: DEFAULT_CATEGORY.name,
    enabled: true,
    timeSlots: normalizeSlots(raw.timeSlots, raw.dailyCount),
    autoLastPostedAt: raw.autoLastPostedAt ?? null,
    productLink: raw.productLink ?? '',
    linkLabel: raw.linkLabel ?? DEFAULT_CATEGORY.linkLabel,
    fixedHashtags: raw.fixedHashtags ?? DEFAULT_CATEGORY.fixedHashtags,
    hashtagPool: raw.hashtagPool ?? DEFAULT_CATEGORY.hashtagPool,
    styleSamples: raw.styleSamples ?? [],
    captionInstructions: raw.captionInstructions ?? '',
    presets: raw.presets?.length ? raw.presets : DEFAULT_PRESETS,
  })];
}

/** Fields that moved into categories and must not linger at the top level. */
const MOVED_TO_CATEGORY = [
  'timeSlots', 'presets', 'productLink', 'linkLabel', 'fixedHashtags',
  'hashtagPool', 'styleSamples', 'captionInstructions', 'autoLastPostedAt',
  'dailyCount',
];

export function loadConfig() {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
    return structuredClone(DEFAULT_CONFIG);
  }

  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const next = { ...DEFAULT_CONFIG, ...raw };
  next.categories = migrateToCategories(raw);
  for (const key of MOVED_TO_CATEGORY) delete next[key];
  return next;
}

export function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  if (patch.categories) next.categories = patch.categories.map(normalizeCategory);
  for (const key of MOVED_TO_CATEGORY) delete next[key];

  // A pasted path often arrives with its separators doubled — "C:\\Users\\..."
  // — because it was copied out of code or a JSON file. Windows quietly accepts
  // that, so it survives until the same config runs on Linux and every scan
  // fails on a folder that plainly exists. normalize collapses the repeats and
  // still leaves a UNC "\\server\share" alone.
  if (typeof next.folder === 'string' && next.folder.trim()) {
    next.folder = path.normalize(next.folder.trim());
  }

  ensureDataDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2));
  return next;
}

/* ---------------------------- category helpers --------------------- */

export function listCategories(config = loadConfig()) {
  return config.categories;
}

/** The category a video belongs to, falling back to the first one. */
export function getCategory(id, config = loadConfig()) {
  return config.categories.find((c) => c.id === id) || config.categories[0];
}

export function defaultCategoryId(config = loadConfig()) {
  return config.categories[0]?.id ?? DEFAULT_CATEGORY.id;
}

/** Applies a patch to one category and saves. */
export function saveCategory(id, patch) {
  const config = loadConfig();
  const index = config.categories.findIndex((c) => c.id === id);
  if (index === -1) throw new Error(`No category "${id}".`);

  const categories = [...config.categories];
  categories[index] = normalizeCategory({ ...categories[index], ...patch, id });
  return saveConfig({ categories });
}

/**
 * A new category starts blank.
 *
 * It used to be able to copy another category's presets and hashtags, which
 * sounded like a shortcut and was in practice a trap: a new product silently
 * inherited the last one's captions, link label and tags, and the ones that
 * were never edited went out on the wrong videos. Rewriting captions is work;
 * posting a lamp caption on a fan is damage.
 *
 * Only the time slots are seeded, because a category with no slots cannot post
 * at all — those are a starting point, not someone else's content.
 */
export function addCategory({ name }) {
  const config = loadConfig();
  const id = slugify(name);
  if (config.categories.some((c) => c.id === id)) {
    throw new Error(`A category called "${name}" already exists.`);
  }

  const category = normalizeCategory({
    ...DEFAULT_CATEGORY,
    id,
    name,
    productLink: '',
    linkLabel: '',
    autoLastPostedAt: null,
    presets: [],
    fixedHashtags: [],
    hashtagPool: [],
    styleSamples: [],
    captionInstructions: '',
  });

  saveConfig({ categories: [...config.categories, category] });
  return category;
}

export function removeCategory(id) {
  const config = loadConfig();
  if (config.categories.length <= 1) throw new Error('The last category cannot be removed.');
  const categories = config.categories.filter((c) => c.id !== id);
  if (categories.length === config.categories.length) throw new Error(`No category "${id}".`);
  return saveConfig({ categories });
}
