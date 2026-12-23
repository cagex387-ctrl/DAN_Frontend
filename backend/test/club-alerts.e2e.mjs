// Do club floor alerts actually reach the right admins?
//
//   node --test backend/test/club-alerts.e2e.mjs      (needs the backend running on TEST_URL)
//
// This exists because a status-code test cannot see this class of bug. The authorization matrix in
// club-authz.e2e.mjs proved every route returns the right 200/403 — and meanwhile club alerts were
// reaching nobody at all, because `emitClubAlert` dropped the clubId its callers passed and the
// stream filter then fell through to the event branch and discarded them for every non-master.
//
// So: subscribe real admins to the real SSE stream, make a card come up short, and assert who
// receives what. Everything it creates is deleted at the end.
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

async function db(method, p, body, extra) {
  const res = await fetch(URL_ + p, {
    method, headers: { ...DBH, ...extra }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : null;
}
const rep = { Prefer: 'return=representation' };

async function login(username, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const d = await res.json();
  assert.ok(d.token, `login failed for ${username}: ${JSON.stringify(d).slice(0, 200)}`);
  return d.token;
}

/**
 * Open the alert stream and collect what arrives. Returns { got, stop } where `got` is the array of
 * parsed alerts, filled as they land. Deliberately a real HTTP subscription rather than a unit test
 * of the filter, because the bug lived in the seam between the emitter and the filter.
 */
async function listen(token) {
  const ctrl = new AbortController();
  const res = await fetch(`${BASE}/api/alerts/stream`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal: ctrl.signal,
  });
  assert.equal(res.status, 200, 'the stream should open for an admin');
  const got = [];
  (async () => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = chunk.match(/^data: (.*)$/m)?.[1];
          if (data) { try { got.push(JSON.parse(data)); } catch { /* heartbeat or partial frame */ } }
        }
      }
    } catch { /* aborted at the end of the test */ }
  })();
  return { got, stop: () => ctrl.abort() };
}

const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));

let reachable;
try { reachable = (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) })).ok; } catch { reachable = false; }
const skip = !URL_ || !KEY ? 'no Supabase credentials in backend/.env'
  : !reachable ? `no backend running on ${BASE}` : false;

