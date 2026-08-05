import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { db, listVideos } from './db.js';
import { loadConfig, saveConfig, DATA_DIR, POSTING_DISABLED } from './config.js';
import { loadTelegram } from './credentials.js';
import { sendDocument } from './telegram.js';

const execFileAsync = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Hourly off-site backup, over Telegram.
 *
 * The nightly tarball in /srv/backups covers a bad deploy. It does not cover
 * the box catching fire, because it is on the box. This sends the same thing
 * to a chat, which is somewhere else.
 *
 * Two archives, never one. Restoring means standing the code up on a fresh VPS
 * and then pouring the data into it, and those are two different jobs done at
 * two different moments — a single file forces you to unpack the whole thing to
 * get at either half, and makes it far easier to restore a stale database over
 * a good one by accident.
 *
 * The videos are deliberately left out. They are hundreds of megabytes, they
 * can be uploaded again, and Telegram would refuse them anyway.
 */

/** Telegram refuses a document larger than this from a bot. */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const HOUR_MS = 60 * 60 * 1000;

/**
 * How often the timer wakes, not how often a backup is sent.
 *
 * "Send one every hour" cannot be a one-hour interval: a deploy restarts the
 * process and restarts the interval with it, so an afternoon of pushes would
 * mean an afternoon of no backups. The due time is kept in config.json and
 * checked often instead, which survives any number of restarts.
 */
const TICK_MS = 5 * 60 * 1000;

/** What the dashboard shows. Also the reason a failure is not silent. */
let lastRun = null;
let running = false;
let timer = null;

export function backupStatus() {
  const config = loadConfig();
  const { botToken, chatId } = loadTelegram();
  const configured = Boolean(botToken && chatId);
  const lastAt = config.telegramBackupAt || null;

  return {
    enabled: config.telegramBackup !== false,
    configured,
    // A standby copy holds a stale queue; backing it up hourly would send a
    // worse copy of the same system and make it unclear which one to restore.
    standby: POSTING_DISABLED,
    everyHours: 1,
    lastAt,
    nextAt: lastAt ? lastAt + 3600 : null,
    running,
    lastRun,
  };
}

const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);

/**
 * tar rather than a library.
 *
 * It is already a dependency of this project in spirit — deploy/push.sh ships
 * the code with it — and it exists on both a Linux server and a modern Windows,
 * which a Node tar package would only duplicate at the cost of another thing to
 * keep patched.
 */
async function tarball(name, cwd, members) {
  let stdout;
  try {
    // `-f -` rather than a filename, and the bytes come back rather than
    // landing on disk. Two reasons, and the second is the one that forced it:
    // the archive is about to be uploaded, so a temp file would only be
    // written and read straight back — and GNU tar reads an output path
    // beginning "C:" as a remote host, so on Windows every filename it was
    // handed failed with "Cannot connect to C: resolve failed".
    ({ stdout } = await execFileAsync('tar', ['czf', '-', '-C', cwd, ...members], {
      encoding: 'buffer',
      timeout: 180_000,
      maxBuffer: MAX_UPLOAD_BYTES + 8 * 1024 * 1024,
    }));
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('`tar` is not on the PATH, so no archive can be built.');
    }
    throw new Error(`tar failed: ${(err.stderr || err.message).toString().trim().slice(0, 300)}`);
  }

  if (!stdout?.length) throw new Error(`tar produced an empty ${name}.`);
  if (stdout.length > MAX_UPLOAD_BYTES) {
    throw new Error(
      `${name} is ${(stdout.length / 1024 / 1024).toFixed(1)} MB — Telegram refuses anything over 50 MB.`,
    );
  }
  return { name, bytes: stdout, size: stdout.length };
}

/**
 * Everything the app knows, as one archive: the queue, the settings, the
 * secrets and the poster frames.
 *
 * `.env` rides along with the data rather than the code. It is not the program
 * — it is this installation's own address, ports and passwords, and a new VPS
 * needs it filled in before the code is worth anything.
 */
async function buildDataArchive(work) {
  // Laid out exactly as it sits in the app — data/ under a root that also
  // holds .env — so restoring is one extract at the app directory and nothing
  // has to be moved afterwards. Flattening it put .env inside data/, which
  // looks fine in a listing and quietly leaves the restored copy with no
  // configuration at all.
  const stage = path.join(work, 'stage');
  const dataDir = path.join(stage, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  // Through sqlite's own backup, not a copy: the database is live and its
  // write-ahead log holds writes the .db file has not absorbed yet.
  await db.backup(path.join(dataDir, 'queue.db'));

  for (const name of ['config.json', 'credentials.json', 'session-secret']) {
    const from = path.join(DATA_DIR, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dataDir, name));
  }

  const env = path.join(ROOT, '.env');
  if (fs.existsSync(env)) fs.copyFileSync(env, path.join(stage, '.env'));

  // Thumbnails outlive their videos once "delete after posting" is on, and are
  // then the only picture left of a reel that has already gone out.
  const thumbs = path.join(DATA_DIR, 'thumbs');
  if (fs.existsSync(thumbs)) fs.cpSync(thumbs, path.join(dataDir, 'thumbs'), { recursive: true });

  return tarball(`reels-data-${stamp()}.tar.gz`, stage, ['.']);
}

