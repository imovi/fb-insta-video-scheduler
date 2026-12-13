import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createIgPhotoContainer } from '../server/photoPosts.js';

const creds = { igUserId: 'IG', pageId: 'PAGE', token: 'T' };

function setup(t, { failMedia = false } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-'));
  for (const n of ['1.jpg', '2.jpg']) fs.writeFileSync(path.join(folder, n), 'x');
  const calls = { temporary: [], deleted: [], media: [] };
  let n = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'DELETE') { calls.deleted.push(/\/(h\d)\?/.exec(u)[1]); return Response.json({ success: true }); }
    if (u.includes('/PAGE/photos')) { calls.temporary.push(opts.body.get('temporary')); n += 1; return Response.json({ id: `h${n}` }); }
    if (u.includes('/IG/media')) {
      if (failMedia) return Response.json({ error: { message: 'no' } }, { status: 400 });
      calls.media.push(Object.fromEntries(opts.body)); return Response.json({ id: `c${calls.media.length}` });
    }
    if (u.includes('status_code')) return Response.json({ status_code: 'FINISHED' });
    return Response.json({ images: [{ source: 'https://cdn/x.jpg', width: 1080, height: 1350 }] });
  });
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return { folder, calls };
}

test('builds the carousel without the refused temporary flag and removes the hidden pictures', async (t) => {
  const { folder, calls } = setup(t);
  const id = await createIgPhotoContainer(creds, { folder, caption: 'hi' });
  assert.equal(id, 'c3');
  assert.deepEqual(calls.temporary, [null, null]);
  assert.equal(calls.media[2].children, 'c1,c2');
  assert.deepEqual(calls.deleted.sort(), ['h1', 'h2']);
});

test('removes the hidden picture when Instagram refuses the post', async (t) => {
  const { folder, calls } = setup(t, { failMedia: true });
  await assert.rejects(createIgPhotoContainer(creds, { folder, caption: 'hi' }));
  assert.deepEqual(calls.deleted.sort(), ['h1', 'h2']);
});
