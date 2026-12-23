// Silver and Gold cards, over HTTP.
//
//   node --test backend/test/club-card-tiers.e2e.mjs      (needs the backend running on TEST_URL)
//
// Three rules, each checked at the door that matters:
//   - a card comes loaded with its tier's amount (club settings), once per tab;
//   - a Silver card never sits at a table - by API refusal, and by database constraint underneath;
//   - only a Gold card takes part in the auction - a seated card without Gold sees nothing of it.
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

test('silver and gold cards', { skip }, async (t) => {
  // Upper case, because card codes are: a code written straight to the database must match the
  // one the API normalises a scan to.
  const tag = randomUUID().slice(0, 8).toUpperCase();
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const hash = await bcrypt.hash(PASS, 10);
  const [club] = await db('POST', '/rest/v1/clubs', { name: `ZZ tiers ${tag}` }, rep);
  const [u] = await db('POST', '/rest/v1/app_users', {
    username: `zztier_${tag}`, password_hash: hash, display_name: 'ZZ tier admin',
    role: 'scanner', roles: ['scanner'], must_change_password: false,
  }, rep);
  await db('POST', '/rest/v1/club_members', [{ user_id: u.id, club_id: club.id, role: 'admin' }]);
  const login = await api(null, 'POST', '/api/auth/login', { username: u.username, password: PASS });
  assert.equal(login.status, 200);
  const T = login.data.token;
  const A = `/api/clubs/${club.id}`;

  try {
    await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: club.id, p_spec: [{ seats: 4, count: 2, prefix: 'G', zone: 'Infiniti lounge' }] });
    const tables = await db('GET', `/rest/v1/club_tables?club_id=eq.${club.id}&select=id,label,bid_token&order=label`);
    const [T1, T2] = tables;

    await t.test('the settings start at Silver 1,000 and Gold 1,500, and can be changed', async () => {
      const s0 = await api(T, 'GET', `${A}/settings`);
      assert.equal(s0.data.settings.silverLoadMinor, 100000);
      assert.equal(s0.data.settings.goldLoadMinor, 150000);
      const s1 = await api(T, 'PATCH', `${A}/settings`, { silverLoadMinor: 120000 });
      assert.equal(s1.status, 200, JSON.stringify(s1.data));
      assert.equal(s1.data.settings.silverLoadMinor, 120000);
      assert.equal(s1.data.settings.goldLoadMinor, 150000, 'the other amount is left alone');
    });

    let silverId;
    await t.test('a Silver bar card comes loaded with the Silver amount - once', async () => {
      const r = await api(T, 'POST', `${A}/cards`, { cardCode: `ZZS-${tag}`, tier: 'silver' });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.card.tier, 'silver');
      assert.equal(r.data.card.balanceMinor, 120000, 'the changed amount applies to new cards');
      silverId = r.data.card.id;
      const again = await api(T, 'POST', `${A}/cards`, { cardCode: `ZZS-${tag}`, tier: 'silver' });
      assert.equal(again.data.card.balanceMinor, 120000, 'scanning it again loads nothing more');
      const ledger = await db('GET', `/rest/v1/club_ledger?card_id=eq.${silverId}&select=kind,method,amount_minor`);
      assert.deepEqual(ledger.map((l) => [l.kind, l.method, l.amount_minor]), [['topup', 'tier', 120000]], 'one top-up, on the statement');
    });

    await t.test('a Silver card can never sit at a table', async () => {
      const seat = await api(T, 'POST', `${A}/tables/${T1.id}/card`, { cardCode: `ZZS-${tag}` });
      assert.equal(seat.status, 409, JSON.stringify(seat.data));
      assert.equal(seat.data.code, 'silver_card');
      const asked = await api(T, 'POST', `${A}/tables/${T1.id}/card`, { cardCode: `ZZN-${tag}`, tier: 'silver' });
      assert.equal(asked.status, 400, 'asking to seat a new card as Silver is refused');
      // And underneath the API, the database itself refuses.
      await assert.rejects(db('PATCH', `/rest/v1/club_cards?id=eq.${silverId}`, { table_id: T1.id }), /silver_no_table|check constraint|"23514"/);
    });

    await t.test('the till upgrades Silver to Gold, and the card then has every Gold perk', async () => {
      // A waiter may not: the upgrade takes money, so it is the till's.
      const wPass = `Zz-${randomUUID().slice(0, 12)}`;
      const [w] = await db('POST', '/rest/v1/app_users', {
        username: `zztierw_${tag}`, password_hash: await bcrypt.hash(wPass, 10), display_name: 'ZZ waiter',
        role: 'scanner', roles: ['scanner'], must_change_password: false,
      }, rep);
      try {
        await db('POST', '/rest/v1/club_members', [{ user_id: w.id, club_id: club.id, role: 'waiter' }]);
        const wl = await api(null, 'POST', '/api/auth/login', { username: w.username, password: wPass });
        const denied = await api(wl.data.token, 'POST', `${A}/cards/${silverId}/upgrade`, {});
        assert.equal(denied.status, 403, 'a waiter cannot upgrade a card');
      } finally {
        await db('DELETE', `/rest/v1/app_users?id=eq.${w.id}`);
      }

      const up = await api(T, 'POST', `${A}/cards/${silverId}/upgrade`, {});
      assert.equal(up.status, 200, JSON.stringify(up.data));
      assert.equal(up.data.card.tier, 'gold');
      assert.equal(up.data.loadedMinor, 30000, 'the difference between the two amounts (150000 - 120000)');
      assert.equal(up.data.card.balanceMinor, 150000, 'ends where a Gold card issued tonight starts');
      const again = await api(T, 'POST', `${A}/cards/${silverId}/upgrade`, {});
      assert.equal(again.data.already, true);
      assert.equal(again.data.card.balanceMinor, 150000, 'a second tap loads nothing');

      // Now it may sit at a table, and seating it loads nothing more.
      const seat = await api(T, 'POST', `${A}/tables/${T1.id}/card`, { cardCode: `ZZS-${tag}` });
      assert.equal(seat.status, 200, JSON.stringify(seat.data));
      assert.equal(seat.data.card.balanceMinor, 150000);
      const s = await api(null, 'POST', '/api/bid/session', { tableToken: T1.bid_token, cardCode: `ZZS-${tag}` });
      assert.equal(s.data.auctionAccess, true, 'and it is in the auction');
      await api(T, 'POST', `${A}/cards/${silverId}/unseat`, {});

      // A comp upgrade changes the tier and moves no money.
      const comp = await api(T, 'POST', `${A}/cards`, { cardCode: `ZZC-${tag}`, tier: 'silver' });
      const free = await api(T, 'POST', `${A}/cards/${comp.data.card.id}/upgrade`, { load: false });
      assert.equal(free.status, 200);
      assert.equal(free.data.card.tier, 'gold');
      assert.equal(free.data.loadedMinor, 0);
      assert.equal(free.data.card.balanceMinor, 120000);
      // The audit write is fire-and-forget, so give it a moment to land.
      let logs = [];
      for (let i = 0; i < 20 && logs.length < 2; i++) {
        logs = await db('GET', `/rest/v1/audit_logs?action=eq.CLUB_CARD_UPGRADE&club_id=eq.${club.id}&select=id`);
        if (logs.length < 2) await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(logs.length, 2, 'each upgrade is in the log, the repeat tap is not');
    });

    let goldCode;
    await t.test('a card seated at a table is Gold, loaded with the Gold amount', async () => {
      goldCode = `ZZG-${tag}`;
      const r = await api(T, 'POST', `${A}/tables/${T1.id}/card`, { cardCode: goldCode, guestName: 'Gold Guest' });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.card.tier, 'gold');
      assert.equal(r.data.card.balanceMinor, 150000);
      const moved = await api(T, 'POST', `${A}/tables/${T2.id}/card`, { cardCode: goldCode, force: true });
      assert.equal(moved.status, 200);
      assert.equal(moved.data.card.balanceMinor, 150000, 'moving tables loads nothing more');
      const toSilver = await api(T, 'PATCH', `${A}/cards/${r.data.card.id}`, { tier: 'silver' });
      assert.equal(toSilver.status, 409, 'a seated card cannot be turned Silver');
    });

    await t.test('only a Gold card takes part in the auction', async () => {
      const gold = await api(null, 'POST', '/api/bid/session', { tableToken: T2.bid_token, cardCode: goldCode });
      assert.equal(gold.status, 200, JSON.stringify(gold.data));
      assert.equal(gold.data.auctionAccess, true);

      // A card seated before tiers existed has none: it may see its bill, never the auction.
      const plain = await db('POST', '/rest/v1/rpc/club_card_assign', {
        p_club: club.id, p_table: T2.id, p_code: `ZZP-${tag}`, p_force: false, p_actor_name: 'zz',
      });
      assert.equal(plain.outcome, 'ok');
      const s = await api(null, 'POST', '/api/bid/session', { tableToken: T2.bid_token, cardCode: `ZZP-${tag}` });
      assert.equal(s.status, 200);
      assert.equal(s.data.auctionAccess, false);
      assert.equal(s.data.lot, null);
      const B = s.data.token;
      const st = await api(B, 'GET', '/api/bid/state');
      assert.equal(st.data.auctionAccess, false);
      assert.equal(st.data.lot, null);
      const place = await api(B, 'POST', '/api/bid/place', { lotId: randomUUID(), amountMinor: 100000, requestId: randomUUID() });
      assert.equal(place.status, 403);
      assert.equal(place.data.code, 'gold_only');
      const live = await api(B, 'GET', '/api/bid/live');
      assert.equal(live.status, 403);
      const bill = await api(B, 'GET', '/api/bid/bill');
      assert.equal(bill.status, 200, 'the bill is still theirs to see');
    });

    await t.test('the guest bill shows the table, and never a card code or a phone', async () => {
      const gold = await api(null, 'POST', '/api/bid/session', { tableToken: T2.bid_token, cardCode: goldCode });
      const bill = await api(gold.data.token, 'GET', '/api/bid/bill');
      assert.equal(bill.status, 200, JSON.stringify(bill.data));
      assert.equal(bill.data.me.balanceMinor, 150000);
      assert.equal(bill.data.table.label, T2.label);
      assert.ok(bill.data.table.guests.some((g) => g.isMe && g.label === 'You'));
      const text = JSON.stringify(bill.data);
      assert.ok(!text.includes(goldCode) && !text.includes(`ZZP-${tag}`), 'no card code');
      assert.equal(bill.data.topups[0].method, 'tier');
    });

    await t.test('a guest session dies when the card is handed to somebody else', async () => {
      const gold = await api(null, 'POST', '/api/bid/session', { tableToken: T2.bid_token, cardCode: goldCode });
      const B = gold.data.token;
      assert.equal((await api(B, 'GET', '/api/bid/bill')).status, 200);
      // The card is closed and reissued: a new tab starts. The old phone's token must stop working.
      const [c] = await db('GET', `/rest/v1/club_cards?club_id=eq.${club.id}&card_code=eq.${goldCode}&select=id,opened_at`);
      await db('PATCH', `/rest/v1/club_cards?id=eq.${c.id}`, { opened_at: new Date(Date.now() + 1000).toISOString() });
      const after = await api(B, 'GET', '/api/bid/bill');
      assert.equal(after.status, 401, 'the previous holder sees nothing of the new night');
      assert.equal((await api(B, 'GET', '/api/bid/state')).status, 401);
      assert.equal((await api(B, 'POST', '/api/bid/place', { lotId: randomUUID(), amountMinor: 100000, requestId: randomUUID() })).status, 401);
      // A staff token is no bidding token, and a forged one is nothing at all.
      assert.equal((await api(T, 'GET', '/api/bid/bill')).status, 401);
      assert.equal((await api('eyJhbGciOiJub25lIn0.eyJraW5kIjoiYmlkIn0.', 'GET', '/api/bid/bill')).status, 401);
    });
  } finally {
    await db('DELETE', `/rest/v1/clubs?id=eq.${club.id}`);
    await db('DELETE', `/rest/v1/app_users?id=eq.${u.id}`);
  }
});
