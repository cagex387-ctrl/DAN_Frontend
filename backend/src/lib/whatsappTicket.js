import { randomInt } from 'node:crypto';

// No 0/O/1/I: easy to misread when a code is typed by hand. Every character is valid in Code 39.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** DAN + 2-digit year + random id, e.g. DAN26-7F3K9L. Stored without the Code 39 start/stop asterisks. */
export function generateTicketCode(now = new Date()) {
  let id = '';
  for (let i = 0; i < 6; i++) id += ALPHABET[randomInt(ALPHABET.length)];
  return `DAN${String(now.getFullYear()).slice(-2)}-${id}`;
}

/** Digits only, in international form without "+". A bare 10-digit number is taken as Indian (91). null when it can't be a phone number. */
export function normalizePhone(input) {
  let d = String(input ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10) d = `91${d}`;
  else if (d.length === 11 && d.startsWith('0')) d = `91${d.slice(1)}`;
  return d.length >= 8 && d.length <= 15 ? d : null;
}
