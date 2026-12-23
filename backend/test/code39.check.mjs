// Structural check of the ticket image's Code 39 encoder + the backend code/phone helpers. Run: node backend/test/code39.check.mjs
import assert from 'node:assert/strict';
import { code39Units } from '../../frontend/src/lib/ticketImage.js';
import { generateTicketCode, normalizePhone } from '../src/lib/whatsappTicket.js';

// every Code 39 character = 5 bars + 4 spaces, exactly 3 of the 9 elements wide
const u = code39Units('DAN26-7F3K9L');
const chars = 12 + 2;                                   // text + the two * delimiters
assert.equal(u.length, chars * 9 + (chars - 1));        // 9 elements per character + 1 gap between characters
for (let i = 0; i < chars; i++) {
  const el = u.slice(i * 10, i * 10 + 9);
  assert.equal(el.filter((x) => x === 3).length, 3, `character ${i} must have 3 wide elements`);
}
// the first character is the start '*': narrow bar, wide space, narrow bar, narrow space, wide bar, narrow space, wide bar, narrow, narrow
assert.deepEqual(u.slice(0, 9), [1, 3, 1, 1, 3, 1, 3, 1, 1]);
assert.throws(() => code39Units('bad_code'), /Code 39/);

for (let i = 0; i < 2000; i++) assert.match(generateTicketCode(new Date('2026-10-01')), /^DAN26-[A-HJ-NP-Z2-9]{6}$/);

assert.equal(normalizePhone('98765 43210'), '919876543210');
assert.equal(normalizePhone('+91 98765-43210'), '919876543210');
assert.equal(normalizePhone('09876543210'), '919876543210');
assert.equal(normalizePhone('+1 (415) 555-2671'), '14155552671');
assert.equal(normalizePhone('12345'), null);
assert.equal(normalizePhone(''), null);
console.log('code39 / code / phone checks passed');
