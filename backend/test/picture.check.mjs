// Lot photographs: only genuine raster pictures get in, and what goes out stays a picture.
//   node test/picture.check.mjs
import assert from 'node:assert/strict';
import { readPicture, sendPicture } from '../src/lib/picture.js';

const url = (type, bytes) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2];
const JPG = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1];
const WEBP = [...Buffer.from('RIFF'), 1, 0, 0, 0, ...Buffer.from('WEBPVP8 ')];
const AVIF = [0, 0, 0, 28, ...Buffer.from('ftypavif'), 0, 0, 0, 0];
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

assert.ok(readPicture(url('image/png', PNG), 1e6), 'a PNG');
assert.ok(readPicture(url('image/jpeg', JPG), 1e6), 'a JPEG');
assert.ok(readPicture(url('image/webp', WEBP), 1e6), 'a WebP');
assert.ok(readPicture(url('image/avif', AVIF), 1e6), 'an AVIF');
assert.equal(readPicture(url('image/svg+xml', SVG), 1e6), null, 'an SVG is a document that runs script');
assert.equal(readPicture(url('image/png', SVG), 1e6), null, 'an SVG that says it is a PNG');
assert.equal(readPicture(url('image/jpeg', PNG), 1e6), null, 'a label that does not match the bytes');
assert.equal(readPicture(url('text/html', Buffer.from('<h1>x</h1>')), 1e6), null, 'not a picture at all');
assert.equal(readPicture(url('image/png', PNG), 10), null, 'over the size limit');
assert.equal(readPicture(`${url('image/png', PNG)}\n<script>`, 1e6), null, 'trailing junk');
assert.equal(readPicture(42, 1e6), null, 'not even a string');

// Going out: the type comes from the short list, never from whatever was stored.
const res = { headers: {}, body: null, set(h) { Object.assign(this.headers, h); }, send(b) { this.body = b; } };
sendPicture(res, url('image/svg+xml', SVG));
assert.equal(res.headers['Content-Type'], 'application/octet-stream', 'a stored SVG is never served as one');
assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
assert.match(res.headers['Content-Security-Policy'], /sandbox/);
sendPicture(res, url('image/webp', WEBP));
assert.equal(res.headers['Content-Type'], 'image/webp');

console.log('picture checks passed');
