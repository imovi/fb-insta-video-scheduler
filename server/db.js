import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { DATA_DIR } from './config.js';

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'queue.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS videos (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  path           TEXT NOT NULL UNIQUE,
  filename       TEXT NOT NULL,
  serial         INTEGER,
  size_bytes     INTEGER,
  content_hash   TEXT,

  -- probe results
  duration       REAL,
  width          INTEGER,
  height         INTEGER,
  container      TEXT,
  codec          TEXT,
  probe_ok       INTEGER DEFAULT 0,

  -- reels spec validation
  valid          INTEGER DEFAULT 0,
  issues         TEXT DEFAULT '[]',

  -- generated content
  caption        TEXT,
  hashtags       TEXT DEFAULT '[]',
  caption_source TEXT,
  link_url       TEXT,          -- overrides config.productLink for this video
  pinned_at      INTEGER,       -- post at exactly this time, jumping the queue
  file_deleted   INTEGER,       -- 1 once the local file was freed after upload
  category_id    TEXT,          -- which product campaign this belongs to

  -- scheduling / upload
  scheduled_at   INTEGER,
  status         TEXT NOT NULL DEFAULT 'new',
  fb_video_id    TEXT,
  fb_permalink   TEXT,
  error          TEXT,
  attempts       INTEGER DEFAULT 0,   -- failed upload tries since the last success
  on_hold        INTEGER DEFAULT 0,   -- 1 = keep it in the queue but skip its turn
  posted_at      INTEGER,             -- when it actually reached Facebook

  -- how the reel did once it was live, read back from Facebook
  fb_views       INTEGER,
  fb_likes       INTEGER,
  fb_comments    INTEGER,
  fb_avg_watch   REAL,                -- seconds; needs read_insights on the token
  insights_at    INTEGER,             -- when these numbers were last read

  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_videos_status ON videos(status);
CREATE INDEX IF NOT EXISTS idx_videos_serial ON videos(serial);

-- The same video may sit in more than one category: one clip can genuinely
-- belong to two product campaigns. What is still refused is the same video
-- twice inside one category, which is only ever a mistake.
--
-- IFNULL because rows written before categories existed have no id, and SQLite
-- treats every NULL as distinct — without it those rows would escape the check.
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_category_hash
  ON videos(IFNULL(category_id, ''), content_hash)
  WHERE content_hash IS NOT NULL;
`);

// Migrations for databases created by an earlier version of this file.
// `ALTER TABLE ... ADD COLUMN` throws if the column is already there, so each
// one is guarded by an existence check rather than a try/catch.
{
  const existing = new Set(db.prepare('PRAGMA table_info(videos)').all().map((c) => c.name));
  const migrations = [
    ['codec', 'TEXT'],
    ['link_url', 'TEXT'],
    ['pinned_at', 'INTEGER'],
    ['file_deleted', 'INTEGER'],
    ['category_id', 'TEXT'],
    ['attempts', 'INTEGER'],   // failed upload tries since the last success
    ['on_hold', 'INTEGER'],    // 1 = stays in the queue but never takes a slot
    ['posted_at', 'INTEGER'],  // when it actually reached Facebook
    ['fb_views', 'INTEGER'],     // how a live reel did — see insights.js
    ['fb_likes', 'INTEGER'],
    ['fb_comments', 'INTEGER'],
    ['fb_avg_watch', 'REAL'],    // seconds watched on average; needs read_insights
    ['insights_at', 'INTEGER'],  // when those numbers were last read back
  ];
  for (const [name, type] of migrations) {
    if (!existing.has(name)) db.exec(`ALTER TABLE videos ADD COLUMN ${name} ${type}`);
  }

  // Databases from before categories carry a globally unique index on the
  // content hash, which refuses the same video everywhere at once. The index
  // above replaces it; this one has to go or nothing changes.
  const indexes = db.prepare('PRAGMA index_list(videos)').all().map((i) => i.name);
  if (indexes.includes('idx_videos_hash')) db.exec('DROP INDEX idx_videos_hash');
}

/**
 * status values:
 *   new        - scanned, not yet probed
 *   invalid    - fails Reels spec, will not upload
 *   ready      - valid, caption generated, awaiting schedule
 *   scheduled  - has a scheduled_at slot, not uploaded yet
 *   uploading  - upload in flight
 *   posted     - on Facebook, waiting for its scheduled publish time
 *   published  - live on Facebook right now
 *   failed     - upload attempt failed, see `error`
 *   skipped    - manually excluded by the user
 */

export const now = () => Math.floor(Date.now() / 1000);

export function listVideos({ status } = {}) {
  const sql = status
    ? 'SELECT * FROM videos WHERE status = ? ORDER BY serial IS NULL, serial, filename'
    : 'SELECT * FROM videos ORDER BY serial IS NULL, serial, filename';
  const rows = status ? db.prepare(sql).all(status) : db.prepare(sql).all();
  return rows.map(hydrate);
}

export function getVideo(id) {
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  return row ? hydrate(row) : null;
}

function hydrate(row) {
  return {
    ...row,
    issues: safeParse(row.issues, []),
    hashtags: safeParse(row.hashtags, []),
    valid: !!row.valid,
    probe_ok: !!row.probe_ok,
    file_deleted: !!row.file_deleted,
    on_hold: !!row.on_hold,
  };
}

function safeParse(text, fallback) {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return fallback;
  }
}

export function updateVideo(id, patch) {
  const fields = { ...patch, updated_at: now() };
  if (Array.isArray(fields.issues)) fields.issues = JSON.stringify(fields.issues);
  if (Array.isArray(fields.hashtags)) fields.hashtags = JSON.stringify(fields.hashtags);
  if (typeof fields.valid === 'boolean') fields.valid = fields.valid ? 1 : 0;
  if (typeof fields.probe_ok === 'boolean') fields.probe_ok = fields.probe_ok ? 1 : 0;
  if (typeof fields.file_deleted === 'boolean') fields.file_deleted = fields.file_deleted ? 1 : 0;
  if (typeof fields.on_hold === 'boolean') fields.on_hold = fields.on_hold ? 1 : 0;

  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const sql = `UPDATE videos SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`;
  db.prepare(sql).run({ ...fields, id });
}

export function insertVideo(video) {
  const stmt = db.prepare(`
    INSERT INTO videos (path, filename, serial, size_bytes, content_hash, category_id, status, created_at, updated_at)
    VALUES (@path, @filename, @serial, @size_bytes, @content_hash, @category_id, 'new', @ts, @ts)
    ON CONFLICT(path) DO NOTHING
  `);
  const info = stmt.run({ ...video, ts: now() });
  return info.changes > 0;
}

/** Drops a video from the local queue. Does not touch Facebook. */
export function deleteVideo(id) {
  return db.prepare('DELETE FROM videos WHERE id = ?').run(id).changes > 0;
}

/** Drops many videos in one transaction. Does not touch Facebook. */
export function deleteVideos(ids) {
  const stmt = db.prepare('DELETE FROM videos WHERE id = ?');
  const run = db.transaction((list) => list.reduce((n, id) => n + stmt.run(id).changes, 0));
  return run(ids);
}

export function countByStatus() {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM videos GROUP BY status').all();
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
