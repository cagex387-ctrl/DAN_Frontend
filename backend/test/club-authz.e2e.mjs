// Authorization matrix: every club route, hit by every kind of account.
//
//   node --test backend/test/club-authz.e2e.mjs      (needs the backend running on TEST_URL)
//
// Reading a guard in the source proves it was written. This proves it actually runs, for every
// route, against every persona - including the two that matter most and are easiest to get wrong:
//
//   * an EVENT admin, who must be refused everything at a club;
//   * the admin of a DIFFERENT club, who must be refused everything at this one.
//
// "Allowed" here means only "not 403": a permitted call may still fail validation with 400/404/409,
// and asserting the exact status would couple this test to request bodies rather than permissions.
//
// Everything it creates - two clubs, an event, nine accounts - is deleted at the end.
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

async function call(token, method, p, body, { stream = false } = {}) {
  // A server-sent-events route answers with its headers and then holds the connection open on
  // purpose, so reading the body would never return. For those, the status is all this matrix
  // cares about: take it and hang up.
  const ctrl = new AbortController();
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: ctrl.signal,
  });
  if (stream) { ctrl.abort(); return res.status; }
  await res.text();
  return res.status;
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

let reachable = false;
try { reachable = (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) })).ok; } catch { /* down */ }
const skip = !URL_ || !KEY ? 'no Supabase credentials in backend/.env'
  : !reachable ? `no backend running on ${BASE}` : false;

