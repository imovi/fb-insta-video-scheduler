import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { versionedPage } from '../server/page.js';

const addressOf = (html, file) => html.match(new RegExp(`"(${file.replace('.', '\\.')}[^"]*)"`))[1];

test('a changed script gets a new address and an unchanged one keeps its own', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<link href="a.css" /><script src="b.js"></script>');
  fs.writeFileSync(path.join(dir, 'a.css'), 'a{}');
  fs.writeFileSync(path.join(dir, 'b.js'), '1');
  const before = versionedPage(dir);
  fs.writeFileSync(path.join(dir, 'b.js'), '2');
  const after = versionedPage(dir);
  assert.match(addressOf(before, 'b.js'), /^b\.js\?v=\w{10}$/);
  assert.notEqual(addressOf(before, 'b.js'), addressOf(after, 'b.js'));
  assert.equal(addressOf(before, 'a.css'), addressOf(after, 'a.css'));
});

test('every script and stylesheet of the real page is fingerprinted', () => {
  const html = versionedPage(path.join(import.meta.dirname, '..', 'web'));
  const bare = [...html.matchAll(/(?:href|src)="([^"]+\.(?:css|js))"/g)].map((m) => m[1]);
  assert.deepEqual(bare, []);
});
