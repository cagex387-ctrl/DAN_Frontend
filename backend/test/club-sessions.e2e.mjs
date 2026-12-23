// The trading night, against the database.
//
//   node --test backend/test/club-sessions.e2e.mjs
//
// Everything happens inside a throwaway CLUB that is deleted at the end, so a real venue's data is
// never touched. Skips itself when backend/.env has no credentials.
//
// What this is really testing is one claim: that "tonight" now means tonight. Before sessions, the
// floor's headline figure summed each open card's lifetime totals, so it FELL as tabs were closed -
// the number went down as the night went well. The assertion that catches that is
// "closing a tab does not change tonight's takings", and it is the reason this file exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const envPath = path.join(import.meta.dirname, '..', '.env');
const env = Object.fromEntries(
  (fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '')
    .split('\n').map((l) => l.trim().match(/^([A-Z_]+)=(.*)$/)).filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
);
const URL_ = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
const H = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

async function call(method, p, body, extra) {
  const res = await fetch(URL_ + p, {
    method, headers: { ...H, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : null;
}
const rpc = (name, args) => call('POST', `/rest/v1/rpc/${name}`, args);
const rep = { Prefer: 'return=representation' };
const R = (rupees) => rupees * 100;

/**
 * The business date the server should be computing, worked out independently here rather than read
 * back from the server - a test that asks the code under test what the answer is proves nothing.
 */
function expectedBusinessDate(at, timeZone, cutoverHour) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(at).reduce((o, p) => ({ ...o, [p.type]: p.value }), {});
  // Local wall clock as a UTC instant, shifted back by the cutover, then read as a date.
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24);
  return new Date(local - cutoverHour * 3600_000).toISOString().slice(0, 10);
}

test('club trading nights', { skip: !URL_ || !KEY ? 'no Supabase credentials in backend/.env' : false }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const [cl] = await call('POST', '/rest/v1/clubs', { name: `ZZ sessions e2e ${tag}` }, rep);
  const CLUB = cl.id;
  let CARD;
  let ITEM;
  let SESSION;

  try {
    await t.test('a club gets a venue timezone and a cutover hour', async () => {
      assert.equal(cl.timezone, 'Asia/Kolkata', 'the default is the venue, not the server');
      assert.equal(cl.day_cutover_hour, 6, 'a club night belongs to the day it started on');
    });

    await t.test('the business date is the local date, shifted back by the cutover', async () => {
      // 22:00 IST on the 10th is still the 10th; 02:00 IST on the 11th is ALSO the 10th, which is
      // the whole point - a club's night does not end because the calendar flipped.
      const evening = await rpc('club_business_date_at', { p_club: CLUB, p_ts: '2026-07-10T16:30:00Z' }); // 22:00 IST
      const smallHours = await rpc('club_business_date_at', { p_club: CLUB, p_ts: '2026-07-10T20:30:00Z' }); // 02:00 IST 11th
      const afterCutover = await rpc('club_business_date_at', { p_club: CLUB, p_ts: '2026-07-11T01:30:00Z' }); // 07:00 IST 11th
      assert.equal(evening, '2026-07-10');
      assert.equal(smallHours, '2026-07-10', '02:00 belongs to the night before');
      assert.equal(afterCutover, '2026-07-11', 'after the cutover it is a new night');

      // and it tracks the club's own settings, not a constant
      await call('PATCH', `/rest/v1/clubs?id=eq.${CLUB}`, { timezone: 'UTC', day_cutover_hour: 0 });
      assert.equal(await rpc('club_business_date_at', { p_club: CLUB, p_ts: '2026-07-10T20:30:00Z' }), '2026-07-10');
      await call('PATCH', `/rest/v1/clubs?id=eq.${CLUB}`, { timezone: 'Asia/Kolkata', day_cutover_hour: 6 });

      // today, worked out here rather than asked of the server
      assert.equal(await rpc('club_business_date', { p_club: CLUB }),
        expectedBusinessDate(new Date(), 'Asia/Kolkata', 6));
    });

    await t.test('nothing has happened yet, and the floor says so without opening a night', async () => {
      const ov = await rpc('club_overview', { p_club: CLUB });
      assert.equal(ov.session, null, 'a poll of the floor must never open a night as a side effect');
      assert.equal(ov.tonight.loadedMinor, 0);
      assert.equal(ov.tonight.billedMinor, 0);
      assert.equal(ov.tonight.bills, 0);
      assert.equal(ov.businessDate, expectedBusinessDate(new Date(), 'Asia/Kolkata', 6),
        'the date is known before any money moves');
      const rows = await call('GET', `/rest/v1/club_sessions?club_id=eq.${CLUB}&select=id`);
      assert.equal(rows.length, 0, 'and no session row was created by reading');
    });

    await t.test('the first movement of money opens the night by itself', async () => {
      await rpc('club_tables_seed', { p_club: CLUB, p_spec: [{ seats: 4, count: 2 }] });
      const [tbl] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id&order=sort&limit=1`);
      const assigned = await rpc('club_card_assign', {
        p_club: CLUB, p_table: tbl.id, p_code: `SESS-${tag}`, p_force: false, p_actor_name: 'admin',
      });
      assert.equal(assigned.outcome, 'ok');
      CARD = assigned.card.id;
      [ITEM] = await call('POST', '/rest/v1/club_menu_items',
        [{ club_id: CLUB, name: `ZZ session item ${tag}`, price_minor: R(300) }], rep);

      const top = await rpc('club_topup', {
        p_club: CLUB, p_card: CARD, p_amount: R(2000), p_method: 'cash', p_note: null,
        p_request: randomUUID(), p_actor: null, p_actor_name: 'till',
      });
      assert.equal(top.outcome, 'ok');

      const rows = await call('GET', `/rest/v1/club_sessions?club_id=eq.${CLUB}&select=id,business_date,seq,status`);
      assert.equal(rows.length, 1, 'exactly one night was opened');
      assert.equal(rows[0].status, 'open');
      assert.equal(rows[0].seq, 1);
      assert.equal(rows[0].business_date, expectedBusinessDate(new Date(), 'Asia/Kolkata', 6));
      SESSION = rows[0].id;

      const [led] = await call('GET', `/rest/v1/club_ledger?card_id=eq.${CARD}&select=session_id,kind`);
      assert.equal(led.session_id, SESSION, 'and the top-up is filed under it');
    });

    await t.test("the floor's tonight figures are the session's, not the cards'", async () => {
      await rpc('club_order_add', {
        p_club: CLUB, p_card: CARD, p_items: [{ menuItemId: ITEM.id, qty: 2 }], p_note: null,
        p_force: false, p_request: randomUUID(), p_actor: null, p_actor_name: 'waiter',
      });
      const bill = await rpc('club_bill', {
        p_club: CLUB, p_card: CARD, p_orders: null, p_note: null, p_force: false,
        p_request: randomUUID(), p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(bill.outcome, 'ok');

      const ov = await rpc('club_overview', { p_club: CLUB });
      assert.equal(ov.session.id, SESSION);
      assert.equal(ov.tonight.loadedMinor, R(2000));
      assert.equal(ov.tonight.billedMinor, R(600), '2 at 300');
      assert.equal(ov.tonight.bills, 1);
      assert.equal(ov.tonight.tabsOpened, 1);

      // the order and the bill went into the same night as the top-up
      const [ord] = await call('GET', `/rest/v1/club_orders?card_id=eq.${CARD}&select=session_id`);
      const [bl] = await call('GET', `/rest/v1/club_bills?card_id=eq.${CARD}&select=session_id`);
      assert.equal(ord.session_id, SESSION);
      assert.equal(bl.session_id, SESSION);
    });

    await t.test('closing a tab does not change tonight — the bug sessions exist to fix', async () => {
      const before = (await rpc('club_overview', { p_club: CLUB })).tonight;

      const closed = await rpc('club_card_close', {
        p_club: CLUB, p_card: CARD, p_note: 'guest left', p_request: randomUUID(),
        p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(closed.outcome, 'ok', `close should succeed: ${JSON.stringify(closed)}`);

      const after = (await rpc('club_overview', { p_club: CLUB })).tonight;
      assert.equal(after.loadedMinor, before.loadedMinor,
        'the old figure fell when a tab closed; the session figure must not');
      assert.equal(after.billedMinor, before.billedMinor);
      assert.equal(after.bills, before.bills);
      assert.equal(after.refundedMinor, R(1400), 'the refund of what was left is the night\'s too');

      // meanwhile the floor's own totals SHOULD drop - they describe the room right now
      const t2 = (await rpc('club_overview', { p_club: CLUB })).totals;
      assert.equal(t2.balanceMinor, 0, 'the card is off the table, so nothing is on the floor');
    });

    await t.test('the report can be asked for one night or for every night', async () => {
      const one = await rpc('club_report', { p_club: CLUB, p_session: SESSION });
      const all = await rpc('club_report', { p_club: CLUB });
      assert.equal(one.sessionId, SESSION);
      assert.equal(all.sessionId, null);
      assert.equal(one.loadedMinor, R(2000));
      assert.equal(one.billedMinor, R(600));
      assert.equal(all.loadedMinor, R(2000), 'one night so far, so the two agree');
      assert.deepEqual(one.topItems.map((i) => i.qty), [2]);

      // a night that is not this club's returns nothing rather than another club's figures
      const [other] = await call('POST', '/rest/v1/clubs', { name: `ZZ sessions foreign ${tag}` }, rep);
      try {
        const leak = await rpc('club_report', { p_club: other.id, p_session: SESSION });
        assert.equal(leak.loadedMinor, 0, "a foreign club must not read this night's money");
        assert.equal((await rpc('club_session_report', { p_club: other.id, p_session: SESSION })).outcome, 'not_found');
      } finally {
        await call('DELETE', `/rest/v1/clubs?id=eq.${other.id}`);
      }
    });

    await t.test('an unsettled night is not closed by accident', async () => {
      // put a card back into play, holding value and with a round unbilled
      const [tbl] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id&order=sort&limit=1`);
      const a = await rpc('club_card_assign', {
        p_club: CLUB, p_table: tbl.id, p_code: `SESS-${tag}`, p_force: true, p_actor_name: 'admin',
      });
      assert.equal(a.outcome, 'ok');
      const card2 = a.card.id;
      await rpc('club_topup', {
        p_club: CLUB, p_card: card2, p_amount: R(1000), p_method: 'cash', p_note: null,
        p_request: randomUUID(), p_actor: null, p_actor_name: 'till',
      });
      await rpc('club_order_add', {
        p_club: CLUB, p_card: card2, p_items: [{ menuItemId: ITEM.id, qty: 1 }], p_note: null,
        p_force: false, p_request: randomUUID(), p_actor: null, p_actor_name: 'waiter',
      });

      const refused = await rpc('club_session_close', {
        p_club: CLUB, p_session: SESSION, p_force: false,
        p_actor: null, p_actor_name: 'manager', p_note: null,
      });
      assert.equal(refused.outcome, 'unsettled');
      assert.equal(refused.openOrders, 1, 'it says exactly what is outstanding');
      assert.equal(refused.cards, 1);
      assert.equal(refused.balanceMinor, R(1000));
      assert.equal(refused.heldMinor, R(300));

      const still = await call('GET', `/rest/v1/club_sessions?id=eq.${SESSION}&select=status`);
      assert.equal(still[0].status, 'open', 'and the night is still open');
    });

    await t.test('closing freezes the z-report', async () => {
      const live = await rpc('club_session_report', { p_club: CLUB, p_session: SESSION });
      assert.equal(live.session.status, 'open');
      assert.equal(live.session.frozen, false, 'an open night is computed, not frozen');
      assert.equal(live.tabsOpened, 1, 'the card was reused, so it is still one tab tonight');

      const done = await rpc('club_session_close', {
        p_club: CLUB, p_session: SESSION, p_force: true,
        p_actor: null, p_actor_name: 'manager', p_note: 'closed over an open round',
      });
      assert.equal(done.outcome, 'ok');
      const z = done.report;
      assert.equal(z.session.status, 'closed');
      assert.equal(z.session.frozen, true);
      assert.equal(z.session.closedByName, 'manager');
      assert.equal(z.loadedMinor, R(3000), '2000 then 1000');
      assert.equal(z.billedMinor, R(600));
      assert.equal(z.closedUnsettled, true, 'and it records that it was closed over an open round');
      assert.equal(z.unsettledOpenOrders, 1);

      // closing twice is not an error that loses the report
      const again = await rpc('club_session_close', {
        p_club: CLUB, p_session: SESSION, p_force: true,
        p_actor: null, p_actor_name: 'manager', p_note: null,
      });
      assert.equal(again.outcome, 'already_closed');
    });

    await t.test('a closed night cannot be rewritten by what happens afterwards', async () => {
      const frozen = await rpc('club_session_report', { p_club: CLUB, p_session: SESSION });

      // more money moves after the night was signed off
      const [card2] = await call('GET', `/rest/v1/club_cards?club_id=eq.${CLUB}&status=eq.active&select=id&limit=1`);
      await rpc('club_topup', {
        p_club: CLUB, p_card: card2.id, p_amount: R(500), p_method: 'upi', p_note: 'late',
        p_request: randomUUID(), p_actor: null, p_actor_name: 'till',
      });

      const after = await rpc('club_session_report', { p_club: CLUB, p_session: SESSION });
      assert.equal(after.loadedMinor, frozen.loadedMinor,
        'the frozen z-report must not follow a correction made later');

      // it landed in a NEW night on the same date instead, so nothing is lost
      const rows = await call('GET', `/rest/v1/club_sessions?club_id=eq.${CLUB}&select=id,seq,status,business_date&order=seq`);
      assert.equal(rows.length, 2, 'a second session opened for the same business date');
      assert.equal(rows[1].seq, 2);
      assert.equal(rows[1].status, 'open');
      assert.equal(rows[1].business_date, rows[0].business_date);

      const second = await rpc('club_report', { p_club: CLUB, p_session: rows[1].id });
      assert.equal(second.loadedMinor, R(500), 'the late top-up is in the night that was open at the time');
      assert.equal((await rpc('club_report', { p_club: CLUB })).loadedMinor, R(3500), 'and all-time still adds up');
    });

    await t.test('an older night is filed under its own date, not tonight', async () => {
      // A row inserted with a historical timestamp - a backfill, or a hand correction - is filed by
      // when it happened. The trigger reads created_at, which already carries its default.
      const [card2] = await call('GET', `/rest/v1/club_cards?club_id=eq.${CLUB}&status=eq.active&select=id&limit=1`);
      await call('POST', '/rest/v1/club_ledger', [{
        club_id: CLUB, card_id: card2.id, kind: 'adjust', amount_minor: R(100),
        balance_after_minor: R(100), available_after_minor: R(100),
        actor_name: 'backdated', created_at: '2026-07-10T16:30:00Z',   // 22:00 IST on the 10th
      }]);
      const rows = await call('GET', `/rest/v1/club_sessions?club_id=eq.${CLUB}&business_date=eq.2026-07-10&select=id,seq,status`);
      assert.equal(rows.length, 1, 'a night was opened for the date it actually happened on');
      assert.equal((await rpc('club_report', { p_club: CLUB, p_session: rows[0].id })).adjustedMinor, R(100));

      // and tonight is untouched by it
      const tonight = (await rpc('club_overview', { p_club: CLUB })).tonight;
      assert.equal(tonight.loadedMinor, R(500), "last week's correction is not tonight's money");
    });

    await t.test('opening by hand is safe to repeat and records who did it', async () => {
      const first = await rpc('club_session_open', {
        p_club: CLUB, p_actor: null, p_actor_name: 'manager', p_note: 'doors',
      });
      assert.equal(first.outcome, 'ok');
      assert.equal(first.already, true, 'tonight is already running from the late top-up');

      // close it, then open tonight from scratch
      await rpc('club_session_close', {
        p_club: CLUB, p_session: first.session.id, p_force: true,
        p_actor: null, p_actor_name: 'manager', p_note: null,
      });
      const fresh = await rpc('club_session_open', {
        p_club: CLUB, p_actor: null, p_actor_name: 'manager', p_note: 'doors',
      });
      assert.equal(fresh.outcome, 'ok');
      assert.equal(fresh.already, false);
      assert.equal(fresh.session.seq, 3, 'the third session of the same business date');
      assert.equal(fresh.session.openedByName, 'manager', 'a hand-opened night records the person');

      const empty = await rpc('club_report', { p_club: CLUB, p_session: fresh.session.id });
      assert.equal(empty.loadedMinor, 0, 'a night just opened has taken nothing');
    });
  } finally {
    await call('DELETE', `/rest/v1/clubs?id=eq.${CLUB}`);
  }
});