test('club route authorization', { skip }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const hash = await bcrypt.hash(PASS, 10);
  const made = [];

  const [ev] = await db('POST', '/rest/v1/events', { name: `ZZ authz ev ${tag}` }, rep);
  const [clubA] = await db('POST', '/rest/v1/clubs', { name: `ZZ authz A ${tag}` }, rep);
  const [clubB] = await db('POST', '/rest/v1/clubs', { name: `ZZ authz B ${tag}` }, rep);

  const mk = async (key, { master = false } = {}) => {
    const [u] = await db('POST', '/rest/v1/app_users', {
      username: `zzauthz_${key}_${tag}`, password_hash: hash, display_name: `ZZ ${key}`,
      role: 'scanner', roles: ['scanner'], is_master: master, must_change_password: false,
    }, rep);
    made.push(u.id);
    return u;
  };

  try {
    const who = {
      master: await mk('master', { master: true }),
      eventAdmin: await mk('eventadmin'),
      scanner: await mk('scanner'),
      clubAdmin: await mk('clubadmin'),
      till: await mk('till'),
      waiter: await mk('waiter'),
      biller: await mk('biller'),
      viewer: await mk('viewer'),
      auctioneer: await mk('auctioneer'),
      otherClub: await mk('otherclub'),
      nobody: await mk('nobody'),
    };

    await db('POST', '/rest/v1/event_members', [
      { user_id: who.eventAdmin.id, event_id: ev.id, role: 'admin' },
      { user_id: who.scanner.id, event_id: ev.id, role: 'scanner' },
    ]);
    await db('POST', '/rest/v1/club_members', [
      { user_id: who.clubAdmin.id, club_id: clubA.id, role: 'admin' },
      { user_id: who.till.id, club_id: clubA.id, role: 'till' },
      { user_id: who.waiter.id, club_id: clubA.id, role: 'waiter' },
      { user_id: who.biller.id, club_id: clubA.id, role: 'biller' },
      { user_id: who.viewer.id, club_id: clubA.id, role: 'viewer' },
      { user_id: who.auctioneer.id, club_id: clubA.id, role: 'auctioneer' },
      { user_id: who.otherClub.id, club_id: clubB.id, role: 'admin' },
    ]);

    const token = {};
    for (const [k, u] of Object.entries(who)) token[k] = await login(u.username, PASS);

    // a card and a table at club A, so the per-object routes have something real to aim at
    const assign = await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: clubA.id, p_spec: [{ seats: 4, count: 1 }] });
    assert.equal(assign.outcome, 'ok');
    const [tbl] = await db('GET', `/rest/v1/club_tables?club_id=eq.${clubA.id}&select=id&limit=1`);
    const card = await db('POST', '/rest/v1/rpc/club_card_assign', {
      p_club: clubA.id, p_table: tbl.id, p_code: `AUTHZ-${tag}`, p_force: false, p_actor_name: 'setup',
    });
    const CARD = card.card.id;
    const [item] = await db('POST', '/rest/v1/club_menu_items',
      [{ club_id: clubA.id, name: `ZZ item ${tag}`, price_minor: 1000 }], rep);

    // An auction and a lot, so the per-object auction routes aim at something real. Left in
    // 'draft' deliberately: a persona that is refused must be refused by the GATE, and a 403 that
    // only happened because the lot was in the wrong state would prove nothing.
    const [auc] = await db('POST', '/rest/v1/club_auctions',
      [{ club_id: clubA.id, title: `ZZ auction ${tag}` }], rep);
    const AUCTION = auc.id;
    const [lotRow] = await db('POST', '/rest/v1/club_auction_lots',
      [{ auction_id: AUCTION, club_id: clubA.id, position: 1, title: `ZZ lot ${tag}`, start_minor: 100 }], rep);
    const LOT = lotRow.id;

    const A = `/api/clubs/${clubA.id}`;
    const ALL = Object.keys(who);
    const VIEW = ['master', 'clubAdmin', 'till', 'waiter', 'biller', 'viewer'];
    const TOPUP = ['master', 'clubAdmin', 'till'];
    const ORDER = ['master', 'clubAdmin', 'waiter'];
    const BILL = ['master', 'clubAdmin', 'biller'];
    const ADMIN = ['master', 'clubAdmin'];
    // Reading the club's whole record, as opposed to doing a job in it. `viewer` is the read-only
    // role: it must appear in every one of these and in NONE of the write lists above.
    const AUDIT = ['master', 'clubAdmin', 'viewer'];
    // The till screen doubles as "what has been taken tonight", so an auditor reaches it too.
    const TILL_OR_AUDIT = ['master', 'clubAdmin', 'till', 'viewer'];
    // Seating a guest's card is counter work: a table fills up as people arrive, one card each.
    const SEAT = ['master', 'clubAdmin', 'till'];
    // The guest list carries phone numbers, so it goes to the jobs that need them - not a waiter.
    const GUESTS = ['master', 'clubAdmin', 'till', 'biller', 'viewer'];
    // The auction: the screen in the room and any staff phone may WATCH it, but opening and closing
    // a lot decides money in front of a room, so running it is an admin's job.
    // ...or the auctioneer's, hired to do exactly that and nothing else.
    const RUN_AUCTION = ['master', 'clubAdmin', 'auctioneer'];
    const WATCH = [...VIEW, 'auctioneer'];
    // The auction's own figures: an auctioneer reads them, and so does an owner or an accountant.
    const AUCTION_AUDIT = [...AUDIT, 'auctioneer'];
    // Taking the hammer price is counter work, like any other payment - and the auctioneer's too,
    // who has every auction power an admin has. It is auction money; it never touches a bar card.
    const SETTLE = ['master', 'clubAdmin', 'till', 'biller', 'auctioneer'];

    // [label, method, path, body, personas allowed]
    const ROUTES = [
      ['read the floor',      'GET',    `${A}/overview`, null, VIEW],
      ['read the menu',       'GET',    `${A}/menu`, null, VIEW],
      ['look a card up',      'GET',    `${A}/card?code=AUTHZ-${tag}`, null, VIEW],
      ['read card history',   'GET',    `${A}/cards/${CARD}/history`, null, VIEW],
      ['read the order feed', 'GET',    `${A}/orders`, null, VIEW],

      ['read the till',       'GET',    `${A}/topups`, null, TILL_OR_AUDIT],
      ['read the guest list', 'GET',    `${A}/guests`, null, GUESTS],
      ['top a card up',       'POST',   `${A}/topup`, { cardId: CARD, amountMinor: 100 }, TOPUP],

      ['serve items',         'POST',   `${A}/orders`, { cardId: CARD, items: [{ menuItemId: item.id, qty: 1 }] }, ORDER],
      ['cancel items',        'POST',   `${A}/orders/${randomUUID()}/void`, { reason: 'x' }, ORDER],
      ['bill a card',         'POST',   `${A}/bill`, { cardId: CARD }, BILL],
      ['bill a whole table',  'POST',   `${A}/tables/${tbl.id}/bill`, { allocations: [{ cardId: CARD, amountMinor: 100 }] }, BILL],

      ['assign a card',       'POST',   `${A}/tables/${tbl.id}/card`, { cardCode: 'X' }, SEAT],
      ['unseat a card',       'POST',   `${A}/cards/${CARD}/unseat`, {}, SEAT],
      ['edit a card',         'PATCH',  `${A}/cards/${CARD}`, { guestName: 'x' }, SEAT],
      // Same route, different body, different answer: the till may fix a name they mistyped, but
      // withdrawing a card from circulation is an admin's act. The guard for that lives INSIDE the
      // handler, which is exactly the kind of thing a route-level matrix would otherwise miss.
      ['block a card',        'PATCH',  `${A}/cards/${CARD}`, { status: 'blocked' }, ADMIN],
      ['close a card',        'POST',   `${A}/close`, { cardId: CARD }, ADMIN],
      ['correct a balance',   'POST',   `${A}/adjust`, { cardId: CARD, amountMinor: 1, note: 'x' }, ADMIN],
      ['list tables',         'GET',    `${A}/tables`, null, AUDIT],
      ['create a table',      'POST',   `${A}/tables`, { label: `ZZ${tag}`, seats: 4 }, ADMIN],
      ['lay out the floor',   'POST',   `${A}/tables/seed`, { groups: [{ seats: 2, count: 1 }] }, ADMIN],
      ['edit a table',        'PATCH',  `${A}/tables/${tbl.id}`, { seats: 6 }, ADMIN],
      ['delete a table',      'DELETE', `${A}/tables/${randomUUID()}`, null, ADMIN],
      ['add a menu item',     'POST',   `${A}/menu`, { name: `ZZ m ${tag}`, priceMinor: 100 }, ADMIN],
      ['edit a menu item',    'PATCH',  `${A}/menu/${item.id}`, { priceMinor: 200 }, ADMIN],
      ['delete a menu item',  'DELETE', `${A}/menu/${randomUUID()}`, null, ADMIN],
      ['read settings',       'GET',    `${A}/settings`, null, AUDIT],
      // The mirror's health names the service account's address, so it sits with the records rather
      // than with the floor.
      ['read the mirror',     'GET',    `${A}/mirror`, null, AUDIT],
      ['change settings',     'PATCH',  `${A}/settings`, { lowBalanceMinor: 100 }, ADMIN],
      ['read the report',     'GET',    `${A}/report`, null, AUDIT],
      ['export the ledger',   'GET',    `${A}/export/ledger`, null, AUDIT],
      ['export the bills',    'GET',    `${A}/export/bills`, null, AUDIT],

      // The trading night. Reading and closing it is the manager's job, not the floor's - a waiter
      // who could close the night could freeze a z-report over their own unbilled rounds.
      ['list the nights',     'GET',    `${A}/sessions`, null, AUDIT],
      ['open the night',      'POST',   `${A}/sessions/open`, {}, ADMIN],
      ['close a night',       'POST',   `${A}/sessions/${randomUUID()}/close`, {}, ADMIN],
      ['read a z-report',     'GET',    `${A}/sessions/${randomUUID()}/report`, null, AUDIT],

      // The silent auction. Watching is not running.
      ['list auctions',       'GET',    `${A}/auctions`, null, WATCH],
      ['read an auction',     'GET',    `${A}/auctions/${AUCTION}`, null, WATCH],
      ['watch the auction',   'GET',    `${A}/auctions/${AUCTION}/live`, null, WATCH, { stream: true }],
      ['read a lot\'s bids',  'GET',    `${A}/lots/${LOT}/bids`, null, WATCH],
      ['create an auction',   'POST',   `${A}/auctions`, { title: `ZZ a ${tag}` }, RUN_AUCTION],
      ['edit an auction',     'PATCH',  `${A}/auctions/${AUCTION}`, { title: `ZZ b ${tag}` }, RUN_AUCTION],
      ['add a lot',           'POST',   `${A}/auctions/${AUCTION}/lots`, { title: 'ZZ lot', startMinor: 100, incrementMinor: 100 }, RUN_AUCTION],
      ['edit a lot',          'PATCH',  `${A}/lots/${LOT}`, { title: 'ZZ lot 2' }, RUN_AUCTION],
      ['delete a lot',        'DELETE', `${A}/lots/${randomUUID()}`, null, RUN_AUCTION],
      ['open a lot',          'POST',   `${A}/lots/${LOT}/open`, { seconds: 60 }, RUN_AUCTION],
      ['close a lot',         'POST',   `${A}/lots/${LOT}/close`, null, RUN_AUCTION],
      ['retract a bid',       'POST',   `${A}/bids/${randomUUID()}/retract`, { reason: 'x' }, RUN_AUCTION],
      ['list what is owed',   'GET',    `${A}/auction/settlements`, null, SETTLE],
      ['take an auction payment', 'POST', `${A}/auction/settlements/${randomUUID()}/pay`, { method: 'cash' }, SETTLE],
      ['read the auction report', 'GET', `${A}/auction/report`, null, AUCTION_AUDIT],
      ['export the bids',     'GET',    `${A}/auction/export/bids`, null, AUCTION_AUDIT],
      // The table's bidding token is ADMIN, not AUDIT: a read-only viewer may see the whole floor
      // but must not be handed the half of the credential that gets a phone onto the bid page.
      ['read the table QR codes', 'GET', `${A}/table-qr`, null, ADMIN],
      ['rotate a table QR',   'POST',   `${A}/table-qr/${randomUUID()}/rotate`, null, ADMIN],
    ];

    for (const [label, method, p, body, allowed, opts] of ROUTES) {
      await t.test(`${method} ${label}`, async () => {
        for (const persona of ALL) {
          const status = await call(token[persona], method, p, body, opts);
          if (allowed.includes(persona)) {
            assert.notEqual(status, 403, `${persona} should be allowed to ${label} (got 403)`);
          } else {
            assert.equal(status, 403, `${persona} must NOT be able to ${label} (got ${status})`);
          }
        }
        // and never without a token at all
        assert.equal(await call(null, method, p, body), 401, `${label} must require a token`);
      });
    }

    await t.test('the admin of another club is refused everything here', async () => {
      // Called out on its own because it is the one that silently breaks when a guard checks
      // "is an admin somewhere" instead of "is an admin of THIS club".
      for (const [label, method, p, body] of ROUTES) {
        const status = await call(token.otherClub, method, p, body);
        assert.equal(status, 403, `the other club admin must not ${label} at club A (got ${status})`);
      }
    });

    await t.test('an event admin is refused everything at a club', async () => {
      for (const [label, method, p, body] of ROUTES) {
        const status = await call(token.eventAdmin, method, p, body);
        assert.equal(status, 403, `an event admin must not ${label} (got ${status})`);
      }
    });

    await t.test('the clubs collection itself', async () => {
      // anyone signed in may ask which clubs they work at; the answer is filtered, not refused
      for (const persona of ALL) {
        assert.notEqual(await call(token[persona], 'GET', '/api/clubs'), 403, `${persona} may ask for their clubs`);
      }
      assert.equal(await call(null, 'GET', '/api/clubs'), 401);

      // only a master creates a club
      for (const persona of ALL) {
        const create = await call(token[persona], 'POST', '/api/clubs', { name: `ZZ nope ${tag} ${persona}` });
        if (persona === 'master') assert.notEqual(create, 403);
        else assert.equal(create, 403, `${persona} must not create a club`);
      }
      await db('DELETE', `/rest/v1/clubs?name=like.ZZ nope ${tag}%25`);

      // ...and only a master deletes one. Everyone else probes club B, which must survive; the
      // master's probe goes at a disposable club, because deleting B would strip its admin's role
      // and quietly change what the later tests are measuring.
      for (const persona of ALL.filter((x) => x !== 'master')) {
        assert.equal(await call(token[persona], 'DELETE', `/api/clubs/${clubB.id}`), 403, `${persona} must not delete a club`);
      }
      const [spare] = await db('POST', '/rest/v1/clubs', { name: `ZZ spare ${tag}` }, rep);
      assert.notEqual(await call(token.master, 'DELETE', `/api/clubs/${spare.id}`), 403, 'a master may delete a club');
      await db('DELETE', `/rest/v1/clubs?id=eq.${spare.id}`);

      // renaming and reading the staff list belong to that club's admin
      for (const persona of ALL) {
        const rename = await call(token[persona], 'PATCH', `/api/clubs/${clubA.id}`, { venue: 'x' });
        const members = await call(token[persona], 'GET', `/api/clubs/${clubA.id}/members`);
        if (ADMIN.includes(persona)) {
          assert.notEqual(rename, 403, `${persona} may rename their club`);
          assert.notEqual(members, 403, `${persona} may see their staff`);
        } else {
          assert.equal(rename, 403, `${persona} must not rename club A`);
          assert.equal(members, 403, `${persona} must not read club A's staff`);
        }
      }
    });

    await t.test('the accounts screen is for admins of something only', async () => {
      const MANAGERS = ['master', 'eventAdmin', 'clubAdmin', 'otherClub'];
      for (const persona of ALL) {
        const status = await call(token[persona], 'GET', '/api/users');
        if (MANAGERS.includes(persona)) assert.notEqual(status, 403, `${persona} manages people`);
        else assert.equal(status, 403, `${persona} must not list accounts (got ${status})`);
      }
      assert.equal(await call(null, 'GET', '/api/users'), 401);
    });

    await t.test('nothing of another club leaks through a guessed id', async () => {
      // A 403 matrix cannot catch these: the call is allowed, and the question is whether the
      // RESPONSE carries anything from the other club. Club B gets a table, a card with money on
      // it, a menu item and a top-up; club A's admin then aims every per-object route at them.
      await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: clubB.id, p_spec: [{ seats: 4, count: 1 }] });
      const [tblB] = await db('GET', `/rest/v1/club_tables?club_id=eq.${clubB.id}&select=id&limit=1`);
      const cardB = await db('POST', '/rest/v1/rpc/club_card_assign', {
        p_club: clubB.id, p_table: tblB.id, p_code: `SECRET-${tag}`, p_force: false, p_actor_name: 'setup',
      });
      const CARD_B = cardB.card.id;
      const [itemB] = await db('POST', '/rest/v1/club_menu_items',
        [{ club_id: clubB.id, name: `ZZ secret item ${tag}`, price_minor: 5000 }], rep);
      const REQ = randomUUID();
      const up = await db('POST', '/rest/v1/rpc/club_topup', {
        p_club: clubB.id, p_card: CARD_B, p_amount: 777700, p_method: 'cash', p_note: 'secret',
        p_request: REQ, p_actor: null, p_actor_name: 'B till',
      });
      assert.equal(up.outcome, 'ok');

      const body = async (method, p, b) => {
        const res = await fetch(BASE + p, {
          method,
          headers: { ...(b ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${token.clubAdmin}` },
          body: b ? JSON.stringify(b) : undefined,
        });
        return { status: res.status, text: await res.text() };
      };
      const leaks = (text) => text.includes(`SECRET-${tag}`) || text.includes('7777') || text.includes('secret item');

      for (const [label, method, p, b] of [
        ['read the other club card by id', 'GET', `${A}/cards/${CARD_B}/history`, null],
        ['look the other club card up by code', 'GET', `${A}/card?code=SECRET-${tag}`, null],
        ['edit the other club card', 'PATCH', `${A}/cards/${CARD_B}`, { guestName: 'x' }],
        ['top the other club card up', 'POST', `${A}/topup`, { cardId: CARD_B, amountMinor: 1 }],
        ['bill the other club card', 'POST', `${A}/bill`, { cardId: CARD_B }],
        ['close the other club card', 'POST', `${A}/close`, { cardId: CARD_B }],
        ['correct the other club card', 'POST', `${A}/adjust`, { cardId: CARD_B, amountMinor: 1, note: 'x' }],
        ['edit the other club table', 'PATCH', `${A}/tables/${tblB.id}`, { seats: 6 }],
        ['delete the other club table', 'DELETE', `${A}/tables/${tblB.id}`, null],
        ['edit the other club menu item', 'PATCH', `${A}/menu/${itemB.id}`, { priceMinor: 1 }],
        ['delete the other club menu item', 'DELETE', `${A}/menu/${itemB.id}`, null],
        ['serve from the other club menu', 'POST', `${A}/orders`, { cardId: CARD, items: [{ menuItemId: itemB.id, qty: 1 }] }],
      ]) {
        const { status, text } = await body(method, p, b);
        assert.ok(status >= 400, `${label} must fail (got ${status})`);
        assert.ok(!leaks(text), `${label} leaked club the other club data: ${text.slice(0, 200)}`);
      }

      // the idempotency path: presenting the other club request_id must not hand back the other club card
      for (const [label, p, b] of [
        ['top-up', `${A}/topup`, { cardId: CARD, amountMinor: 100, requestId: REQ }],
        ['bill', `${A}/bill`, { cardId: CARD, requestId: REQ }],
        ['close', `${A}/close`, { cardId: CARD, requestId: REQ }],
        ['correction', `${A}/adjust`, { cardId: CARD, amountMinor: 1, note: 'x', requestId: REQ }],
      ]) {
        const { text } = await body('POST', p, b);
        assert.ok(!leaks(text), `the ${label} retry path leaked club the other club card: ${text.slice(0, 250)}`);
      }

      // the other club table and card must still be there afterwards
      const stillB = await db('GET', `/rest/v1/club_cards?club_id=eq.${clubB.id}&select=card_code,loaded_minor`);
      assert.deepEqual(stillB, [{ card_code: `SECRET-${tag}`, loaded_minor: 777700 }], 'club B must be untouched');
    });

    await t.test('a club admin cannot reach event tools, and a scanner cannot reach club tools', async () => {
      // the gate, from a club admin
      for (const [method, p, body] of [
        ['GET', `/api/events/${ev.id}/report`, null],
        ['GET', `/api/events/${ev.id}/tickets`, null],
        ['POST', '/api/checkin', { ticketCode: 'X', eventId: ev.id }],
        ['GET', '/api/conflicts', null],
      ]) {
        assert.equal(await call(token.clubAdmin, method, p, body), 403, `a club admin must not reach ${p}`);
      }
      // the floor, from a scanner
      assert.equal(await call(token.scanner, 'GET', `${A}/overview`, null), 403);
      assert.equal(await call(token.scanner, 'POST', `${A}/topup`, { cardId: CARD, amountMinor: 1 }), 403);
    });
  } finally {
    await db('DELETE', `/rest/v1/app_users?username=like.zzauthz_%25_${tag}`);
    for (const c of [clubA, clubB]) await db('DELETE', `/rest/v1/clubs?id=eq.${c.id}`);
    await db('DELETE', `/rest/v1/events?id=eq.${ev.id}`);
  }
});
