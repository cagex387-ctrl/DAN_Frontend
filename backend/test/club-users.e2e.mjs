// End-to-end test for keeping event staff and club staff apart.
//
//   node --test backend/test/club-users.e2e.mjs      (needs the backend running on TEST_URL)
//
// Reads SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY from backend/.env and skips itself without them.
// It creates a scratch event, a scratch club and three scratch accounts, and deletes all of it at
// the end. Real accounts are never touched.
//
// Two things are checked, and the second is the dangerous one:
//
//  1. ?world=events lists only the people who work events, ?world=clubs only the club's staff.
//  2. Saving from one world leaves the other world's roles alone. The API treats an absent key as
//     "no change", so if a one-world screen ever sent an empty list instead of omitting the key, it
//     would silently strip the job somebody does on the other side.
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
    method, headers: { ...DBH, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : null;
}
const rep = { Prefer: 'return=representation' };

/** Call the running API as a signed-in user. */
async function api(token, p, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  return { status: res.status, data };
}

async function login(username, password) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const d = await res.json();
  assert.ok(d.token, `login failed for ${username}: ${JSON.stringify(d).slice(0, 200)}`);
  return d.token;
}

let reachable;
try {
  reachable = (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) })).ok;
} catch { reachable = false; }

const skip = !URL_ || !KEY ? 'no Supabase credentials in backend/.env'
  : !reachable ? `no backend running on ${BASE}` : false;

