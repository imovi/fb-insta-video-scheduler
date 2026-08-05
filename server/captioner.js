import Anthropic from '@anthropic-ai/sdk';
import { listVideos, updateVideo } from './db.js';
import { loadConfig, getCategoryIn, defaultPageId } from './config.js';
import { loadAnthropic } from './credentials.js';

const MODEL = 'claude-opus-5';

const CAPTION_SCHEMA = {
  type: 'object',
  properties: {
    caption: {
      type: 'string',
      description:
        'The Reels caption. First line is the hook. At most 3 short lines. No hashtags here.',
    },
    hashtags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Hashtags including the leading #, lowercase, no spaces.',
    },
  },
  required: ['caption', 'hashtags'],
  additionalProperties: false,
};

/**
 * The knobs the AI writes with. Hashtags, samples and instructions belong to
 * the video's category — a lamp and a fan should not share a voice — while
 * language and hashtag count stay global.
 */
function styleFor(pageId, categoryId, config) {
  const category = getCategoryIn(pageId, categoryId, config);
  return {
    language: config.language,
    hashtagCount: config.hashtagCount,
    fixedHashtags: category.fixedHashtags,
    hashtagPool: category.hashtagPool,
    styleSamples: category.styleSamples,
    captionInstructions: category.captionInstructions,
    presets: category.presets,
  };
}

function buildSystemPrompt(config) {
  const lines = [
    'You write captions for Facebook Reels (short vertical videos).',
    '',
    'Rules:',
    `- Write in: ${config.language || 'the same language as the style samples'}.`,
    '- The first line is a hook that makes someone stop scrolling. Keep it under 60 characters.',
    '- The whole caption is at most 3 short lines. No emojis unless the style samples use them.',
    '- Never put hashtags inside the caption text — they go in the hashtags array.',
    `- Return exactly ${config.hashtagCount || 6} hashtags in total.`,
    '- Hashtags must be lowercase, no spaces, and must start with #.',
    '- Vary the wording between videos. Two captions must never read the same.',
    // The product link is appended after the caption, so a second one written
    // into the caption itself would just show up twice.
    '- Never write a URL, domain or "link in bio" into the caption.',
  ];

  if (config.fixedHashtags?.length) {
    lines.push(
      `- Always include these hashtags: ${config.fixedHashtags.join(' ')}. Count them toward the total.`,
    );
  }
  if (config.hashtagPool?.length) {
    lines.push(
      `- Pick the remaining hashtags from this pool, choosing the ones that fit the video: ${config.hashtagPool.join(' ')}`,
    );
    lines.push('- If nothing in the pool fits, you may invent a relevant one instead.');
  }
  if (config.captionInstructions) {
    lines.push('', 'Extra instructions from the account owner:', config.captionInstructions);
  }
  // Fall back to the saved presets when no separate style samples were given —
  // the presets are the owner's own wording, so they are the best voice guide.
  const samples = config.styleSamples?.length
    ? config.styleSamples
    : (config.presets || []).map((p) => p.caption);

  if (samples.length) {
    lines.push(
      '',
      'Match the voice of these sample captions written by the account owner:',
      ...samples.map((s, i) => `${i + 1}. ${s.replace(/\n/g, ' / ')}`),
    );
  }

  return lines.join('\n');
}

function buildUserPrompt(video, recentCaptions) {
  const topic = video.filename
    .replace(/\.[^.]+$/, '')
    .replace(/^\d+[_\-\s]*/, '')
    .replace(/[_\-]+/g, ' ')
    .trim();

  const lines = [
    'Write a caption for this Reel.',
    '',
    `Filename: ${video.filename}`,
    topic ? `Topic hint from the filename: ${topic}` : 'The filename gives no topic hint.',
    video.duration ? `Duration: ${video.duration.toFixed(1)} seconds` : '',
  ].filter(Boolean);

  if (recentCaptions.length) {
    lines.push(
      '',
      'These captions were just used for other videos in this batch. Write something clearly different:',
      ...recentCaptions.map((c) => `- ${c}`),
    );
  }

  return lines.join('\n');
}

function client() {
  const { apiKey } = loadAnthropic();
  if (!apiKey) {
    throw new Error('No Anthropic API key yet — add one under Settings → AI captions.');
  }
  // Passed explicitly rather than left to the SDK's own environment lookup: the
  // key can now come from the dashboard, and a key saved there would otherwise
  // be ignored in favour of whatever .env happened to hold.
  return new Anthropic({ apiKey });
}

function normalizeHashtags(tags, config) {
  const seen = new Set();
  const out = [];
  for (const raw of [...(config.fixedHashtags || []), ...tags]) {
    const tag = ('#' + String(raw).replace(/^#+/, '').trim())
      .toLowerCase()
      .replace(/\s+/g, '');
    if (tag.length > 1 && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out.slice(0, Math.max(config.hashtagCount || 6, config.fixedHashtags?.length || 0));
}

async function generateOne(anthropic, video, config, recentCaptions) {
  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 4000,
    system: buildSystemPrompt(config),
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: CAPTION_SCHEMA },
    },
    messages: [{ role: 'user', content: buildUserPrompt(video, recentCaptions) }],
  });

  if (response.stop_reason === 'refusal') {
    throw new Error('The model declined to write a caption for this video.');
  }

  const text = response.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('Empty response from the model.');

  const parsed = JSON.parse(text);
  return {
    caption: String(parsed.caption).trim(),
    hashtags: normalizeHashtags(parsed.hashtags || [], config),
  };
}

/**
 * Generates a caption + hashtags for every valid video that doesn't have one.
 * `onProgress` is called after each video so the UI can stream updates.
 */
export async function generateCaptions({ ids = null, force = false, onProgress } = {}) {
  const config = loadConfig();
  const anthropic = client();

  let targets = listVideos().filter((v) => v.valid && v.status !== 'posted');
  if (ids) targets = targets.filter((v) => ids.includes(v.id));
  if (!force) targets = targets.filter((v) => !v.caption);

  const results = { total: targets.length, done: 0, failed: 0, errors: [] };
  const recentCaptions = [];

  for (const video of targets) {
    try {
      const style = styleFor(video.page_id || defaultPageId(config), video.category_id, config);
      const { caption, hashtags } = await generateOne(anthropic, video, style, recentCaptions.slice(-4));
      updateVideo(video.id, {
        caption,
        hashtags,
        caption_source: 'ai',
        status: video.scheduled_at ? 'scheduled' : 'ready',
        error: null,
      });
      recentCaptions.push(caption.split('\n')[0]);
      results.done += 1;
    } catch (err) {
      results.failed += 1;
      results.errors.push({ id: video.id, filename: video.filename, message: err.message });
      updateVideo(video.id, { error: `Caption failed: ${err.message}` });
    }
    onProgress?.({ ...results, current: video.filename });
  }

  return results;
}

/**
 * Joins caption + product link + hashtags into the single description string
 * Reels expects.
 *
 * The link sits between the caption and the hashtags: right after the hook
 * where people still read, and above the tag block they skim past. A video's
 * own `link_url` wins over the account-wide `productLink`, and either can be
 * blank to post without a link.
 */
export function composeDescription(video, config = loadConfig()) {
  const category = getCategoryIn(video.page_id || defaultPageId(config), video.category_id, config);
  const link = (video.link_url ?? '').trim() || (category?.productLink || '').trim();
  const label = (category?.linkLabel || '').trim();
  const linkBlock = link ? [label, link].filter(Boolean).join('\n') : '';
  const tags = (video.hashtags || []).join(' ');

  return [video.caption?.trim(), linkBlock, tags].filter(Boolean).join('\n\n');
}
