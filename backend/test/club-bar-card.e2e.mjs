// A bar card: the standing audience's (silver) card, which never sits at a table.
//
//   node --test backend/test/club-bar-card.e2e.mjs      (needs the backend running on TEST_URL)
//
// Seating was once the only way a card got registered, so a guest who never sat down could not be
// topped up or served. This walks the whole of that guest's night over HTTP: the till registers the
// card and puts money on it, the bar orders on it and bills it - with no table anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';

const envPath = path.join(import.meta.dirname, '..', '.env');
const env = Object.fromEntries(
  (fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '')
    .split('\n').map((l) => l.trim().match(/^([A-Z_]+)=(.*)$/)).filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
);
const URL_ = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
const BASE = process.env.TEST_URL || `http://127.0.0.1:${env.PORT || 3001}`;
const DBH = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const rep = { Prefer: 'return=representation' };

async function db(method, p, body, extra) {
  const res = await fetch(URL_ + p, {
    method, headers: { ...DBH, ...extra }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : null;
}

async function api(token, method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, data };
}

let reachable = false;
try { reachable = (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) })).ok; } catch { /* down */ }
const skip = !URL_ || !KEY ? 'no Supabase credentials in backend/.env'
  : !reachable ? `no backend running on ${BASE}` : false;

test('a bar card, from the till to the bill', { skip }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const hash = await bcrypt.hash(PASS, 10);

  const [club] = await db('POST', '/rest/v1/clubs', { name: `ZZ bar card ${tag}` }, rep);
  const users = [];
  const member = async (role) => {
    const [u] = await db('POST', '/rest/v1/app_users', {
      username: `zzbar_${role}_${tag}`, password_hash: hash, display_name: `ZZ ${role}`,
      role: 'scanner', roles: ['scanner'], must_change_password: false,
    }, rep);
    users.push(u.id);
    await db('POST', '/rest/v1/club_members', [{ user_id: u.id, club_id: club.id, role }]);
    const login = await api(null, 'POST', '/api/auth/login', { username: u.username, password: PASS });
    assert.equal(login.status, 200, `the ${role} can sign in`);
    return login.data.token;
  };

  try {
    const TILL = await member('till');
    const WAITER = await member('waiter');
    const BILLER = await member('biller');
    const A = `/api/clubs/${club.id}`;
    const CODE = `ZZB-${tag}`;
    let cardId;

    await t.test('an unknown card is not registered until someone registers it', async () => {
      const r = await api(TILL, 'GET', `${A}/card?code=${CODE}`);
      assert.equal(r.status, 404);
    });

    await t.test('the bar cannot register a card - only whoever takes the money can', async () => {
      const r = await api(WAITER, 'POST', `${A}/cards`, { cardCode: CODE });
      assert.equal(r.status, 403);
    });

    await t.test('the till registers it with no table', async () => {
      const r = await api(TILL, 'POST', `${A}/cards`, { cardCode: CODE, guestName: 'Standing Guest' });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.created, true);
      assert.equal(r.data.card.tableId ?? null, null, 'a bar card sits at no table');
      assert.equal(r.data.card.guestName, 'Standing Guest');
      cardId = r.data.card.id;
    });

    await t.test('scanning it again finds the same card rather than making a second', async () => {
      const r = await api(TILL, 'POST', `${A}/cards`, { cardCode: CODE });
      assert.equal(r.status, 200);
      assert.equal(r.data.created, false);
      assert.equal(r.data.card.id, cardId);
      const found = await api(WAITER, 'GET', `${A}/card?code=${CODE}`);
      assert.equal(found.status, 200);
      assert.equal(found.data.card.id, cardId);
    });

    await t.test('the till tops it up', async () => {
      const r = await api(TILL, 'POST', `${A}/topup`, { cardId, amountMinor: 200000, method: 'cash', requestId: randomUUID() });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.card.balanceMinor, 200000);
    });

    await t.test('the bar serves on it and bills it, all without a table', async () => {
      const order = await api(WAITER, 'POST', `${A}/orders`, {
        cardId, items: [{ name: 'ZZ lager', unitPriceMinor: 45000, qty: 2 }], requestId: randomUUID(),
      });
      assert.equal(order.status, 200, JSON.stringify(order.data));
      assert.equal(order.data.card.availableMinor, 200000 - 90000, 'the round is held against the card');

      const bill = await api(BILLER, 'POST', `${A}/bill`, { cardId, requestId: randomUUID() });
      assert.equal(bill.status, 200, JSON.stringify(bill.data));
      assert.equal(bill.data.card.balanceMinor, 200000 - 90000, 'billing takes the round off the card');
    });
  } finally {
    await db('DELETE', `/rest/v1/clubs?id=eq.${club.id}`);
    for (const id of users) await db('DELETE', `/rest/v1/app_users?id=eq.${id}`);
  }
});