test('event staff and club staff stay apart', { skip }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const hash = await bcrypt.hash(PASS, 10);

  const [ev] = await db('POST', '/rest/v1/events', { name: `ZZ users e2e ${tag}` }, rep);
  const [cl] = await db('POST', '/rest/v1/clubs', { name: `ZZ users e2e ${tag}` }, rep);

  // Three scratch accounts: the boss who runs both, a gate-only person, a floor-only person.
  const mk = async (suffix) => {
    const [u] = await db('POST', '/rest/v1/app_users', {
      username: `zz_${suffix}_${tag}`, password_hash: hash, display_name: `ZZ ${suffix}`,
      role: 'scanner', roles: ['scanner'],
    }, rep);
    return u;
  };
  const boss = await mk('boss');
  const gate = await mk('gate');
  const floor = await mk('floor');

  try {
    // boss runs the event AND the club; gate only scans; floor only waits tables
    await db('POST', '/rest/v1/event_members', [
      { user_id: boss.id, event_id: ev.id, role: 'admin' },
      { user_id: gate.id, event_id: ev.id, role: 'scanner' },
    ]);
    await db('POST', '/rest/v1/club_members', [
      { user_id: boss.id, club_id: cl.id, role: 'admin' },
      { user_id: floor.id, club_id: cl.id, role: 'waiter' },
    ]);

    const token = await login(boss.username, PASS);

    await t.test('the signed-in user carries both worlds separately', async () => {
      const { data } = await api(token, '/api/auth/me');
      assert.deepEqual(data.user.memberships, [{ eventId: ev.id, role: 'admin' }]);
      assert.deepEqual(data.user.clubMemberships, [{ clubId: cl.id, role: 'admin' }]);
    });

    await t.test('?world=events lists the gate person, not the waiter', async () => {
      const { status, data } = await api(token, '/api/users?world=events&limit=200');
      assert.equal(status, 200);
      const names = data.users.map((u) => u.username);
      assert.ok(names.includes(gate.username), `expected the gate person, got ${names}`);
      assert.ok(!names.includes(floor.username), 'a club-only waiter must not appear in the event list');
    });

    await t.test('?world=clubs lists the waiter, not the gate person', async () => {
      const { status, data } = await api(token, '/api/users?world=clubs&limit=200');
      assert.equal(status, 200);
      const names = data.users.map((u) => u.username);
      assert.ok(names.includes(floor.username), `expected the waiter, got ${names}`);
      assert.ok(!names.includes(gate.username), 'an event-only scanner must not appear in the club list');
    });

    // ── the dangerous one ───────────────────────────────────────────────
    // Give the boss's own deputy a job in both worlds, then save each side on its own.
    const deputy = await mk('deputy');
    await db('POST', '/rest/v1/event_members', [{ user_id: deputy.id, event_id: ev.id, role: 'scanner' }]);
    await db('POST', '/rest/v1/club_members', [{ user_id: deputy.id, club_id: cl.id, role: 'biller' }]);

    await t.test('saving event roles leaves club roles alone', async () => {
      // exactly what the event screen sends for a non-master admin: only `memberships`.
      // isMaster / globalRoles are omitted because the server refuses those keys from anyone
      // but a master, and clubMemberships is omitted so the club side is left untouched.
      const { status } = await api(token, `/api/users/${deputy.id}`, {
        method: 'PATCH',
        body: { memberships: [{ eventId: ev.id, role: 'admin' }] },
      });
      assert.equal(status, 200);
      const rows = await db('GET', `/rest/v1/club_members?user_id=eq.${deputy.id}&select=role`);
      assert.deepEqual(rows.map((r) => r.role), ['biller'], 'the club job must survive an event-side save');
      const ems = await db('GET', `/rest/v1/event_members?user_id=eq.${deputy.id}&select=role`);
      assert.deepEqual(ems.map((r) => r.role), ['admin'], 'and the event role must actually have changed');
    });

    await t.test('saving club roles leaves event roles alone', async () => {
      // exactly what the club screen sends: only `clubMemberships`
      const { status } = await api(token, `/api/users/${deputy.id}`, {
        method: 'PATCH',
        body: { clubMemberships: [{ clubId: cl.id, role: 'waiter' }] },
      });
      assert.equal(status, 200);
      const ems = await db('GET', `/rest/v1/event_members?user_id=eq.${deputy.id}&select=role`);
      assert.deepEqual(ems.map((r) => r.role), ['admin'], 'the event job must survive a club-side save');
      const rows = await db('GET', `/rest/v1/club_members?user_id=eq.${deputy.id}&select=role`);
      assert.deepEqual(rows.map((r) => r.role), ['waiter'], 'and the club role must actually have changed');
    });

    await t.test('a non-master admin may not send isMaster or globalRoles', async () => {
      // This is what the UI used to send unconditionally, and it made every save fail with 403.
      // The editor now omits these keys unless the signed-in person is a master.
      const withMaster = await api(token, `/api/users/${deputy.id}`, {
        method: 'PATCH', body: { isMaster: false, memberships: [{ eventId: ev.id, role: 'admin' }] },
      });
      assert.equal(withMaster.status, 403, 'the server still refuses isMaster from a non-master');
      const withGlobal = await api(token, `/api/users/${deputy.id}`, {
        method: 'PATCH', body: { globalRoles: [], memberships: [{ eventId: ev.id, role: 'admin' }] },
      });
      assert.equal(withGlobal.status, 403, 'the server still refuses globalRoles from a non-master');
    });

    await t.test('a club admin cannot hand out event roles', async () => {
      // the floor person is promoted to club admin but holds nothing on any event
      await db('POST', '/rest/v1/club_members', [{ user_id: floor.id, club_id: cl.id, role: 'admin' }]);
      const floorToken = await login(floor.username, PASS);

      // they can see their own staff
      const mine = await api(floorToken, '/api/users?world=clubs&limit=200');
      assert.equal(mine.status, 200);
      assert.ok(mine.data.users.some((u) => u.username === deputy.username));

      // but granting a role on an event they do not run is refused
      const bad = await api(floorToken, `/api/users/${deputy.id}`, {
        method: 'PATCH', body: { memberships: [{ eventId: ev.id, role: 'admin' }] },
      });
      assert.equal(bad.status, 403, `a club admin must not grant event roles (got ${bad.status})`);

      // and they cannot make anyone a master
      const worse = await api(floorToken, `/api/users/${deputy.id}`, {
        method: 'PATCH', body: { isMaster: true },
      });
      assert.equal(worse.status, 403, 'a club admin must not grant master');
    });

    await t.test('the club list carries its currency for formatting money', async () => {
      const { status, data } = await api(token, '/api/clubs');
      assert.equal(status, 200);
      const mineClub = data.clubs.find((c) => c.id === cl.id);
      assert.ok(mineClub, 'the boss should see their own club');
      assert.equal(mineClub.currency, 'INR', 'currency falls back to INR with no settings row');
      assert.equal(mineClub.canAdmin, true);
    });

    await t.test('the till can read its own counter but not the floor tools', async () => {
      const tillUser = await mk('till');
      await db('POST', '/rest/v1/club_members', [{ user_id: tillUser.id, club_id: cl.id, role: 'till' }]);
      const wToken = await login(tillUser.username, PASS);

      const till = await api(wToken, `/api/clubs/${cl.id}/topups?mine=1`);
      assert.equal(till.status, 200, 'the till must be able to read its own counter');
      assert.deepEqual(till.data.topups, []);
      assert.equal(till.data.totalMinor, 0);

      // ...but not bill, not order, not set the club up
      const bill = await api(wToken, `/api/clubs/${cl.id}/bill`, { method: 'POST', body: { cardCode: 'X' } });
      assert.equal(bill.status, 403, 'the till must not be able to bill');
      const order = await api(wToken, `/api/clubs/${cl.id}/orders`, { method: 'POST', body: { cardCode: 'X', items: [] } });
      assert.equal(order.status, 403, 'the till must not be able to serve');
      const tables = await api(wToken, `/api/clubs/${cl.id}/tables`);
      assert.equal(tables.status, 403, 'the till must not be able to set the club up');

      await db('DELETE', `/rest/v1/app_users?id=eq.${tillUser.id}`);
    });

    await db('DELETE', `/rest/v1/app_users?id=eq.${deputy.id}`);
  } finally {
    for (const u of [boss, gate, floor]) await db('DELETE', `/rest/v1/app_users?id=eq.${u.id}`);
    await db('DELETE', `/rest/v1/app_users?username=like.zz_%25_${tag}`);
    await db('DELETE', `/rest/v1/clubs?id=eq.${cl.id}`);
    await db('DELETE', `/rest/v1/events?id=eq.${ev.id}`);
  }
});
