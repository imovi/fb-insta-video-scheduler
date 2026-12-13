import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, getVideo, insertVideo, updateVideo } from './db.js';
import { defaultPageId } from './config.js';
import { probe, setThumbnailFromImage } from './validator.js';

/**
 * Photo posts: one folder of pictures is one post.
 *
 *   001_red-lace-set/
 *     1.jpg 2.jpg 3.jpg      the pictures, in filename order (1 to 10)
 *     caption.txt            optional; the post's caption
 *
 * A photo post is a row in the same `videos` table with media_type = 'photo'
 * and `path` pointing at its folder. That way it takes its turn in the same
 * queue, on the same slots and pins, as every reel — nothing that decides what
 * goes out and when had to learn about pictures.
 */

const GRAPH_VERSION = process.env.FB_GRAPH_VERSION || 'v23.0';
const GRAPH = `${process.env.FB_GRAPH_BASE || 'https://graph.facebook.com'}/${GRAPH_VERSION}`;

const PHOTO_EXT = new Set(['.jpg', '.jpeg', '.png']);
const CAPTION_FILE = 'caption.txt';

/** Instagram's limits. Facebook accepts everything that passes these. */
export const PHOTO_SPEC = {
  maxPhotos: 10,
  maxSizeBytes: 8 * 1024 * 1024,
  minWidth: 320,
  minAspect: 4 / 5,
  maxAspect: 1.91,
  aspectTolerance: 0.01,
};

const IG_POLL_MS = Number(process.env.IG_POLL_MS) || 3000;
const IG_POLL_LIMIT = 40;

export const isPhotoPost = (row) => row?.media_type === 'photo';

export const isPostFile = (name) =>
  PHOTO_EXT.has(path.extname(name).toLowerCase()) || name.toLowerCase() === CAPTION_FILE;

/** The post's pictures as full paths, in the order they will appear. */
export function photoFiles(folder) {
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder)
    .filter((f) => PHOTO_EXT.has(path.extname(f).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => path.join(folder, f));
}

/** A folder or file name from a browser, reduced to something safe on disk. */
export function safeName(raw) {
  const name = path.basename(String(raw || '').replace(/\\/g, '/'))
    .replace(/[\\/:*?"<>|]/g, '').trim();
  if (!name || name.startsWith('.')) throw new Error('That name cannot be used.');
  return name;
}

function hashFiles(files) {
  const hash = crypto.createHash('sha256');
  for (const file of files) hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function readCaption(folder) {
  const file = path.join(folder, CAPTION_FILE);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim() || null;
}

async function checkPhotos(files) {
  const issues = [];
  let first = null;
  if (!files.length) issues.push('No .jpg or .png picture in this post');
  if (files.length > PHOTO_SPEC.maxPhotos) {
    issues.push(`${files.length} pictures (max ${PHOTO_SPEC.maxPhotos})`);
  }

  for (const file of files) {
    const name = path.basename(file);
    if (fs.statSync(file).size > PHOTO_SPEC.maxSizeBytes) issues.push(`${name} is over 8 MB`);
    try {
      const { width, height } = await probe(file);
      first ??= { width, height };
      const aspect = width / height;
      if (width < PHOTO_SPEC.minWidth) issues.push(`${name} is only ${width}px wide`);
      if (aspect < PHOTO_SPEC.minAspect - PHOTO_SPEC.aspectTolerance
        || aspect > PHOTO_SPEC.maxAspect + PHOTO_SPEC.aspectTolerance) {
        issues.push(`${name} is ${width}x${height} (Instagram needs 4:5 to 1.91:1)`);
      }
    } catch (err) {
      issues.push(`Could not read ${name}: ${err.message}`);
    }
  }
  return { issues, first };
}

/** Checks a photo post's pictures and stores the result on its row. */
export async function validatePhotoPost(row) {
  const files = photoFiles(row.path);
  const { issues, first } = await checkPhotos(files);
  const valid = issues.length === 0;

  updateVideo(row.id, {
    width: first?.width ?? null,
    height: first?.height ?? null,
    duration: null,
    probe_ok: Boolean(first),
    valid,
    issues,
    status: valid ? (row.caption ? 'ready' : 'new') : 'invalid',
    error: null,
  });

  // A missing picture in the list is not a reason to refuse the post.
  if (first) await setThumbnailFromImage(row.id, files[0]).catch(() => {});
  return valid;
}

/** Puts one folder of pictures into the queue. */
export async function importPhotoPost(folder, { pageId, categoryId }) {
  const files = photoFiles(folder);
  if (!files.length) throw new Error(`${path.basename(folder)}: no .jpg or .png pictures.`);

  const hash = hashFiles(files);
  const target = pageId ?? defaultPageId();
  const clash = db.prepare(`SELECT filename FROM videos
    WHERE content_hash = ? AND IFNULL(page_id, '') = ? AND IFNULL(category_id, '') = ?`)
    .get(hash, target ?? '', categoryId ?? '');
  if (clash) return { added: false, duplicateOf: clash.filename, post: null };

  const filename = path.basename(folder);
  const serial = /(\d+)/.exec(filename);
  insertVideo({
    path: folder,
    filename,
    serial: serial ? parseInt(serial[1], 10) : null,
    size_bytes: files.reduce((sum, f) => sum + fs.statSync(f).size, 0),
    content_hash: hash,
    page_id: target,
    category_id: categoryId,
  });

  const { id } = db.prepare('SELECT id FROM videos WHERE path = ?').get(folder);
  const caption = readCaption(folder);
  updateVideo(id, {
    media_type: 'photo',
    ...(caption ? { caption, caption_source: 'file' } : {}),
  });
  await validatePhotoPost(getVideo(id));
  return { added: true, duplicateOf: null, post: getVideo(id) };
}

/* ------------------------------ publishing ------------------------ */

async function graph(label, url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const detail = body.error?.error_user_msg || body.error?.message || res.statusText;
    throw new Error(`${label} API ${res.status}: ${detail}`);
  }
  return body;
}

const form = (params) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(params),
});