/**
 * The program itself, and nothing that belongs to this particular copy of it.
 *
 * node_modules is left out on purpose — it is the biggest thing in the folder
 * and `npm ci` rebuilds it exactly from the lock file, which is in here.
 */
async function buildCodeArchive() {
  // Every top-level .md rather than README.md by name: the notes that explain
  // why this system is shaped the way it is are worth as much as the code on
  // the day somebody has to rebuild it on a strange machine, and naming them
  // one at a time guarantees the next one gets forgotten.
  const docs = fs.readdirSync(ROOT).filter((f) => f.toLowerCase().endsWith('.md'));

  const members = [...new Set([
    'server', 'web', 'deploy', 'package.json', 'package-lock.json', '.env.example',
    ...docs,
  ])].filter((m) => fs.existsSync(path.join(ROOT, m)));

  return { ...await tarball(`reels-code-${stamp()}.tar.gz`, ROOT, members), members };
}

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

/**
 * Builds both archives and sends them as two separate documents.
 *
 * Data first. If the connection dies halfway, the half that arrived is the half
 * that cannot be reconstructed from anywhere else — the code exists on a laptop
 * too, the queue does not.
 */
export async function sendBackups({ reason = 'hourly' } = {}) {
  if (running) throw new Error('A backup is already being sent.');

  const { botToken, chatId } = loadTelegram();
  if (!botToken || !chatId) {
    throw new Error('Telegram is not set up yet — add the bot token and chat id under Settings → Telegram.');
  }

  running = true;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'reels-backup-'));
  const at = Math.floor(Date.now() / 1000);

  try {
    const videos = listVideos();
    const onFacebook = videos.filter((v) => v.fb_video_id).length;
    const when = new Date().toISOString().slice(0, 16).replace('T', ' ');

    const data = await buildDataArchive(work);
    await sendDocument(
      data.bytes,
      data.name,
      `<b>Database + settings</b>\n${when} UTC · ${mb(data.size)}\n`
      + `${videos.length} videos, ${onFacebook} on Facebook\n`
      + '<i>data/queue.db · config · credentials · thumbs, and .env</i>\n'
      + 'Restore: <code>tar xzf … -C /srv/reels/app</code> with the service stopped',
    );

    const code = await buildCodeArchive();
    await sendDocument(
      code.bytes,
      code.name,
      `<b>Full code</b>\n${when} UTC · ${mb(code.size)}\n`
      + `<i>${code.members.join(' · ')}</i>\n`
      + 'Restore: unpack it, <code>npm ci --omit=dev</code>, then the data archive on top',
    );

    saveConfig({ telegramBackupAt: at });
    lastRun = {
      at,
      ok: true,
      reason,
      message: `Sent ${data.name} (${mb(data.size)}) and ${code.name} (${mb(code.size)}).`,
    };
    return { ok: true, at, data: { name: data.name, size: data.size }, code: { name: code.name, size: code.size } };
  } catch (err) {
    // The due time is deliberately not moved on a failure, so the next tick
    // tries again rather than waiting out the hour.
    lastRun = { at, ok: false, reason, message: err.message };
    throw err;
  } finally {
    running = false;
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch { /* a temp directory left behind is not worth failing a backup for */ }
  }
}

/** Whether an hour has gone by since the last one actually landed. */
function isDue(config) {
  const last = config.telegramBackupAt;
  if (!last) return true;
  return Date.now() - last * 1000 >= HOUR_MS;
}

async function tick() {
  if (running) return;

  const config = loadConfig();
  if (config.telegramBackup === false) return;
  if (POSTING_DISABLED) return;          // the standby's copy is the stale one

  const { botToken, chatId } = loadTelegram();
  if (!botToken || !chatId) return;      // not set up yet is not an error

  if (!isDue(config)) return;

  try {
    await sendBackups({ reason: 'hourly' });
    console.log(`  backup: ${lastRun.message}`);
  } catch (err) {
    console.error(`  backup failed: ${err.message}`);
  }
}

export function startBackupSchedule() {
  if (timer) return;
  timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  timer.unref?.();
  // Not immediately: a deploy restarts this process, and a burst of pushes
  // should not become a burst of 8 MB uploads into the same chat.
  setTimeout(() => { tick().catch(() => {}); }, 90_000).unref?.();
}