test('club alerts reach the right admins', { skip }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const hash = await bcrypt.hash(PASS, 10);

  const [clubA] = await db('POST', '/rest/v1/clubs', { name: `ZZ alerts A ${tag}` }, rep);
  const [clubB] = await db('POST', '/rest/v1/clubs', { name: `ZZ alerts B ${tag}` }, rep);
  const [ev] = await db('POST', '/rest/v1/events', { name: `ZZ alerts ev ${tag}` }, rep);

  const mk = async (key, master = false) => {
    const [u] = await db('POST', '/rest/v1/app_users', {
      username: `zzalert_${key}_${tag}`, password_hash: hash, display_name: `ZZ ${key}`,
      role: 'scanner', roles: ['scanner'], is_master: master, must_change_password: false,
    }, rep);
    return u;
  };

  const adminA = await mk('admina');
  const adminB = await mk('adminb');
  const master = await mk('master', true);
  const eventAdmin = await mk('eventadmin');
  const waiter = await mk('waiter');

  try {
    await db('POST', '/rest/v1/club_members', [
      { user_id: adminA.id, club_id: clubA.id, role: 'admin' },
      { user_id: adminB.id, club_id: clubB.id, role: 'admin' },
      { user_id: waiter.id, club_id: clubA.id, role: 'waiter' },
    ]);
    await db('POST', '/rest/v1/event_members', [{ user_id: eventAdmin.id, event_id: ev.id, role: 'admin' }]);

    // a table, a card with nothing on it, and something to try to serve
    await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: clubA.id, p_spec: [{ seats: 4, count: 1 }] });
    const [tbl] = await db('GET', `/rest/v1/club_tables?club_id=eq.${clubA.id}&select=id&limit=1`);
    const assigned = await db('POST', '/rest/v1/rpc/club_card_assign', {
      p_club: clubA.id, p_table: tbl.id, p_code: `ALERT-${tag}`, p_force: false, p_actor_name: 'setup',
    });
    const CARD = assigned.card.id;
    const [item] = await db('POST', '/rest/v1/club_menu_items',
      [{ club_id: clubA.id, name: `ZZ alert item ${tag}`, price_minor: 90000 }], rep);

    const tokens = {
      adminA: await login(adminA.username, PASS),
      adminB: await login(adminB.username, PASS),
      master: await login(master.username, PASS),
      eventAdmin: await login(eventAdmin.username, PASS),
      waiter: await login(waiter.username, PASS),
    };

    await t.test('a waiter is not admitted to the alert stream', async () => {
      const res = await fetch(`${BASE}/api/alerts/stream`, {
        headers: { authorization: `Bearer ${tokens.waiter}`, accept: 'text/event-stream' },
      });
      assert.equal(res.status, 403, 'alerts are for admins');
      await res.text();
    });

    await t.test('a card that cannot cover the round alerts this club, and only this club', async () => {
      const a = await listen(tokens.adminA);
      const b = await listen(tokens.adminB);
      const m = await listen(tokens.master);
      const e = await listen(tokens.eventAdmin);
      await settle(300);   // let all four subscriptions attach before anything is emitted

      // the waiter tries to serve 900 against an empty card
      const res = await fetch(`${BASE}/api/clubs/${clubA.id}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.waiter}` },
        body: JSON.stringify({ cardId: CARD, items: [{ menuItemId: item.id, qty: 1 }] }),
      });
      assert.equal(res.status, 409, 'the order must be refused');
      const body = await res.json();
      assert.equal(body.code, 'insufficient');

      await settle();
      [a, b, m, e].forEach((x) => x.stop());

      const insufficient = (got) => got.filter((x) => x.action === 'CLUB_INSUFFICIENT');

      // this club's admin must be told — this is the notification the feature exists for
      const mine = insufficient(a.got);
      assert.equal(mine.length, 1, `club A's admin should get exactly one alert, got ${JSON.stringify(a.got)}`);
      assert.equal(mine[0].clubId, clubA.id, 'the alert must carry its clubId so the UI can link to it');
      assert.equal(mine[0].level, 'error');
      assert.equal(mine[0].club.cardCode, `ALERT-${tag}`);
      assert.equal(mine[0].club.shortfallMinor, 90000, 'and the exact shortfall');

      // a master sees everything
      assert.equal(insufficient(m.got).length, 1, 'a master should get it too');

      // and nobody else does
      assert.equal(insufficient(b.got).length, 0, "another club's admin must not see club A's alerts");
      assert.equal(insufficient(e.got).length, 0, 'an event admin must not see club floor alerts');
    });

    await t.test('a low balance after a round alerts the club admin', async () => {
      // top the card up to just over the round, so the order succeeds but leaves it under the warning
      await db('POST', '/rest/v1/rpc/club_topup', {
        p_club: clubA.id, p_card: CARD, p_amount: 95000, p_method: 'cash', p_note: null,
        p_request: randomUUID(), p_actor: null, p_actor_name: 'till',
      });

      const a = await listen(tokens.adminA);
      const b = await listen(tokens.adminB);
      await settle(300);

      const res = await fetch(`${BASE}/api/clubs/${clubA.id}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.waiter}` },
        body: JSON.stringify({ cardId: CARD, items: [{ menuItemId: item.id, qty: 1 }] }),
      });
      assert.equal(res.status, 200, 'the round should now go through');

      await settle();
      a.stop(); b.stop();

      const low = a.got.filter((x) => x.action === 'CLUB_LOW_BALANCE');
      assert.equal(low.length, 1, `expected a low-balance alert, got ${JSON.stringify(a.got)}`);
      assert.equal(low[0].clubId, clubA.id);
      assert.equal(low[0].level, 'warn');
      assert.equal(b.got.filter((x) => x.action === 'CLUB_LOW_BALANCE').length, 0,
        "another club's admin must not see it");
    });
  } finally {
    await db('DELETE', `/rest/v1/app_users?username=like.zzalert_%25_${tag}`);
    for (const c of [clubA, clubB]) await db('DELETE', `/rest/v1/clubs?id=eq.${c.id}`);
    await db('DELETE', `/rest/v1/events?id=eq.${ev.id}`);
  }
});
