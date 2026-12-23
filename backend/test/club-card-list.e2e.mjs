// The club's card list over HTTP: the only QR codes a club accepts.
//
//   node --test backend/test/club-card-list.e2e.mjs      (needs the backend running on TEST_URL)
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


// The card list needs migration 20261230000000_club_card_list; until it is pushed this says so.
let listReady = false;
if (!skip) { try { await db('GET', '/rest/v1/club_card_list?select=id&limit=1'); listReady = true; } catch { /* not migrated */ } }

test('the club card list', { skip: skip || (!listReady && 'club_card_list migration not pushed yet') }, async (t) => {
  const tag = randomUUID().slice(0, 8).toUpperCase();
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const [club] = await db('POST', '/rest/v1/clubs', { name: `ZZ card list ${tag}` }, rep);
  const users = [];
  const member = async (role) => {
    const [u] = await db('POST', '/rest/v1/app_users', {
      username: `zzlist_${role}_${tag}`.toLowerCase(), password_hash: await bcrypt.hash(PASS, 10), display_name: `ZZ ${role}`,
      role: 'scanner', roles: ['scanner'], must_change_password: false,
    }, rep);
    users.push(u.id);
    await db('POST', '/rest/v1/club_members', [{ user_id: u.id, club_id: club.id, role }]);
    return (await api(null, 'POST', '/api/auth/login', { username: u.username, password: PASS })).data.token;
  };
  const ADMIN = await member('admin');
  const TILL = await member('till');
  const VIEWER = await member('viewer');
  const A = `/api/clubs/${club.id}`;
  const C = (n) => `ZZL-${tag}-${n}`;

  try {
    await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: club.id, p_spec: [{ seats: 4, count: 1, prefix: 'L', zone: 'Infiniti lounge' }] });
    const [table] = await db('GET', `/rest/v1/club_tables?club_id=eq.${club.id}&select=id,bid_token`);

    await t.test('protection cannot be switched on with an empty list', async () => {
      const r = await api(ADMIN, 'PATCH', `${A}/settings`, { listedCardsOnly: true });
      assert.equal(r.status, 409, 'an empty list would refuse every card');
    });

    await t.test('a preview counts and changes nothing; then the add lands', async () => {
      const codes = [C(1), C(2), C(2), ` ${C(3).toLowerCase()} `, '', 'not a code!', C(4)];
      const dry = await api(ADMIN, 'POST', `${A}/card-list`, { codes, dryRun: true });
      assert.equal(dry.status, 200, JSON.stringify(dry.data));
      assert.equal(dry.data.new, 4, 'four distinct, valid codes (case and spaces tidied)');
      assert.equal(dry.data.duplicates, 1);
      assert.equal(dry.data.invalidCount, 1);
      assert.equal(dry.data.added, 0);
      assert.equal((await api(ADMIN, 'GET', `${A}/card-list`)).data.total, 0, 'a preview writes nothing');

      const add = await api(ADMIN, 'POST', `${A}/card-list`, { codes });
      assert.equal(add.data.added, 4);
      const again = await api(ADMIN, 'POST', `${A}/card-list`, { codes: [C(1), C(5)] });
      assert.equal(again.data.added, 1, 'only the new one');
      assert.equal(again.data.already, 1);
      const list = await api(VIEWER, 'GET', `${A}/card-list?q=${encodeURIComponent(C(3))}`);
      assert.equal(list.status, 200, 'a viewer may read the list');
      assert.equal(list.data.total, 5);
      assert.deepEqual(list.data.codes.map((c) => c.code), [C(3)]);
    });

    await t.test('only an admin may change the list', async () => {
      assert.equal((await api(TILL, 'POST', `${A}/card-list`, { codes: [C(9)] })).status, 403);
      assert.equal((await api(VIEWER, 'POST', `${A}/card-list`, { codes: [C(9)] })).status, 403);
      assert.equal((await api(TILL, 'GET', `${A}/card-list`)).status, 403, 'the till does not need the list');
      assert.equal((await api(VIEWER, 'POST', `${A}/card-list/remove`, { all: true })).status, 403);
      assert.equal((await api(TILL, 'PATCH', `${A}/settings`, { listedCardsOnly: false })).status, 403);
    });

    await t.test('with protection on, an unlisted card is refused everywhere a card is made', async () => {
      // A card made before protection keeps working afterwards.
      const before = await api(TILL, 'POST', `${A}/cards`, { cardCode: `ZZOLD-${tag}`, tier: 'silver' });
      assert.equal(before.status, 201);

      const on = await api(ADMIN, 'PATCH', `${A}/settings`, { listedCardsOnly: true });
      assert.equal(on.status, 200, JSON.stringify(on.data));
      assert.equal(on.data.settings.listedCardsOnly, true);

      const bar = await api(TILL, 'POST', `${A}/cards`, { cardCode: `ZZFAKE-${tag}`, tier: 'silver' });
      assert.equal(bar.status, 409);
      assert.equal(bar.data.code, 'card_not_listed');
      const seat = await api(TILL, 'POST', `${A}/tables/${table.id}/card`, { cardCode: `ZZFAKE-${tag}` });
      assert.equal(seat.status, 409);
      assert.equal(seat.data.code, 'card_not_listed');
      // And underneath the API: the database refuses to create it by any route.
      await assert.rejects(db('POST', '/rest/v1/club_cards', { club_id: club.id, card_code: `ZZFAKE-${tag}` }), /card_not_listed/);

      const ok = await api(TILL, 'POST', `${A}/tables/${table.id}/card`, { cardCode: C(1) });
      assert.equal(ok.status, 200, 'a listed card is seated as usual');
      const old = await api(TILL, 'POST', `${A}/cards`, { cardCode: `ZZOLD-${tag}` });
      assert.equal(old.status, 200, 'a card that existed before protection still works');

      const list = await api(ADMIN, 'GET', `${A}/card-list?q=${encodeURIComponent(C(1))}`);
      assert.equal(list.data.codes[0].card.status, 'active', 'the list shows the code is in use');
    });

    await t.test('the list cannot be cleared while protection is on; removing a code leaves its card alone', async () => {
      assert.equal((await api(ADMIN, 'POST', `${A}/card-list/remove`, { all: true })).status, 409);
      const rm = await api(ADMIN, 'POST', `${A}/card-list/remove`, { codes: [C(1)] });
      assert.equal(rm.data.removed, 1);
      const still = await api(TILL, 'POST', `${A}/tables/${table.id}/card`, { cardCode: C(1) });
      assert.equal(still.status, 200, 'the card in use keeps working');

      const csv = await fetch(`${BASE}${A}/card-list/export`, { headers: { authorization: `Bearer ${ADMIN}` } });
      assert.equal(csv.status, 200);
      const text = await csv.text();
      assert.match(text, /card_code,in_use/);
      assert.ok(!text.includes(C(1)) && text.includes(C(2)));

      await api(ADMIN, 'PATCH', `${A}/settings`, { listedCardsOnly: false });
      const cleared = await api(ADMIN, 'POST', `${A}/card-list/remove`, { all: true });
      assert.equal(cleared.data.removed, 4);
      assert.equal((await api(TILL, 'POST', `${A}/cards`, { cardCode: `ZZFREE-${tag}` })).status, 201, 'protection off: any card again');
    });
  } finally {
    await db('DELETE', `/rest/v1/clubs?id=eq.${club.id}`);
    for (const id of users) await db('DELETE', `/rest/v1/app_users?id=eq.${id}`);
  }
});
