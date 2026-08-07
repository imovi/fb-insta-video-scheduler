import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, insertVideo, now } from './db.js';
import { loadConfig, defaultPageId, getPage } from './config.js';

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v']);

// Hashing the whole file would take minutes for 100 large videos.
// First 4 MB + file size is more than enough to catch accidental duplicates.
const HASH_SAMPLE_BYTES = 4 * 1024 * 1024;

function sampleHash(filePath, sizeBytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const len = Math.min(HASH_SAMPLE_BYTES, sizeBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return crypto
      .createHash('sha256')
      .update(buf)
      .update(String(sizeBytes))
      .digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The number that fixes a video's place in the queue.
 *
 * The first run of digits anywhere in the name, not only at the start:
 * "007_morning.mp4" and "Video_007.mp4" are both meant to be seventh, and
 * insisting on a leading number left every file in the second style with no
 * serial at all, ordered by filename and only accidentally in the right order.
 *
 *   "007_morning-routine.mp4" -> 7
 *   "Video_004.mp4"           -> 4
 *   "clip.mp4"                -> null
 */
function parseSerial(filename) {
  const m = /(\d+)/.exec(filename);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Keeps folder browsing inside MEDIA_ROOT when it is set.
 *
 * The folder path arrives in the request body, so without this a logged-in
 * session — or anyone who got hold of one — could enumerate video files
 * anywhere on the server. Leave MEDIA_ROOT unset for local use, where the whole
 * disk is yours anyway; set it on a VPS.
 */
function guardPath(folder) {
  const root = process.env.MEDIA_ROOT;
  if (!root) return folder;

  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(folder);
  const inside = resolved === resolvedRoot
    || resolved.startsWith(resolvedRoot + path.sep);

  if (!inside) throw new Error(`Folder must be inside ${resolvedRoot}`);
  return resolved;
}

/**
 * Lists the video files in a folder without touching the queue, so the
 * dashboard can show a pick-list instead of forcing an all-or-nothing scan.
 */
export function listFolder(rawFolder, { recursive = false, pageId = null, categoryId = null } = {}) {
  if (!rawFolder) throw new Error('No folder given.');
  const folder = guardPath(rawFolder);
  if (!fs.existsSync(folder)) throw new Error(`Folder not found: ${folder}`);

  const config = loadConfig();
  const target = pageId ?? defaultPageId(config);
  const known = new Set(db.prepare('SELECT path FROM videos').all().map((r) => r.path));

  // The queue refuses the same video twice inside one page's category by
  // content, not by path — so a copy under a new name is rejected after you tick
  // it, which reads as the import having silently done nothing. Work it out here
  // instead, while there is still a checkbox to grey out.
  const bySize = new Map();
  for (const row of db
    .prepare('SELECT size_bytes, content_hash, filename, page_id, category_id FROM videos WHERE content_hash IS NOT NULL')
    .all()) {
    if (!bySize.has(row.size_bytes)) bySize.set(row.size_bytes, []);
    bySize.get(row.size_bytes).push(row);
  }

  const samePage = (row) => (row.page_id ?? defaultPageId(config)) === target;

  return collectFiles(folder, recursive, siblingFolders(target, config)).map((filePath) => {
    const stat = fs.statSync(filePath);
    const inQueue = known.has(filePath);

    // Only hash when the queue holds something of exactly this size. A copy is
    // byte-identical so its size always matches; two different videos almost
    // never do. That keeps browsing a folder of 100 files off the disk.
    //
    // `duplicateOf` blocks the import — this page's category already has the
    // video. The other two are only news: another category, or another page
    // entirely, has it, and both of those are allowed.
    let duplicateOf = null;
    let alsoIn = [];
    let alsoOnPages = [];
    if (!inQueue) {
      const sameSize = bySize.get(stat.size);
      if (sameSize?.length) {
        const hash = sampleHash(filePath, stat.size);
        const matches = sameSize.filter((r) => r.content_hash === hash);

        duplicateOf = matches.find(
          (r) => samePage(r) && (r.category_id ?? null) === (categoryId ?? null),
        )?.filename ?? null;

        alsoIn = [...new Set(matches
          .filter((r) => samePage(r) && (r.category_id ?? null) !== (categoryId ?? null))
          .map((r) => r.category_id))];

        alsoOnPages = [...new Set(matches
          .filter((r) => !samePage(r))
          .map((r) => getPage(r.page_id ?? defaultPageId(config), config)?.name || r.page_id))];
      }
    }

    return {
      path: filePath,
      filename: path.basename(filePath),
      serial: parseSerial(path.basename(filePath)),
      size_bytes: stat.size,
      inQueue,
      duplicateOf,
      alsoIn,
      alsoOnPages,
    };
  });
}

/**
 * Pipes a request body to disk, refusing to keep going past `maxBytes`.
 *
 * The cap is checked as the bytes arrive rather than from Content-Length, which
 * a client is free to lie about. Returns how many bytes were written.
 */
export async function streamToFile(stream, target, maxBytes, label = 'The upload') {
  let written = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(target);
    const stop = (err) => { out.destroy(); reject(err); };

    stream.on('data', (chunk) => {
      written += chunk.length;
      if (written > maxBytes) {
        stop(new Error(`${label} is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`));
      }
    });
    stream.on('error', stop);
    out.on('error', stop);
    out.on('finish', resolve);
    stream.pipe(out);
  });
  return written;
}

/**
 * Writes an uploaded video into the working folder and returns its full path.
 *
 * The name arrives from a browser, so it is treated as hostile: only the
 * basename survives, the extension has to be one we accept, and the result
 * lands inside the folder guardPath already approved. Skipping any of that
 * would let a name like `../../etc/cron.d/x` write wherever this process can.
 *
 * Bytes go to a `.part` file first. A dropped connection then leaves something
 * the scanner ignores, instead of a truncated video that looks real until
 * Facebook rejects it.
 */
export async function saveUpload(rawFolder, rawName, stream, { maxBytes }) {
  if (!rawFolder) throw new Error('No folder configured — set the video folder first.');
  const folder = guardPath(rawFolder);
  if (!fs.existsSync(folder)) throw new Error(`Folder not found: ${folder}`);

  const base = path.basename(String(rawName || '')).replace(/[\\/:*?"<>|]/g, '').trim();
  const ext = path.extname(base).toLowerCase();
  if (!base || base.startsWith('.')) throw new Error('That file has no usable name.');
  if (!VIDEO_EXT.has(ext)) {
    throw new Error(`${base}: only ${[...VIDEO_EXT].join(', ')} files can be uploaded.`);
  }

  // Never overwrite: a second "clip.mp4" becomes "clip (2).mp4".
  const stem = base.slice(0, -ext.length);
  let target = path.join(folder, base);
  for (let n = 2; fs.existsSync(target); n += 1) target = path.join(folder, `${stem} (${n})${ext}`);

  const partial = `${target}.part`;

  try {
    const written = await streamToFile(stream, partial, maxBytes, base);
    if (!written) throw new Error(`${base} arrived empty.`);
    fs.renameSync(partial, target);
    return target;
  } catch (err) {
    // A half-written file is worse than none — it would pass the scanner and
    // fail much later, during an upload to Facebook.
    try { if (fs.existsSync(partial)) fs.unlinkSync(partial); } catch { /* nothing to do */ }
    throw err;
  }
}

/**
 * Adds video files to the queue. Pass `only` (a list of full paths) to import
 * a chosen subset; omit it to take everything in the folder.
 * Files already in the DB — by path or by content hash — are skipped.
 *
 * `allowDuplicate` takes a file the queue already holds and adds it anyway, as
 * a second row with its own life. Instant post is the only caller: posting a
 * reel today is not a reason for the copy sitting in the schedule to lose its
 * turn, and the two are genuinely separate postings of the same video.
 *
 * Such a row is stored with **no content hash**. The unique index spans
 * (page, category, hash) and would refuse the insert outright, and its WHERE
 * clause excludes nulls — so a deliberate copy opts out of duplicate detection,
 * which is exactly what it is. Everything else keeps its hash and keeps the
 * protection.
 */
export function scanFolder(rawFolder, {
  recursive = false, only = null, pageId = null, categoryId = null, allowDuplicate = false,
} = {}) {
  if (!rawFolder) throw new Error('No folder configured.');
  const folder = guardPath(rawFolder);
  if (!fs.existsSync(folder)) throw new Error(`Folder not found: ${folder}`);

  const config = loadConfig();
  const target = pageId ?? defaultPageId(config);

  let files = collectFiles(folder, recursive, siblingFolders(target, config));
  if (Array.isArray(only) && only.length) {
    const wanted = new Set(only);
    files = files.filter((f) => wanted.has(f));
  }
  // Every row that shares a hash, not just the first — the same video is
  // allowed in several categories and on several pages, so the question is
  // whether one already sits in the page and category being imported into, and
  // the answer names it.
  const byHash = new Map();
  for (const row of db
    .prepare('SELECT id, content_hash, filename, page_id, category_id FROM videos WHERE content_hash IS NOT NULL')
    .all()) {
    if (!byHash.has(row.content_hash)) byHash.set(row.content_hash, []);
    byHash.get(row.content_hash).push(row);
  }
  const inTarget = (hash) => (byHash.get(hash) || []).find(
    (r) => (r.page_id ?? defaultPageId(config)) === target
      && (r.category_id ?? null) === (categoryId ?? null),
  );

  let added = 0;
  const duplicates = [];
  const errors = [];

  for (const filePath of files) {
    try {
      const stat = fs.statSync(filePath);
      const filename = path.basename(filePath);
      const hash = sampleHash(filePath, stat.size);

      const clash = inTarget(hash);

      // Reported either way, so a caller that allowed the duplicate can still
      // say which video this is a second copy of — the one left in the queue
      // with its slot intact.
      if (clash) {
        duplicates.push({
          filename,
          sameAs: clash.filename,
          sameAsId: clash.id,
          pageId: clash.page_id,
          categoryId: clash.category_id,
        });
        if (!allowDuplicate) continue;
      }

      const inserted = insertVideo({
        path: filePath,
        filename,
        serial: parseSerial(filename),
        // Null only for a knowing second copy — see the note on allowDuplicate.
        content_hash: clash ? null : hash,
        size_bytes: stat.size,
        page_id: target,
        category_id: categoryId,
      });

      if (inserted) {
        added += 1;
        // So a folder holding the same clip twice still only imports it once.
        // A knowing second copy is left out: it was stored with no hash, and
        // filing it under one would make the next copy collide with a row the
        // index does not actually hold.
        if (!clash) {
          const seen = { filename, page_id: target, category_id: categoryId };
          byHash.get(hash)?.push(seen) ?? byHash.set(hash, [seen]);
        }
      }
    } catch (err) {
      errors.push({ file: path.basename(filePath), message: err.message });
    }
  }

  return { scanned: files.length, added, duplicates, errors };
}

function collectFiles(dir, recursive, exclude = []) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !exclude.includes(path.resolve(full))) {
        out.push(...collectFiles(full, true, exclude));
      }
    } else if (VIDEO_EXT.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/**
 * The other pages' folders, so one page never reads another's videos.
 *
 * This matters for exactly one page: the one an existing single-page install
 * was migrated into, which reads the root itself because its videos were
 * already sitting there. Every page added afterwards gets a subfolder *of that
 * root* — so a recursive scan of the root would walk straight into them and
 * import another Page's reels into this one.
 */
function siblingFolders(pageId, config) {
  const root = String(config.folder || '').trim();
  if (!root) return [];
  return config.pages
    .filter((p) => p.id !== pageId && p.folder)
    .map((p) => path.resolve(path.join(root, p.folder)));
}

/** Removes DB rows whose file no longer exists on disk. */
export function pruneMissing() {
  // Two kinds of row are missing their file on purpose and must survive:
  //
  //   file_deleted — we freed the disk ourselves after posting.
  //   fb_video_id  — it reached Facebook, so the row is history now: what went
  //                  out, with which caption, when, and the link to the reel.
  //
  // The second one matters even with "delete after posting" switched off — tidy
  // the folder by hand a month later and, without it, every published row would
  // vanish along with the files.
  const rows = db
    .prepare(`SELECT id, path FROM videos
              WHERE status != 'posted'
                AND COALESCE(file_deleted, 0) = 0
                AND fb_video_id IS NULL`)
    .all();
  const gone = rows.filter((r) => !fs.existsSync(r.path));
  const stmt = db.prepare('DELETE FROM videos WHERE id = ?');
  for (const r of gone) stmt.run(r.id);
  return { removed: gone.length, at: now() };
}
