// End-to-end test for the club money functions, run directly against the database.
//
//   node --test backend/test/club-db.e2e.mjs
//
// It reads SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY from backend/.env (the same credentials the
// server uses) and skips itself when they are absent, so it is safe to run in a checkout with no
// configuration. Everything happens inside a throwaway CLUB that is deleted at the end, so a real
// venue's data is never touched.
//
// Why this exists: the balance rules live in plpgsql, where a bad column reference or a type error
// cannot be caught by linting or by the unit checks in club-money.check.mjs. Only executing them
// proves they work - the GROUP BY bug that broke the first migration got through every static check.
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

// money helpers so the assertions read in rupees rather than paise
const R = (rupees) => rupees * 100;

test('club money functions', { skip: !URL_ || !KEY ? 'no Supabase credentials in backend/.env' : false }, async (t) => {
  const [cl] = await call('POST', '/rest/v1/clubs', { name: `ZZ club e2e ${randomUUID().slice(0, 8)}` }, rep);
  const CLUB = cl.id;

  try {
    await t.test('an empty floor reports cleanly', async () => {
      const ov = await rpc('club_overview', { p_club: CLUB });
      assert.deepEqual(ov.tables, []);
      assert.equal(ov.totals.tables, 0);
      assert.equal(ov.settings.currency, 'INR');          // defaults with no settings row saved
      assert.equal(ov.settings.overdraftLimitMinor, 0);   // an empty card refuses an order by default
      const r = await rpc('club_report', { p_club: CLUB });
      assert.equal(r.loadedMinor, 0);
      assert.deepEqual(r.topItems, []);
    });

    await t.test('the floor is laid out in any table sizes', async () => {
      const made = await rpc('club_tables_seed', {
        p_club: CLUB,
        p_spec: [2, 4, 6, 8, 10].map((seats) => ({ seats, count: seats === 4 ? 2 : 1, prefix: 'T' })),
      });
      assert.equal(made.created, 6);
      // running it again continues the numbering instead of colliding
      assert.equal((await rpc('club_tables_seed', { p_club: CLUB, p_spec: [{ seats: 4, count: 1 }] })).created, 1);
      // any party size from 1 to 50 is a table; nothing outside that is
      assert.equal((await rpc('club_tables_seed', { p_club: CLUB, p_spec: [{ seats: 0, count: 1 }] })).outcome, 'invalid');
      assert.equal((await rpc('club_tables_seed', { p_club: CLUB, p_spec: [{ seats: 51, count: 1 }] })).outcome, 'invalid');
      const tables = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id,label,seats&order=sort`);
      assert.equal(tables.length, 7);
    });

    // Smallest first, deliberately: a 2-seat table is what makes the "standing" case below reachable
    // with three cards instead of nine.
    const [table] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id,label,seats&order=seats,sort&limit=1`);
    const menu = await call('POST', '/rest/v1/club_menu_items', [
      { club_id: CLUB, name: 'E2E Whisky', category: 'Spirits', price_minor: R(450) },
      { club_id: CLUB, name: 'E2E Soda', category: 'Mixers', price_minor: R(50) },
    ], rep);
    let CARD;

    await t.test('a table takes a card per guest, and marks the ones past its seats as standing', async () => {
      const a = await rpc('club_card_assign', {
        p_club: CLUB, p_table: table.id, p_code: 'E2E-001', p_force: false, p_actor_name: 'admin',
      });
      assert.equal(a.outcome, 'ok');
      assert.equal(a.created, true);
      assert.equal(a.card.tableLabel, table.label);
      assert.equal(a.card.seatNo, 1);
      assert.equal(a.card.standing, false);
      CARD = a.card.id;

      // A second card is no longer a collision: everyone at the table carries their own.
      const second = await rpc('club_card_assign', {
        p_club: CLUB, p_table: table.id, p_code: 'E2E-002', p_force: false, p_actor_name: 'admin',
      });
      assert.equal(second.outcome, 'ok', 'a table holds as many cards as there are people on it');
      assert.equal(second.card.seatNo, 2);
      assert.equal(second.card.tableCards, 2);

      // table.seats is 2 (the seed's smallest), so the third is standing - stated, never refused.
      assert.equal(table.seats, 2);
      const third = await rpc('club_card_assign', {
        p_club: CLUB, p_table: table.id, p_code: 'E2E-003', p_force: false, p_actor_name: 'admin',
      });
      assert.equal(third.outcome, 'ok');
      assert.equal(third.card.seatNo, 3);
      assert.equal(third.card.standing, true, 'past the seat count is standing, not a refusal');

      // The floor must count the TABLE once however many cards are on it. The old overview joined
      // cards onto tables and then counted the joined rows, so this is the regression guard.
      const ov = await rpc('club_overview', { p_club: CLUB });
      assert.equal(ov.totals.tables, 7, 'seven tables stay seven tables');
      assert.equal(ov.totals.seats, 2 + 4 + 4 + 4 + 6 + 8 + 10);
      assert.equal(ov.totals.occupied, 1, 'one table is occupied, not three');
      assert.equal(ov.totals.cards, 3);
      assert.equal(ov.totals.standing, 1);
      const seated = ov.tables.find((x) => x.id === table.id);
      assert.equal(seated.cardCount, 3);
      assert.equal(seated.standing, 1);
      assert.deepEqual(seated.cards.map((c) => c.seatNo), [1, 2, 3]);

      // Put the table back to one card so the money cases below read as one guest's tab.
      for (const code of ['E2E-002', 'E2E-003']) {
        const [c] = await call('GET', `/rest/v1/club_cards?club_id=eq.${CLUB}&card_code=eq.${code}&select=id`);
        const off = await rpc('club_card_unseat', { p_club: CLUB, p_card: c.id, p_force: false, p_actor_name: 'admin' });
        assert.equal(off.outcome, 'ok');
        assert.equal(off.card.tableId, null);
        assert.equal(off.card.seatNo, null, 'off a table it has no seat and cannot be standing');
      }
    });

    await t.test('a waiter cannot serve from an empty card, and is told the shortfall', async () => {
      const r = await rpc('club_order_add', {
        p_club: CLUB, p_card: CARD, p_items: [{ menuItemId: menu[0].id, qty: 1 }],
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'waiter',
      });
      assert.equal(r.outcome, 'insufficient');
      assert.equal(r.shortfallMinor, R(450), 'the exact shortfall is what the waiter is shown');
    });

    const topupId = randomUUID();
    await t.test('a top-up cannot be applied twice by a retry', async () => {
      const first = await rpc('club_topup', {
        p_club: CLUB, p_card: CARD, p_amount: R(2000), p_method: 'cash', p_note: 'e2e',
        p_request: topupId, p_actor: null, p_actor_name: 'till',
      });
      assert.equal(first.card.balanceMinor, R(2000));
      assert.equal(first.card.availableMinor, R(2000));

      const retry = await rpc('club_topup', {
        p_club: CLUB, p_card: CARD, p_amount: R(2000), p_method: 'cash', p_note: 'e2e',
        p_request: topupId, p_actor: null, p_actor_name: 'till',
      });
      assert.equal(retry.retry, true);
      assert.equal(retry.card.balanceMinor, R(2000), 'a lost response must not double the top-up');
    });

    const orderId = randomUUID();
    let order;
    await t.test('serving items puts a lien on the balance without spending it', async () => {
      order = await rpc('club_order_add', {
        p_club: CLUB, p_card: CARD,
        p_items: [{ menuItemId: menu[0].id, qty: 2 }, { menuItemId: menu[1].id, qty: 2 }],
        p_note: 'e2e round', p_force: false, p_request: orderId, p_actor: null, p_actor_name: 'waiter',
      });
      assert.equal(order.outcome, 'ok');
      assert.equal(order.totalMinor, R(1000));                   // 2*450 + 2*50
      assert.equal(order.card.balanceMinor, R(2000), 'the money is still on the card');
      assert.equal(order.card.heldMinor, R(1000), 'but it is held against the open order');
      assert.equal(order.card.availableMinor, R(1000), 'so only the rest is spendable');

      const retry = await rpc('club_order_add', {
        p_club: CLUB, p_card: CARD,
        p_items: [{ menuItemId: menu[0].id, qty: 2 }, { menuItemId: menu[1].id, qty: 2 }],
        p_note: 'e2e round', p_force: false, p_request: orderId, p_actor: null, p_actor_name: 'waiter',
      });
      assert.equal(retry.retry, true);
      assert.equal(retry.card.heldMinor, R(1000), 'a retry must not charge the guest twice');
    });

    await t.test('the lien stops a second waiter promising the same money', async () => {
      // 3 whiskies is 1350, more than the 1000 left spendable, though the card holds 2000
      const r = await rpc('club_order_add', {
        p_club: CLUB, p_card: CARD, p_items: [{ menuItemId: menu[0].id, qty: 3 }],
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'waiter2',
      });
      assert.equal(r.outcome, 'insufficient');
      assert.equal(r.shortfallMinor, R(350));
    });

    let tampered;
    await t.test('a menu item is charged at the menu price, never the price the client sent', async () => {
      tampered = await rpc('club_order_add', {
        p_club: CLUB, p_card: CARD,
        p_items: [{ menuItemId: menu[0].id, qty: 1, unitPriceMinor: 1 }],   // 1 paise
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'waiter',
      });
      assert.equal(tampered.totalMinor, R(450), 'the menu price must win');
    });

    await t.test('cancelling an order releases the lien and cannot be repeated', async () => {
      const v = await rpc('club_order_void', {
        p_club: CLUB, p_order: tampered.orderId, p_reason: 'e2e', p_actor_name: 'waiter',
      });
      assert.equal(v.outcome, 'ok');
      assert.equal(v.releasedMinor, R(450));
      assert.equal(v.card.heldMinor, R(1000), 'only the cancelled order is released');

      const again = await rpc('club_order_void', {
        p_club: CLUB, p_order: tampered.orderId, p_reason: 'e2e', p_actor_name: 'waiter',
      });
      assert.equal(again.outcome, 'not_open');
    });

    const billId = randomUUID();
    await t.test('billing turns the lien into a real deduction', async () => {
      const b = await rpc('club_bill', {
        p_club: CLUB, p_card: CARD, p_orders: null, p_note: 'e2e bill', p_force: false,
        p_request: billId, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(b.outcome, 'ok');
      assert.equal(b.amountMinor, R(1000));
      assert.equal(b.card.billedMinor, R(1000));
      assert.equal(b.card.heldMinor, 0, 'the hold clears exactly as the deduction lands');
      assert.equal(b.card.balanceMinor, R(1000));
      assert.equal(b.card.availableMinor, R(1000));

      const retry = await rpc('club_bill', {
        p_club: CLUB, p_card: CARD, p_orders: null, p_note: 'e2e bill', p_force: false,
        p_request: billId, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(retry.retry, true);
      assert.equal(retry.card.billedMinor, R(1000), 'a retried bill must not charge the card again');

      const empty = await rpc('club_bill', {
        p_club: CLUB, p_card: CARD, p_orders: null, p_note: null, p_force: false,
        p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(empty.outcome, 'nothing_to_bill');
    });

    await t.test('a correction cannot take off more than the card holds', async () => {
      const ok = await rpc('club_card_adjust', {
        p_club: CLUB, p_card: CARD, p_amount: -R(100), p_note: 'e2e correction',
        p_request: null, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(ok.card.balanceMinor, R(900));

      const tooMuch = await rpc('club_card_adjust', {
        p_club: CLUB, p_card: CARD, p_amount: -R(999999), p_note: 'nope',
        p_request: null, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(tooMuch.outcome, 'insufficient');
    });

    await t.test('closing refunds the remainder and frees the card', async () => {
      const c = await rpc('club_card_close', {
        p_club: CLUB, p_card: CARD, p_note: 'e2e close',
        p_request: null, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(c.outcome, 'ok');
      assert.equal(c.refundMinor, R(900));
      assert.equal(c.card.balanceMinor, 0, 'loaded minus billed must land on zero');
      assert.equal(c.card.tableId, null, 'the card comes off the table so it can be reused');
    });

    await t.test('a closed card can be reused by the next guest', async () => {
      // Before this was fixed, closing a tab burned the physical card: club_card_assign refused any
      // non-active card and the unique (club_id, card_code) index meant the barcode could never be
      // registered again. A venue reusing a box of printed cards would run out in one night.
      const [tbl] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id,label&order=sort&limit=1`);
      const again = await rpc('club_card_assign', {
        p_club: CLUB, p_table: tbl.id, p_code: 'E2E-001', p_force: false, p_actor_name: 'admin',
      });
      assert.equal(again.outcome, 'ok', `a closed card must be reusable: ${JSON.stringify(again)}`);
      assert.equal(again.reopened, true, 'and it should report that it was reopened');
      assert.equal(again.card.status, 'active');
      assert.equal(again.card.balanceMinor, 0, 'the next guest starts at zero');
      assert.equal(again.card.loadedMinor, 0, 'the previous guest totals are cleared');
      assert.equal(again.card.billedMinor, 0);
      assert.equal(again.card.heldMinor, 0);
      assert.equal(again.card.tableId, tbl.id, 'and it is on the table');
      assert.equal(again.card.guestName, null, 'the previous guest name is gone');

      // the ledger is untouched: the money history survives the reuse
      const led = await call('GET', `/rest/v1/club_ledger?club_id=eq.${CLUB}&select=kind&order=id`);
      assert.deepEqual(led.map((l) => l.kind), ['topup', 'bill', 'adjust', 'refund'],
        'reuse must not erase the ledger');
    });

    await t.test('a blocked or lost card is still refused', async () => {
      // Reuse is only for a settled card. A card withdrawn on purpose stays out of circulation.
      const [tbl] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id&order=sort&limit=1`);
      const [card] = await call('GET', `/rest/v1/club_cards?club_id=eq.${CLUB}&card_code=eq.E2E-001&select=id`);
      for (const bad of ['blocked', 'lost']) {
        await call('PATCH', `/rest/v1/club_cards?id=eq.${card.id}`, { status: bad, table_id: null });
        const r = await rpc('club_card_assign', {
          p_club: CLUB, p_table: tbl.id, p_code: 'E2E-001', p_force: false, p_actor_name: 'admin',
        });
        assert.equal(r.outcome, 'card_inactive', `a ${bad} card must not be assignable`);
        assert.equal(r.status, bad);
      }
      await call('PATCH', `/rest/v1/club_cards?id=eq.${card.id}`, { status: 'active', table_id: tbl.id });
    });

    await t.test('a closed card refuses billing and corrections', async () => {
      // Both ignored status entirely: a biller could settle a finished tab and an admin could push
      // money onto it, silently giving a closed card a balance for the next guest to inherit.
      const [c2] = await call('POST', '/rest/v1/club_cards',
        [{ club_id: CLUB, card_code: `E2E-CLOSED-${randomUUID().slice(0, 6)}`, status: 'closed' }], rep);
      const attempts = [
        ['bill', 'club_bill', {
          p_club: CLUB, p_card: c2.id, p_orders: null, p_note: null, p_force: false,
          p_request: null, p_actor: null, p_actor_name: 'biller',
        }],
        ['correct', 'club_card_adjust', {
          p_club: CLUB, p_card: c2.id, p_amount: R(100), p_note: 'nope',
          p_request: null, p_actor: null, p_actor_name: 'admin',
        }],
      ];
      for (const [label, name, args] of attempts) {
        const r = await rpc(name, args);
        assert.equal(r.outcome, 'card_inactive', `must not ${label} a closed card: ${JSON.stringify(r)}`);
      }
      const after = await call('GET', `/rest/v1/club_cards?id=eq.${c2.id}&select=balance_minor`);
      assert.equal(after[0].balance_minor, 0, 'a closed card must still have no balance');
      await call('DELETE', `/rest/v1/club_cards?id=eq.${c2.id}`);
    });

    await t.test('a blocked card can still be billed and corrected', async () => {
      // The drinks were drunk: withdrawing the plastic must not make the tab unsettleable.
      const [c3] = await call('POST', '/rest/v1/club_cards',
        [{ club_id: CLUB, card_code: `E2E-BLOCKED-${randomUUID().slice(0, 6)}`, status: 'blocked' }], rep);
      const adj = await rpc('club_card_adjust', {
        p_club: CLUB, p_card: c3.id, p_amount: R(500), p_note: 'settle a withdrawn card',
        p_request: null, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(adj.outcome, 'ok', 'a blocked card must still be correctable');
      const bill = await rpc('club_bill', {
        p_club: CLUB, p_card: c3.id, p_orders: null, p_note: null, p_force: false,
        p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(bill.outcome, 'nothing_to_bill', 'billing is reached, not refused on status');
      await call('DELETE', `/rest/v1/club_cards?id=eq.${c3.id}`);
    });

    await t.test('a top-up over the cap is refused with the real numbers', async () => {
      await call('POST', '/rest/v1/club_settings', [{ club_id: CLUB, max_balance_minor: R(1000) }],
        { Prefer: 'resolution=merge-duplicates,return=representation' });
      const [c4] = await call('POST', '/rest/v1/club_cards',
        [{ club_id: CLUB, card_code: `E2E-CAP-${randomUUID().slice(0, 6)}` }], rep);

      const over = await rpc('club_topup', {
        p_club: CLUB, p_card: c4.id, p_amount: R(1500), p_method: 'cash', p_note: null,
        p_request: null, p_actor: null, p_actor_name: 'till',
      });
      assert.equal(over.outcome, 'over_cap');
      assert.equal(over.maxBalanceMinor, R(1000));
      assert.equal(over.allowedMinor, R(1000), 'it must say how much can still go on');

      // up to the cap is fine, and the next paise over is not
      const ok = await rpc('club_topup', {
        p_club: CLUB, p_card: c4.id, p_amount: R(1000), p_method: 'cash', p_note: null,
        p_request: null, p_actor: null, p_actor_name: 'till',
      });
      assert.equal(ok.outcome, 'ok');
      const edge = await rpc('club_topup', {
        p_club: CLUB, p_card: c4.id, p_amount: 1, p_method: 'cash', p_note: null,
        p_request: null, p_actor: null, p_actor_name: 'till',
      });
      assert.equal(edge.outcome, 'over_cap');
      assert.equal(edge.allowedMinor, 0);

      await call('DELETE', `/rest/v1/club_cards?id=eq.${c4.id}`);
      await call('PATCH', `/rest/v1/club_settings?club_id=eq.${CLUB}`, { max_balance_minor: 0 });
    });

    await t.test('a table out of service is off the floor and cannot be seated', async () => {
      // `active` was written, returned in JSON and read by nothing: an out-of-service table still
      // showed on the floor, still counted toward seats, and still accepted a card.
      const made = await rpc('club_tables_seed', { p_club: CLUB, p_spec: [{ seats: 10, count: 1, prefix: 'OOS' }] });
      assert.equal(made.outcome, 'ok');
      const [oos] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&label=like.OOS%25&select=id,label`);

      const before = await rpc('club_overview', { p_club: CLUB });
      assert.ok(before.tables.some((x) => x.id === oos.id), 'in service: on the floor');

      await call('PATCH', `/rest/v1/club_tables?id=eq.${oos.id}`, { active: false });
      const after = await rpc('club_overview', { p_club: CLUB });
      assert.ok(!after.tables.some((x) => x.id === oos.id), 'out of service: off the floor');
      assert.equal(after.totals.tables, before.totals.tables - 1, 'and out of the table count');
      assert.equal(after.totals.seats, before.totals.seats - 10, 'and out of the seat count');

      const seat = await rpc('club_card_assign', {
        p_club: CLUB, p_table: oos.id, p_code: `E2E-OOS-${randomUUID().slice(0, 6)}`,
        p_force: false, p_actor_name: 'admin',
      });
      assert.equal(seat.outcome, 'table_inactive', 'and it cannot be seated');

      await call('DELETE', `/rest/v1/club_tables?id=eq.${oos.id}`);
    });

    await t.test('the night report and the ledger agree', async () => {
      const r = await rpc('club_report', { p_club: CLUB });
      assert.equal(r.loadedMinor, R(2000));
      assert.equal(r.billedMinor, R(1000));
      assert.equal(r.refundedMinor, R(900));
      assert.equal(r.bills, 1);
      assert.equal(r.voidOrders, 1);
      assert.ok(r.topItems.some((i) => i.name === 'E2E Whisky'), 'the breakdowns must group by name');
      assert.deepEqual(r.byTopupMethod.map((m) => m.method), ['cash']);
      assert.ok(r.byWaiter.length && r.byBiller.length);

      // Every rupee loaded has either been billed, corrected or handed back: the ledger nets to zero.
      const led = await call('GET', `/rest/v1/club_ledger?club_id=eq.${CLUB}&select=kind,amount_minor&order=id`);
      assert.deepEqual(led.map((l) => l.kind), ['topup', 'bill', 'adjust', 'refund']);
      assert.equal(led.reduce((s, l) => s + l.amount_minor, 0), 0);
    });
    // ── Clubbed billing ───────────────────────────────────────────────────
    // The feature this migration exists for: four people at one table, each with their own card and
    // their own money, settled in ONE bill with the biller deciding how much comes off each.
    await t.test('a whole table is billed across the cards on it', async () => {
      const [t4] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id,label,seats&seats=eq.4&order=sort&limit=1`);
      const codes = ['E2E-T1', 'E2E-T2', 'E2E-T3'];
      const ids = [];
      for (const code of codes) {
        const a = await rpc('club_card_assign', {
          p_club: CLUB, p_table: t4.id, p_code: code, p_force: false, p_actor_name: 'admin',
        });
        assert.equal(a.outcome, 'ok');
        ids.push(a.card.id);
        await rpc('club_topup', {
          p_club: CLUB, p_card: a.card.id, p_amount: R(1000), p_method: 'cash', p_note: null,
          p_request: null, p_actor: null, p_actor_name: 'till',
        });
      }

      // Only two of the three actually order: the third is covered by their friends, which is the
      // case the whole split exists for.
      const o1 = await rpc('club_order_add', {
        p_club: CLUB, p_card: ids[0], p_items: [{ menuItemId: menu[0].id, qty: 1 }],   // 450
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'waiter',
      });
      assert.equal(o1.outcome, 'ok');
      const o2 = await rpc('club_order_add', {
        p_club: CLUB, p_card: ids[1], p_items: [{ menuItemId: menu[1].id, qty: 3 }],   // 150
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'waiter',
      });
      assert.equal(o2.outcome, 'ok');

      const before = await rpc('club_overview', { p_club: CLUB });
      const tb = before.tables.find((x) => x.id === t4.id);
      assert.equal(tb.openMinor, R(600), 'the table total is every open order on every card');
      assert.equal(tb.cardCount, 3);

      // A split that does not add up is refused outright rather than guessed at.
      const bad = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t4.id,
        p_allocs: [{ cardId: ids[0], amountMinor: R(200) }, { cardId: ids[1], amountMinor: R(200) }],
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(bad.outcome, 'mismatch');
      assert.equal(bad.amountMinor, R(600));
      assert.equal(bad.allocatedMinor, R(400));
      assert.equal(bad.differenceMinor, R(200));

      // A card that is not at this table cannot be put on the bill, however the amounts add up.
      const stray = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t4.id,
        p_allocs: [{ cardId: CARD, amountMinor: R(600) }],
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(stray.outcome, 'not_on_table');

      // The real thing: an equal three-way split of 600, one of whom ordered nothing.
      const reqId = randomUUID();
      const r = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t4.id,
        p_allocs: ids.map((id) => ({ cardId: id, amountMinor: R(200) })),
        p_note: 'split three ways', p_force: false, p_request: reqId, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(r.outcome, 'ok');
      assert.equal(r.amountMinor, R(600));
      assert.equal(r.ordersCount, 2);
      assert.equal(r.cards.length, 3);

      // One bill, three allocations, three ledger rows - one per card, which is what keeps each
      // guest's own statement honest after a jointly settled bill.
      const [bill] = await call('GET', `/rest/v1/club_bills?id=eq.${r.billId}&select=card_id,table_id,amount_minor,orders_count`);
      assert.equal(bill.card_id, null, 'a table bill belongs to no single card');
      assert.equal(bill.table_id, t4.id);
      assert.equal(bill.amount_minor, R(600));
      const allocs = await call('GET', `/rest/v1/club_bill_allocations?bill_id=eq.${r.billId}&select=card_id,amount_minor`);
      assert.equal(allocs.length, 3);
      assert.deepEqual([...new Set(allocs.map((a) => a.amount_minor))], [R(200)]);
      const billLedger = await call('GET', `/rest/v1/club_ledger?bill_id=eq.${r.billId}&select=card_id,amount_minor,balance_after_minor`);
      assert.equal(billLedger.length, 3);
      assert.equal(billLedger.reduce((sum, l) => sum + l.amount_minor, 0), -R(600));

      // Each card released the lien on what IT ordered and was charged what it was ALLOCATED. The
      // two differ per card on purpose; they only have to match in total.
      const after = await rpc('club_overview', { p_club: CLUB });
      const ta = after.tables.find((x) => x.id === t4.id);
      assert.equal(ta.openMinor, 0, 'nothing is left open at the table');
      assert.equal(ta.heldMinor, 0, 'and no lien is left behind on any card');
      for (const c of ta.cards) {
        assert.equal(c.balanceMinor, R(800), 'every card paid its allocated 200 of 1000');
        assert.equal(c.availableMinor, R(800));
      }

      // Replaying the same request id returns the first bill instead of charging the table twice.
      const again = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t4.id,
        p_allocs: ids.map((id) => ({ cardId: id, amountMinor: R(200) })),
        p_note: null, p_force: false, p_request: reqId, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(again.retry, true);
      assert.equal(again.billId, r.billId);
      assert.equal((await call('GET', `/rest/v1/club_bills?table_id=eq.${t4.id}&select=id`)).length, 1);

      // And with nothing open, there is nothing to bill.
      const empty = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t4.id, p_allocs: [], p_note: null, p_force: false,
        p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(empty.outcome, 'nothing_to_bill');
    });

    await t.test('one card cannot be charged more than it holds', async () => {
      const [t6] = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id,label&seats=eq.6&limit=1`);
      const a = await rpc('club_card_assign', { p_club: CLUB, p_table: t6.id, p_code: 'E2E-S1', p_force: false, p_actor_name: 'admin' });
      const b = await rpc('club_card_assign', { p_club: CLUB, p_table: t6.id, p_code: 'E2E-S2', p_force: false, p_actor_name: 'admin' });
      // A holds plenty, B holds almost nothing.
      await rpc('club_topup', { p_club: CLUB, p_card: a.card.id, p_amount: R(1000), p_method: 'cash', p_note: null, p_request: null, p_actor: null, p_actor_name: 'till' });
      await rpc('club_topup', { p_club: CLUB, p_card: b.card.id, p_amount: R(50), p_method: 'cash', p_note: null, p_request: null, p_actor: null, p_actor_name: 'till' });
      await rpc('club_order_add', {
        p_club: CLUB, p_card: a.card.id, p_items: [{ menuItemId: menu[0].id, qty: 2 }],   // 900
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'waiter',
      });

      // An even split would put 450 on a card holding 50: refused, naming the guest who is short.
      const short = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t6.id,
        p_allocs: [{ cardId: a.card.id, amountMinor: R(450) }, { cardId: b.card.id, amountMinor: R(450) }],
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(short.outcome, 'insufficient');
      assert.equal(short.shortfallMinor, R(400));
      assert.equal(short.shortfalls.length, 1);
      assert.equal(short.shortfalls[0].cardCode, 'E2E-S2');

      // Moving that amount onto the card that can cover it settles the same bill.
      const ok = await rpc('club_bill_table', {
        p_club: CLUB, p_table: t6.id,
        p_allocs: [{ cardId: a.card.id, amountMinor: R(880) }, { cardId: b.card.id, amountMinor: R(20) }],
        p_note: null, p_force: false, p_request: null, p_actor: null, p_actor_name: 'biller',
      });
      assert.equal(ok.outcome, 'ok');
      const cards = await call('GET', `/rest/v1/club_cards?club_id=eq.${CLUB}&card_code=in.(E2E-S1,E2E-S2)&select=card_code,balance_minor,held_minor&order=card_code`);
      assert.deepEqual(cards.map((c) => c.balance_minor), [R(120), R(30)]);
      assert.deepEqual(cards.map((c) => c.held_minor), [0, 0]);
    });

    await t.test('the guest list finds a card by name, phone or table', async () => {
      const [c] = await call('PATCH', `/rest/v1/club_cards?club_id=eq.${CLUB}&card_code=eq.E2E-T1`,
        { guest_name: 'ZZ Vishwakarma', guest_phone: '9876500001' }, rep);
      assert.equal(c.guest_name, 'ZZ Vishwakarma');

      const byName = await rpc('club_guests', { p_club: CLUB, p_q: 'vishwakarma', p_status: null, p_seated: null, p_limit: 50, p_offset: 0 });
      assert.equal(byName.total, 1);
      assert.equal(byName.guests[0].cardCode, 'E2E-T1');
      assert.equal(byName.guests[0].guestPhone, '9876500001');

      const byPhone = await rpc('club_guests', { p_club: CLUB, p_q: '98765', p_status: null, p_seated: null, p_limit: 50, p_offset: 0 });
      assert.equal(byPhone.total, 1);

      // Seated / not seated, and the totals that head the list.
      const seated = await rpc('club_guests', { p_club: CLUB, p_q: null, p_status: null, p_seated: true, p_limit: 100, p_offset: 0 });
      const loose = await rpc('club_guests', { p_club: CLUB, p_q: null, p_status: null, p_seated: false, p_limit: 100, p_offset: 0 });
      const all = await rpc('club_guests', { p_club: CLUB, p_q: null, p_status: null, p_seated: null, p_limit: 100, p_offset: 0 });
      assert.equal(seated.total + loose.total, all.total);
      assert.equal(all.totals.cards, all.total);
      assert.ok(seated.guests.every((g) => g.tableLabel), 'seated means on a table');
      assert.ok(loose.guests.every((g) => !g.tableLabel));

      // A card nobody at this club holds is not in this club's list.
      const none = await rpc('club_guests', { p_club: CLUB, p_q: 'no such guest', p_status: null, p_seated: null, p_limit: 50, p_offset: 0 });
      assert.equal(none.total, 0);
      assert.deepEqual(none.guests, []);
    });

    await t.test('every movement of money queues itself for the off-site mirror', async () => {
      // Everything above this point has already moved money, so the outbox should already be full.
      // That is the property worth testing: the mirror is not something a route remembers to call,
      // it is a trigger, so a night's worth of RPCs fills it with no app code involved at all.
      const queued = await call('GET',
        `/rest/v1/club_mirror_outbox?club_id=eq.${CLUB}&select=id,kind,occurred_at,payload,sent_at,attempts&order=id`);
      assert.ok(queued.length > 10, `expected a night's worth of mirror rows, got ${queued.length}`);
      assert.ok(queued.every((r) => r.sent_at === null), 'nothing is shipped until a worker ships it');

      const kinds = new Set(queued.map((r) => r.kind));
      for (const k of ['topup', 'bill', 'order']) assert.ok(kinds.has(k), `${k} is mirrored`);

      // The payload is denormalised at trigger time, so a row still means what it meant even after
      // the card is reassigned to the next guest.
      const top = queued.find((r) => r.kind === 'topup');
      assert.ok(top.payload.cardCode, 'the card code is copied in, not referenced');
      assert.equal(typeof top.payload.amountMinor, 'number');
      assert.equal(typeof top.payload.balanceAfterMinor, 'number');
      assert.ok(!('guestPhone' in top.payload), 'phone numbers never reach the sheet');

      // A void is mirrored as a negative, so the sheet's amount column adds up as a column of
      // figures rather than needing a reader to know which kinds subtract.
      const voided = queued.filter((r) => r.kind === 'void');
      assert.ok(voided.length > 0, 'a cancelled round is mirrored');
      assert.ok(voided.every((r) => r.payload.amountMinor < 0));

      // One clubbed bill is three ledger rows, so it is three mirror rows - one per card, each with
      // what actually came off that card. The alternative (one row for the table) would be a sheet
      // that cannot answer "what did Rohit pay".
      const billRows = queued.filter((r) => r.kind === 'bill');
      assert.ok(billRows.length >= 3, 'a clubbed bill mirrors per card');
      assert.ok(billRows.every((r) => r.payload.billId), 'each carries the bill it belongs to');

      // Claiming. A claim is deliberately club-blind - the worker ships the whole outbox, oldest
      // first, because the sheet is a record of time and not of one venue - so this claims
      // everything due and then works only on tonight's rows. Another club's rows are merely held
      // for a minute by the claim and come back on their own; they are never acked here, because
      // acking a row this test has not shipped would quietly lose it from the mirror.
      const claimed = await rpc('club_mirror_claim', { p_limit: 500 });
      const mine = claimed.filter((r) => r.club_id === CLUB);
      assert.equal(mine.length, queued.length, 'every queued row is claimable');
      assert.deepEqual(claimed.map((r) => Number(r.id)), [...claimed.map((r) => Number(r.id))].sort((a, b) => a - b),
        'oldest first: the sheet is in the order the night happened');
      assert.ok(mine.every((r) => r.attempts === 1), 'a claim counts as a try, so nothing can spin forever');

      const again = await rpc('club_mirror_claim', { p_limit: 500 });
      assert.deepEqual(again.filter((r) => r.club_id === CLUB), [],
        'a claimed row is not handed to a second worker');

      const ship = mine.slice(0, 5).map((r) => r.id);
      const drop = mine.slice(5, 10).map((r) => r.id);

      // Failing holds them back without losing them.
      assert.equal(await rpc('club_mirror_fail', { p_ids: drop, p_error: 'ZZ pretend outage' }), drop.length);
      const [held] = await call('GET',
        `/rest/v1/club_mirror_outbox?id=eq.${drop[0]}&select=last_error,next_try_at,sent_at`);
      assert.equal(held.last_error, 'ZZ pretend outage');
      assert.equal(held.sent_at, null, 'a failure never marks a row as sent');
      assert.ok(new Date(held.next_try_at) > new Date(), 'it is held back, not dropped');

      // Acking is final and idempotent: a worker that acks twice must not resurrect anything.
      assert.equal(await rpc('club_mirror_ack', { p_ids: ship }), ship.length);
      assert.equal(await rpc('club_mirror_ack', { p_ids: ship }), 0);

      // What the Set-up screen reads.
      const st = await rpc('club_mirror_status', { p_club: CLUB });
      assert.equal(Number(st.sent), 5);
      assert.equal(Number(st.pending), queued.length - 5);
      assert.equal(Number(st.failing), 5, 'only rows that actually failed, not rows waiting their turn');
      assert.ok(Number(st.pending) > 0, 'the rest are still waiting to be shipped');
      assert.equal(st.lastError, 'ZZ pretend outage');
      assert.ok(st.lastSentAt && st.oldestPendingAt);

      // Pruning keeps shipped rows for a month and never touches a pending one, so a backlog
      // cannot be quietly deleted by housekeeping.
      assert.equal(await rpc('club_mirror_prune', { p_days: 30 }), 0, 'tonight is not old enough to prune');
      const stillThere = await call('GET', `/rest/v1/club_mirror_outbox?club_id=eq.${CLUB}&select=id`);
      assert.equal(stillThere.length, queued.length);
    });

  } finally {
    // deleting the club cascades to its tables, cards, orders, bills and ledger - and, because the
    // outbox is keyed on the club too, to tonight's mirror queue
    await call('DELETE', `/rest/v1/clubs?id=eq.${CLUB}`);
  }
});
