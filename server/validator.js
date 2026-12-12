import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import ffprobeStatic from 'ffprobe-static';
import ffmpegStatic from 'ffmpeg-static';
import { listVideos, updateVideo } from './db.js';
import { DATA_DIR } from './config.js';
import { isPhotoPost, validatePhotoPost } from './photoPosts.js';

const execFileAsync = promisify(execFile);
const FFPROBE = ffprobeStatic.path;

export const THUMB_DIR = path.join(DATA_DIR, 'thumbs');

export const thumbPath = (videoId) => path.join(THUMB_DIR, `${videoId}.jpg`);

/**
 * Saves one frame as a small JPEG, so the queue can show what a video is
 * instead of only what it is called.
 *
 * Taken a little way in rather than at 0s: the first frame of a phone video is
 * very often black, which would make every row look identical.
 *
 * Kept in data/ deliberately. With "delete the file after posting" switched on
 * the video itself is gone within minutes of going out, and this 30 KB image is
 * then the only record of what was actually published.
 */
export async function makeThumbnail(video, durationSeconds, atSeconds = null) {
  fs.mkdirSync(THUMB_DIR, { recursive: true });
  const at = atSeconds ?? Math.min(1.5, Math.max(0, (durationSeconds || 3) * 0.1));

  await execFileAsync(ffmpegStatic, [
    '-y',
    '-ss', at.toFixed(2),
    '-i', video.path,
    '-frames:v', '1',
    '-vf', 'scale=-2:360',      // 360px tall; a 9:16 reel becomes ~202x360
    '-q:v', '5',
    thumbPath(video.id),
  ], { timeout: 30_000 });
}

/**
 * One frame as JPEG bytes, without writing anything to disk.
 *
 * This is what the cover picker is built on: it asks for a row of frames from
 * across the video so a good one can be chosen by looking, instead of scrubbing
 * the player to a moment and hoping. Nothing is saved until a frame is picked —
 * which then goes through makeThumbnail like any other capture.
 *
 * Small on purpose. A strip is eight of these at once, and they are being
 * looked at, not published.
 */
