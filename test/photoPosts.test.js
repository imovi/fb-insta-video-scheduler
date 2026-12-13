import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'photo-posts-'));
const calls = [];
let nextId = 100;

// A stand-in for Graph: remembers every call and answers the way Meta does.
const stub = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('latin1');
    const url = new URL(req.url, 'http://stub');
    const multipart = (req.headers['content-type'] || '').startsWith('multipart/');
    calls.push({
      method: req.method, path: url.pathname, raw,
      params: multipart ? null : Object.fromEntries(new URLSearchParams(raw)),
    });
    const reply = (body, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const fields = url.searchParams.get('fields') || '';
    if (fields === 'images') return reply({ images: [{ width: 100, source: 'http://cdn/small.jpg' }, { width: 1080, source: `http://cdn${url.pathname}.jpg` }] });
    if (fields.startsWith('status_code')) return reply({ status_code: 'FINISHED' });
    if (fields === 'permalink_url') return reply({ permalink_url: 'https://www.facebook.com/1/posts/2' });
    if (fields === 'permalink') return reply({ permalink: 'https://www.instagram.com/p/x/' });
    if (url.pathname.endsWith('/feed') && raw.includes('REFUSE')) return reply({ error: { message: 'nope' } }, 400);
    return reply({ id: String(nextId += 1) });
  });
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));

process.env.REELS_DATA_DIR = path.join(tmp, 'data');
process.env.FB_GRAPH_BASE = `http://127.0.0.1:${stub.address().port}`;
process.env.IG_POLL_MS = '1';
delete process.env.AUTOPILOT;
fs.mkdirSync(process.env.REELS_DATA_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.REELS_DATA_DIR, 'config.json'), JSON.stringify({
  folder: tmp,
  pages: [{ id: 'shop', name: 'Shop', pageId: '111', igUserId: '222', enabled: true, categories: [{ id: 'all', name: 'All' }] }],
}));

const { getVideo, updateVideo } = await import('../server/db.js');
const { savePageToken } = await import('../server/credentials.js');
const { importPhotoPost, safeName } = await import('../server/photoPosts.js');
const { uploadOne } = await import('../server/fbReels.js');
const { igUploadOne } = await import('../server/igReels.js');
const { pendingQueue } = await import('../server/autopilot.js');
const { liveVideos } = await import('../server/insights.js');
savePageToken({ pageId: '111', token: 'test-token', name: 'Shop' });

function makePost(name, { count = 2, size = '1080x1350', caption = null, color = 'red' } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  for (let i = 1; i <= count; i += 1) {
    execFileSync(ffmpegStatic, ['-v', 'error', '-f', 'lavfi', '-i', `color=${color}:s=${size}`, '-frames:v', '1', path.join(dir, `${i}.jpg`)]);
  }
  if (caption) fs.writeFileSync(path.join(dir, 'caption.txt'), `\uFEFF${caption}`);
  return dir;
}
const target = { pageId: 'shop', categoryId: 'all' };

test.after(() => stub.close());

test('a folder with a caption joins the queue ready to post', async () => {
  const { added, post } = await importPhotoPost(makePost('001_set', { caption: 'নতুন সেট' }), target);
  assert.equal(added, true);
  assert.equal(post.caption, 'নতুন সেট');
  assert.equal(post.status, 'ready');
  assert.equal(post.serial, 1);
  assert.ok(pendingQueue('shop', 'all').some((v) => v.id === post.id));
});

test('Windows line endings in caption.txt become plain ones', async () => {
  const { post } = await importPhotoPost(makePost('001_crlf', { count: 1, color: 'orange', caption: 'one\r\n\r\ntwo\r\n' }), target);
  assert.equal(post.caption, 'one\n\ntwo');
});

test('the same pictures are refused a second time', async () => {
  const result = await importPhotoPost(makePost('002_copy', { caption: 'again' }), target);
  assert.deepEqual([result.added, result.duplicateOf], [false, '001_set']);
});

