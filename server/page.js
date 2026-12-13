import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ASSET = /(href|src)="([\w-]+\.(?:css|js))"/g;

/**
 * index.html with a fingerprint on every stylesheet and script it loads.
 *
 * A CDN in front may tell phones to keep a .js file for hours whatever this
 * server says. After a deploy that left new markup running old code, so each
 * file's address now changes whenever its contents do.
 */
export function versionedPage(webDir) {
  return fs.readFileSync(path.join(webDir, 'index.html'), 'utf8').replace(ASSET, (tag, attr, file) => {
    const full = path.join(webDir, file);
    if (!fs.existsSync(full)) return tag;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').slice(0, 10);
    return `${attr}="${file}?v=${hash}"`;
  });
}
