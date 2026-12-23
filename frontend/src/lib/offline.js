// Offline storage + the same entry rules the database enforces (IndexedDB, no dependency).
//   tickets : cached ticket list per event, key "eventId|CODE"
//   queue   : scans captured while offline, waiting to be uploaded
//   meta    : sync cursors and the event's rules (days, timezone, ticket types)
//
// Ticket record: { k, e (event), c (code), n (name), t (type), i (ever entered), a (last entry at), b (by),
//                  d (days entered: server + local), pd (days entered LOCALLY and not yet uploaded) }
// `pd` is what protects an offline admission from being overwritten by a manifest refresh before it has synced.

const DB_NAME = 'dan-offline';
let dbPromise = null;

// Same normalisation as the server (backend/src/lib/http.js normalizeCode).
export const normalizeCode = (v) => String(v ?? '').trim().toUpperCase().replace(/^\*+|\*+$/g, '');

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        // v1 stored an older ticket shape without per-day entries: rebuild the cache, keep nothing stale.
        if (db.objectStoreNames.contains('tickets')) db.deleteObjectStore('tickets');
        if (db.objectStoreNames.contains('meta')) db.deleteObjectStore('meta');
        db.createObjectStore('tickets', { keyPath: 'k' }).createIndex('e', 'e');
        db.createObjectStore('meta', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'scanId' }).createIndex('ts', 'ts');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}

const wrapReq = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
const done = (tx) => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });

async function store(name, mode = 'readonly') {
  const db = await open();
  const tx = db.transaction(name, mode);
  return { tx, s: tx.objectStore(name) };
}

export const offlineSupported = () => typeof indexedDB !== 'undefined';
const key = (eventId, code) => `${eventId}|${normalizeCode(code)}`;
const union = (a = [], b = []) => [...new Set([...a, ...b])].sort();

// ── Ticket cache ────────────────────────────────────────────
/** Merge a manifest page into the cache. Locally-admitted (not yet uploaded) days are preserved. */
export async function saveManifest(eventId, rows) {
  if (!rows.length) return;
  const { tx, s } = await store('tickets', 'readwrite');
  for (const r of rows) {
    const k = key(eventId, r.c);
    const existing = await wrapReq(s.get(k));
    const pd = existing?.pd || [];
    s.put({
      k, e: eventId, c: normalizeCode(r.c), n: r.n, t: r.t,
      i: !!r.i || pd.length > 0, a: pd.length ? existing.a : r.a, b: pd.length ? existing.b : r.b,
      d: union(r.d, pd), pd,
      st: r.st || 'active', p: r.p ?? null, src: r.src || 'manual',
    });
  }
  await done(tx);
}

/** A single ticket changed on the server (another gate admitted it): update the cached copy. */
export async function applyLive(eventId, m) {
  const existing = await getTicket(eventId, m.c);
  if (!existing) return false; // not cached yet: the next manifest pull brings it
  await putTicket({
    ...existing, n: m.n ?? existing.n, t: m.t ?? existing.t, i: true,
    a: m.a ?? existing.a, b: m.b ?? existing.b, d: union(existing.d, m.day ? [m.day] : []),
  });
  return true;
}

export async function getTicket(eventId, code) {
  const { s } = await store('tickets');
  return wrapReq(s.get(key(eventId, code)));
}

export async function putTicket(rec) {
  const { tx, s } = await store('tickets', 'readwrite');
  s.put(rec);
  await done(tx);
}

export async function countTickets(eventId) {
  const { s } = await store('tickets');
  return wrapReq(s.index('e').count(eventId));
}

export async function clearEventTickets(eventId) {
  const { tx, s } = await store('tickets', 'readwrite');
  const keys = await wrapReq(s.index('e').getAllKeys(eventId));
  keys.forEach((k) => s.delete(k));
  await done(tx);
}

// ── Pending scan queue ──────────────────────────────────────
export async function enqueue(scan) {
  const { tx, s } = await store('queue', 'readwrite');
  s.put(scan);
  await done(tx);
}

export async function pendingScans(userId, limit = 100) {
  const { s } = await store('queue');
  const all = await wrapReq(s.index('ts').getAll());
  return all.filter((x) => x.userId === userId).slice(0, limit);
}

export async function pendingCount(userId) {
  const { s } = await store('queue');
  const all = await wrapReq(s.getAll());
  return userId ? all.filter((x) => x.userId === userId).length : all.length;
}

export async function ackScans(ids) {
  if (!ids.length) return;
  const { tx, s } = await store('queue', 'readwrite');
  ids.forEach((id) => s.delete(id));
  await done(tx);
}

/** After a scan was uploaded the server is the source of truth for that day: drop the local-only marker. */
export async function settleLocalDay(eventId, code, day) {
  const rec = await getTicket(eventId, code);
  if (!rec?.pd?.includes(day)) return;
  await putTicket({ ...rec, pd: rec.pd.filter((x) => x !== day) });
}

// ── Cursors / rules ─────────────────────────────────────────
export async function getMeta(k) {
  const { s } = await store('meta');
  return (await wrapReq(s.get(k)))?.value ?? null;
}
export async function setMeta(k, value) {
  const { tx, s } = await store('meta', 'readwrite');
  s.put({ key: k, value });
  await done(tx);
}

// On logout: wipe cached attendee data (personal information). Un-uploaded scans stay queued for that user.
export async function clearCache() {
  const t = await store('tickets', 'readwrite');
  t.s.clear();
  await done(t.tx);
  const m = await store('meta', 'readwrite');
  m.s.clear();
  await done(m.tx);
}

// ── Rules engine (mirror of public.checkin_ticket in the database) ─────────
export function dayIn(tz, date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/**
 * Decide a scan locally.
 * Returns { outcome: ok | duplicate | wrong_day | not_found, ...details }. Pure function.
 */
export function decide(rules, rec, now = new Date()) {
  if (!rec) return { outcome: 'not_found' };
  const type = rules.types?.find((t) => t.name.toLowerCase() === String(rec.t || '').toLowerCase());
  const people = rec.p ?? type?.people ?? 1;   // a booking row can override how many people one scan admits
  const mode = type?.mode ?? 'once';
  const day = dayIn(rules.tz, now);
  const base = { ticketCode: rec.c, attendeeName: rec.n, ticketType: rec.t, people, mode, perks: type?.perks || null, day };

  // Cancelled / refunded: never admit (same as the database function)
  if (rec.st === 'void') return { ...base, outcome: 'void' };

  if (rules.days?.length && !rules.days.includes(day)) return { ...base, outcome: 'wrong_day', validDays: rules.days };

  const days = rec.d || [];
  const legacy = rec.i && days.length === 0;           // checked in before per-day entries existed
  const legacyDay = legacy && rec.a ? dayIn(rules.tz, new Date(rec.a)) : null;

  if (mode === 'once') {
    if (days.length || legacy) return { ...base, outcome: 'duplicate', scope: 'ever', checkedInAt: rec.a, checkedInBy: rec.b };
  } else if (days.includes(day) || (legacy && legacyDay === day)) {
    return { ...base, outcome: 'duplicate', scope: 'today', checkedInAt: rec.a, checkedInBy: rec.b };
  }
  return { ...base, outcome: 'ok' };
}