export async function extractFrame(filePath, atSeconds, height = 200) {
  const { stdout } = await execFileAsync(ffmpegStatic, [
    '-y',
    // Before -i, so ffmpeg seeks to the keyframe instead of decoding its way
    // there. On a 90-second reel that is the difference between 40ms and 2s.
    '-ss', Math.max(0, atSeconds).toFixed(2),
    '-i', filePath,
    '-frames:v', '1',
    '-vf', `scale=-2:${height}`,
    '-q:v', '6',
    '-f', 'image2',
    '-c:v', 'mjpeg',
    'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 20_000 });

  if (!stdout?.length) throw new Error('ffmpeg produced no frame at that moment.');
  return stdout;
}

/**
 * The moments a cover strip is taken from.
 *
 * Evenly spaced, but never the first or last slice: reels routinely open on a
 * black frame or a hand reaching for the camera and end on a fade, and offering
 * those as cover choices wastes two of the eight.
 */
export function frameTimes(duration, count = 8) {
  const length = Number(duration) || 0;
  if (length <= 0) return [];
  const step = length / (count + 1);
  return Array.from({ length: count }, (_, i) => Number((step * (i + 1)).toFixed(2)));
}

/**
 * Turns an uploaded picture into this video's thumbnail.
 *
 * Everything is re-encoded through ffmpeg rather than saved as it arrived: it
 * normalises whatever was sent — png, webp, a 4000px photo — down to the same
 * small JPEG as a captured frame, and a file that is not really an image fails
 * here instead of being served back to a browser as one.
 */
export async function setThumbnailFromImage(videoId, tempPath) {
  fs.mkdirSync(THUMB_DIR, { recursive: true });
  await execFileAsync(ffmpegStatic, [
    '-y', '-i', tempPath,
    '-frames:v', '1',
    '-vf', 'scale=-2:360',
    '-q:v', '5',
    thumbPath(videoId),
  ], { timeout: 30_000 });
}

/**
 * Facebook Reels requirements. These are the published limits at the time of
 * writing — if an upload fails with a media error, re-check Meta's docs and
 * adjust here rather than in a dozen call sites.
 */
export const REELS_SPEC = {
  minWidth: 540,
  minHeight: 960,
  minDurationSec: 3,
  maxDurationSec: 90,
  // 9:16 = 0.5625. A little slack so 1080x1920-ish crops still pass.
  targetAspect: 9 / 16,
  aspectTolerance: 0.02,
  containers: ['mp4', 'mov'],
  maxSizeBytes: 1024 * 1024 * 1024, // 1 GB
};

export async function probe(filePath) {
  const { stdout } = await execFileAsync(FFPROBE, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ], { maxBuffer: 8 * 1024 * 1024 });

  const info = JSON.parse(stdout);
  const video = (info.streams || []).find((s) => s.codec_type === 'video');
  if (!video) throw new Error('No video stream found.');

  // Rotation metadata means the displayed dimensions are swapped.
  const rotation = Math.abs(Number(
    video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0,
  )) % 180;
  const swap = rotation === 90;

  return {
    duration: Number(info.format?.duration ?? video.duration ?? 0),
    width: swap ? Number(video.height) : Number(video.width),
    height: swap ? Number(video.width) : Number(video.height),
    container: path.extname(filePath).slice(1).toLowerCase(),
    codec: video.codec_name,
  };
}

export function checkSpec({ duration, width, height, container }, sizeBytes) {
  const issues = [];

  if (!REELS_SPEC.containers.includes(container)) {
    issues.push(`Container .${container} not supported (need mp4 or mov)`);
  }
  if (width < REELS_SPEC.minWidth || height < REELS_SPEC.minHeight) {
    issues.push(`Resolution ${width}x${height} is below ${REELS_SPEC.minWidth}x${REELS_SPEC.minHeight}`);
  }
  const aspect = width / height;
  if (Math.abs(aspect - REELS_SPEC.targetAspect) > REELS_SPEC.aspectTolerance) {
    issues.push(
      aspect > REELS_SPEC.targetAspect
        ? `Not vertical enough — ${width}x${height} (need ~9:16)`
        : `Too tall — ${width}x${height} (need ~9:16)`,
    );
  }
  if (duration < REELS_SPEC.minDurationSec) {
    issues.push(`Only ${duration.toFixed(1)}s long (min ${REELS_SPEC.minDurationSec}s)`);
  }
  if (duration > REELS_SPEC.maxDurationSec) {
    issues.push(`${duration.toFixed(1)}s long (max ${REELS_SPEC.maxDurationSec}s)`);
  }
  if (sizeBytes > REELS_SPEC.maxSizeBytes) {
    issues.push(`File is ${(sizeBytes / 1024 / 1024).toFixed(0)} MB (max 1024 MB)`);
  }

  return issues;
}

/**
 * Probes and validates every video that hasn't been probed yet.
 *
 * Anything already on Facebook is left alone, whatever `force` says. Checking
 * one again achieves nothing — it has been accepted and published — and this
 * function ends by writing a status, which would knock a `published` row back
 * to `ready` and hand it to autopilot to post a second time. A freed file is
 * skipped for the same reason: it cannot be read, and reporting that as
 * "unreadable" would mark a perfectly good published reel invalid.
 */
export async function validatePending({ force = false, ids = null } = {}) {
  const all = listVideos();
  const eligible = all
    .filter((v) => !v.fb_video_id && !v.file_deleted && v.status !== 'posted')
    .filter((v) => !ids || ids.includes(v.id));
  const targets = force || ids ? eligible : eligible.filter((v) => !v.probe_ok);

  const results = { checked: 0, valid: 0, invalid: 0, failed: 0 };

  for (const video of targets) {
    results.checked += 1;
    if (isPhotoPost(video)) {
      if (await validatePhotoPost(video)) results.valid += 1;
      else results.invalid += 1;
      continue;
    }
    try {
      const info = await probe(video.path);
      const issues = checkSpec(info, video.size_bytes);
      const ok = issues.length === 0;

      updateVideo(video.id, {
        ...info,
        probe_ok: true,
        valid: ok,
        issues,
        // Keep a caption if one already exists; only move status forward.
        status: ok ? (video.caption ? 'ready' : 'new') : 'invalid',
        error: null,
      });

      // A missing thumbnail is a smaller loss than a video reported unreadable,
      // so this never fails the check — worst case the row shows no picture.
      try {
        await makeThumbnail(video, info.duration);
      } catch { /* no picture for this one */ }

      if (ok) results.valid += 1;
      else results.invalid += 1;
    } catch (err) {
      results.failed += 1;
      updateVideo(video.id, {
        probe_ok: false,
        valid: false,
        issues: [`Could not read file: ${err.message}`],
        status: 'invalid',
        error: err.message,
      });
    }
  }

  return results;
}