test('a picture Instagram would reject makes the post invalid', async () => {
  const { post } = await importPhotoPost(makePost('003_tall', { count: 1, size: '1080x1920', color: 'blue', caption: 'x' }), target);
  assert.equal(post.status, 'invalid');
  assert.match(post.issues[0], /4:5/);
});

test('more than ten pictures is invalid', async () => {
  const { post } = await importPhotoPost(makePost('004_many', { count: 11, color: 'green', caption: 'x' }), target);
  assert.match(post.issues.join(), /11 pictures/);
});

test('posting now sends hidden pictures, then one post holding them in order', async () => {
  const { post } = await importPhotoPost(makePost('005_now', { count: 3, color: 'pink', caption: 'hello' }), target);
  calls.length = 0;
  const result = await uploadOne(post.id, { mode: 'now' });
  const photos = calls.filter((c) => c.path.endsWith('/111/photos'));
  const feed = calls.find((c) => c.path.endsWith('/111/feed'));
  assert.equal(photos.length, 3);
  assert.ok(photos.every((c) => c.raw.includes('name="published"\r\n\r\nfalse')));
  assert.match(feed.params.message, /hello/);
  const ids = [0, 1, 2].map((i) => Number(JSON.parse(feed.params[`attached_media[${i}]`]).media_fbid));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.equal(feed.params.published, undefined);
  assert.equal(result.permalink, 'https://www.facebook.com/1/posts/2');
  assert.equal(getVideo(post.id).status, 'published');
  assert.ok(!liveVideos().some((v) => v.id === post.id));
});

test('a scheduled post carries its time and is not public', async () => {
  const { post } = await importPhotoPost(makePost('006_later', { count: 1, color: 'gray', caption: 'later' }), target);
  const at = Math.floor(Date.now() / 1000) + 86400;
  updateVideo(post.id, { scheduled_at: at });
  calls.length = 0;
  await uploadOne(post.id);
  const { params } = calls.find((c) => c.path.endsWith('/feed'));
  assert.equal(params.published, 'false');
  assert.equal(params.scheduled_publish_time, String(at));
  assert.equal(getVideo(post.id).status, 'posted');
});

test('Instagram gets a carousel built from the Page copies', async () => {
  const { post } = await importPhotoPost(makePost('007_ig', { count: 2, color: 'white', caption: 'ig' }), target);
  calls.length = 0;
  await igUploadOne(post.id);
  const media = calls.filter((c) => c.path.endsWith('/222/media'));
  assert.equal(media.length, 3);
  assert.match(media[0].params.image_url, /^http:\/\/cdn/);
  assert.equal(media[2].params.media_type, 'CAROUSEL');
  assert.equal(media[2].params.children.split(',').length, 2);
  assert.equal(getVideo(post.id).ig_status, 'published');
});

test('one picture on Instagram is a plain photo', async () => {
  const { post } = await importPhotoPost(makePost('008_one', { count: 1, color: 'orange', caption: 'one' }), target);
  calls.length = 0;
  await igUploadOne(post.id);
  const media = calls.filter((c) => c.path.endsWith('/222/media'));
  assert.equal(media.length, 1);
  assert.equal(media[0].params.caption, 'one');
});

test('a refusal from Facebook is recorded on the row', async () => {
  const { post } = await importPhotoPost(makePost('009_bad', { count: 1, color: 'black', caption: 'REFUSE' }), target);
  await assert.rejects(uploadOne(post.id, { mode: 'now' }), /nope/);
  assert.deepEqual([getVideo(post.id).status, getVideo(post.id).attempts], ['failed', 1]);
});

test('names from a browser cannot climb out of the folder', () => {
  assert.equal(safeName('../../etc/passwd'), 'passwd');
  assert.equal(safeName('..\\..\\x.jpg'), 'x.jpg');
  assert.throws(() => safeName('..'));
  assert.throws(() => safeName(''));
});