/**
 * Sends one picture to the Page without showing it to anyone.
 *
 * `temporary` is required when the post it is for will be scheduled, and lets
 * Facebook clean the picture up if that post never happens.
 */
async function uploadHiddenPhoto({ pageId, token }, file, { temporary }) {
  const type = path.extname(file).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
  const body = new FormData();
  body.set('published', 'false');
  if (temporary) body.set('temporary', 'true');
  body.set('access_token', token);
  body.set('source', new Blob([await fs.promises.readFile(file)], { type }), path.basename(file));
  const { id } = await graph('Facebook', `${GRAPH}/${pageId}/photos`, { method: 'POST', body });
  if (!id) throw new Error('Facebook took the picture but gave no id for it.');
  return String(id);
}

/** Publishes (or schedules) one photo post on the Page. Returns the post id. */
export async function publishPhotosToPage(creds, { folder, message, scheduledAt = null }) {
  const ids = [];
  for (const file of photoFiles(folder)) {
    ids.push(await uploadHiddenPhoto(creds, file, { temporary: Boolean(scheduledAt) }));
  }
  if (!ids.length) throw new Error('This post has no pictures.');

  const params = { message, access_token: creds.token };
  ids.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
  if (scheduledAt) {
    params.published = 'false';
    params.scheduled_publish_time = String(scheduledAt);
    params.unpublished_content_type = 'SCHEDULED';
  }

  const post = await graph('Facebook', `${GRAPH}/${creds.pageId}/feed`, form(params));
  if (!post.id) throw new Error('Facebook returned no post id.');
  return String(post.id);
}

async function photoUrl(photoId, token) {
  const { images = [] } = await graph('Facebook',
    `${GRAPH}/${photoId}?fields=images&access_token=${encodeURIComponent(token)}`);
  const largest = [...images].sort((a, b) => b.width - a.width)[0];
  if (!largest?.source) throw new Error('Facebook gave no address for the picture.');
  return largest.source;
}

async function waitForIg(containerId, token) {
  for (let i = 0; i < IG_POLL_LIMIT; i += 1) {
    const { status_code: code, status } = await graph('Instagram',
      `${GRAPH}/${containerId}?fields=status_code,status&access_token=${encodeURIComponent(token)}`);
    if (code === 'FINISHED' || code === 'PUBLISHED') return;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(status || 'Instagram could not process these pictures.');
    }
    await new Promise((r) => setTimeout(r, IG_POLL_MS));
  }
  throw new Error('Instagram was still processing the pictures — check the account before trying again.');
}

/** Takes a hidden picture off the Page again. A leftover is invisible, so it never fails a post. */
async function removeHiddenPhoto(id, token) {
  try {
    const res = await fetch(`${GRAPH}/${id}?access_token=${encodeURIComponent(token)}`, { method: 'DELETE' });
    if (!res.ok) console.warn(`Hidden picture ${id} was not removed (HTTP ${res.status}).`);
  } catch (err) {
    console.warn(`Hidden picture ${id} was not removed: ${err.message}`);
  }
}

/**
 * Prepares one photo post on Instagram and returns the container to publish.
 *
 * Unlike reels, Instagram takes pictures only as a public address. Each one is
 * first placed on the Page unpublished, and Facebook's own address for it is
 * what Instagram is given — so this server never has to expose a file.
 */
export async function createIgPhotoContainer({ igUserId, pageId, token }, { folder, caption }) {
  const files = photoFiles(folder);
  if (!files.length) throw new Error('This post has no pictures.');

  const hidden = [];
  const urls = [];

  const create = async (params) => {
    const { id } = await graph('Instagram', `${GRAPH}/${igUserId}/media`,
      form({ ...params, access_token: token }));
    if (!id) throw new Error('Instagram returned no container id.');
    await waitForIg(id, token);
    return String(id);
  };

  try {
    for (const file of files) {
      // Not `temporary`: a system user's Page token is refused that with
      // "(#200) You do not have permission to create an unpublished post".
      const id = await uploadHiddenPhoto({ pageId, token }, file, { temporary: false });
      hidden.push(id);
      urls.push(await photoUrl(id, token));
    }

    if (urls.length === 1) return await create({ image_url: urls[0], caption });

    const children = [];
    for (const url of urls) children.push(await create({ image_url: url, is_carousel_item: 'true' }));
    return await create({ media_type: 'CAROUSEL', children: children.join(','), caption });
  } finally {
    // Every container is finished by now, so Instagram has its own copies.
    await Promise.all(hidden.map((id) => removeHiddenPhoto(id, token)));
  }
}
