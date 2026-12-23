// End-to-end test for the silent auction, run directly against the database.
//
//   node --test backend/test/club-auction.e2e.mjs
//
// Same shape as club-db.e2e.mjs: real credentials from backend/.env, skipped when they are absent,
// everything inside a throwaway ZZ club that is deleted at the end.
//
// Why this exists: who is winning a lot is decided inside a row lock in plpgsql. Two phones bidding
// the same amount in the same second is not a case that linting, unit checks or a careful read can
// prove - it has to be executed. The same goes for the anti-snipe arithmetic and for the rule that
// NOTHING in the auction may touch a card's balance, which is asserted explicitly below because it
// is the promise the whole identification model rests on.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('club silent auction', { skip: !URL_ || !KEY ? 'no Supabase credentials in backend/.env' : false }, async (t) => {
  const [cl] = await call('POST', '/rest/v1/clubs', { name: `ZZ auction e2e ${randomUUID().slice(0, 8)}` }, rep);
  const CLUB = cl.id;

  try {
    // ── the room ───────────────────────────────────────────────────────────
    await rpc('club_tables_seed', { p_club: CLUB, p_spec: [{ seats: 4, count: 2, prefix: 'A' }] });
    const tables = await call('GET', `/rest/v1/club_tables?club_id=eq.${CLUB}&select=id,label,bid_token&order=sort`);

    await t.test('every table gets its own unguessable QR token', async () => {
      assert.equal(tables.length, 2);
      for (const tb of tables) {
        assert.match(tb.bid_token, /^[0-9a-f]{32}$/, 'a token is 32 hex characters');
      }
      assert.notEqual(tables[0].bid_token, tables[1].bid_token);
      // A table created after the migration gets one from the column default, not just the backfill.
      const [extra] = await call('POST', '/rest/v1/club_tables',
        { club_id: CLUB, label: 'A-LATE', seats: 4 }, rep);
      assert.match(extra.bid_token, /^[0-9a-f]{32}$/);
    });

    // Three guests, seated. Two of them have names; the third deliberately has none, because a
    // nameless card is common on a real floor and the screen still has to call them something.
    const cards = [];
    for (const [code, name] of [['ZZA-1', 'Rohit Sharma'], ['ZZA-2', 'Meera Iyer'], ['ZZA-3', null]]) {
      const r = await rpc('club_card_assign', {
        p_club: CLUB, p_table: tables[0].id, p_code: code, p_force: false, p_actor_name: 'admin',
      });
      assert.equal(r.outcome, 'ok', `seating ${code}`);
      if (name) {
        await call('PATCH', `/rest/v1/club_cards?id=eq.${r.card.id}`, { guest_name: name });
      }
      cards.push(r.card.id);
    }
    const [ROHIT, MEERA, NAMELESS] = cards;

    // Money on the cards, so the test can prove at the end that the auction never moved any of it.
    for (const id of cards) {
      await rpc('club_topup', {
        p_club: CLUB, p_card: id, p_amount: R(1000), p_method: 'cash',
        p_note: null, p_request: null, p_actor: null, p_actor_name: 'till',
      });
    }
    const balancesBefore = await call('GET',
      `/rest/v1/club_cards?club_id=eq.${CLUB}&select=id,balance_minor,held_minor,billed_minor&order=card_code`);

    // ── the queue ──────────────────────────────────────────────────────────
    const [auction] = await call('POST', '/rest/v1/club_auctions',
      { club_id: CLUB, title: 'ZZ midnight auction', snipe_seconds: 5 }, rep);
    const lots = await call('POST', '/rest/v1/club_auction_lots', [
      { auction_id: auction.id, club_id: CLUB, position: 1, title: 'ZZ Signed shirt', start_minor: R(500), increment_minor: R(100) },
      { auction_id: auction.id, club_id: CLUB, position: 2, title: 'ZZ Magnum', start_minor: R(2000), increment_minor: R(500) },
    ], rep);
    const LOT1 = lots.find((l) => l.position === 1).id;
    const LOT2 = lots.find((l) => l.position === 2).id;

    await t.test('a lot cannot be bid on until it is opened', async () => {
      const r = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: ROHIT, p_amount: R(500),
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(r.outcome, 'not_live');
      assert.equal(r.status, 'queued');
    });

    await t.test('opening a lot starts its clock and files it under tonight', async () => {
      const r = await rpc('club_auction_lot_open', {
        p_club: CLUB, p_lot: LOT1, p_seconds: 120, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(r.outcome, 'ok');
      assert.equal(r.secondsOpen, 120);
      assert.equal(r.lot.status, 'live');
      assert.ok(new Date(r.lot.closesAt) > new Date(), 'the clock is running');
      // The first bid may equal the start price; nothing has been bid yet.
      assert.equal(r.lot.nextMinor, R(500));
      assert.equal(r.lot.bidsCount, 0);

      // The night is stamped on the auction when a lot actually opens, not when it was typed up.
      const [a] = await call('GET', `/rest/v1/club_auctions?id=eq.${auction.id}&select=status,session_id`);
      assert.equal(a.status, 'live');
      assert.ok(a.session_id, 'the auction belongs to tonight');

      // Only one lot may be up at a time, and that is the database's rule, not the screen's.
      const second = await rpc('club_auction_lot_open', {
        p_club: CLUB, p_lot: LOT2, p_seconds: 60, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(second.outcome, 'already_live');
      assert.equal(second.lot.id, LOT1);
    });

    await t.test('a bid has to clear the increment', async () => {
      const low = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: ROHIT, p_amount: R(400),
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(low.outcome, 'too_low');
      assert.equal(low.minMinor, R(500), 'the first bid may match the start price');

      const first = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: ROHIT, p_amount: R(500),
        p_request: null, p_ip: '1.2.3.4', p_ua: 'e2e',
      });
      assert.equal(first.outcome, 'ok');
      assert.equal(first.bidderNo, 1, 'the first bidder of the auction is number 1');
      assert.equal(first.bidderLabel, 'Rohit S.', 'first name and initial, never the full name');
      assert.equal(first.lot.highMinor, R(500));
      assert.equal(first.lot.nextMinor, R(600), 'now it has to clear the increment');

      const same = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: MEERA, p_amount: R(500),
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(same.outcome, 'too_low');
      assert.equal(same.minMinor, R(600));
    });

    await t.test('a card that is not seated cannot bid', async () => {
      // Take one card off its table: the guest has gone home, the code still exists.
      const un = await rpc('club_card_unseat', { p_club: CLUB, p_card: NAMELESS, p_force: true, p_actor_name: 'admin' });
      assert.equal(un.outcome, 'ok');

      const r = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: NAMELESS, p_amount: R(900),
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(r.outcome, 'not_eligible');

      // Back at a table it is welcome again - and with no name on the card it is given a number.
      await rpc('club_card_assign', {
        p_club: CLUB, p_table: tables[1].id, p_code: 'ZZA-3', p_force: true, p_actor_name: 'admin',
      });
      const ok = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: NAMELESS, p_amount: R(900),
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(ok.outcome, 'ok');
      assert.equal(ok.bidderLabel, `Bidder ${ok.bidderNo}`, 'a card with no name still has something to call it');

      // A blocked card is refused even while it is sitting at a table.
      await call('PATCH', `/rest/v1/club_cards?id=eq.${MEERA}`, { status: 'blocked' });
      const blocked = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: MEERA, p_amount: R(1000),
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(blocked.outcome, 'not_eligible');
      await call('PATCH', `/rest/v1/club_cards?id=eq.${MEERA}`, { status: 'active' });
    });

    await t.test('two phones bidding the same amount at the same instant: exactly one wins', async () => {
      const before = await rpc('club_auction_lot_json', { p_lot: LOT1 });
      const amount = before.highMinor + R(100);

      // Fired together, deliberately not awaited in turn. One of them must take the lot and the
      // other must be told it was beaten - never both accepted, and never both refused.
      const [a, b] = await Promise.all([
        rpc('club_auction_bid', { p_club: CLUB, p_lot: LOT1, p_card: ROHIT, p_amount: amount, p_request: null, p_ip: null, p_ua: null }),
        rpc('club_auction_bid', { p_club: CLUB, p_lot: LOT1, p_card: MEERA, p_amount: amount, p_request: null, p_ip: null, p_ua: null }),
      ]);
      const outcomes = [a.outcome, b.outcome].sort();
      assert.deepEqual(outcomes, ['ok', 'too_low'],
        `exactly one of two simultaneous equal bids must win, got ${JSON.stringify(outcomes)}`);

      const after = await rpc('club_auction_lot_json', { p_lot: LOT1 });
      assert.equal(after.highMinor, amount);
      assert.equal(after.bidsCount, before.bidsCount + 1, 'only one bid was recorded');
    });

    await t.test('the same request id is one bid, however many times it arrives', async () => {
      const id = randomUUID();
      const amount = (await rpc('club_auction_lot_json', { p_lot: LOT1 })).nextMinor;
      const one = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: ROHIT, p_amount: amount, p_request: id, p_ip: null, p_ua: null,
      });
      assert.equal(one.outcome, 'ok');
      assert.ok(!one.retry);

      const again = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: ROHIT, p_amount: amount, p_request: id, p_ip: null, p_ua: null,
      });
      assert.equal(again.outcome, 'ok');
      assert.equal(again.retry, true, 'the replay is recognised rather than bidding again');
      assert.equal(again.bidId, one.bidId);
      assert.equal((await rpc('club_auction_lot_json', { p_lot: LOT1 })).highMinor, amount,
        'the guest did not bid against themselves');
    });

    await t.test('a bid in the last seconds pushes the close out', async () => {
      // Re-open the clock with a window shorter than the auction's 5s snipe guard, so the next bid
      // is by definition inside it.
      await call('PATCH', `/rest/v1/club_auction_lots?id=eq.${LOT1}`,
        { closes_at: new Date(Date.now() + 2000).toISOString() });
      const before = await rpc('club_auction_lot_json', { p_lot: LOT1 });

      const r = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: MEERA, p_amount: before.nextMinor,
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(r.outcome, 'ok');
      assert.equal(r.extended, true, 'the clock was extended');
      assert.ok(new Date(r.lot.closesAt) > new Date(before.closesAt),
        'the close moved later, so the lot cannot be sniped on a fast connection');

      // And a bid well before the end does not extend anything.
      await call('PATCH', `/rest/v1/club_auction_lots?id=eq.${LOT1}`,
        { closes_at: new Date(Date.now() + 600_000).toISOString() });
      const calm = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT1, p_card: ROHIT,
        p_amount: (await rpc('club_auction_lot_json', { p_lot: LOT1 })).nextMinor,
        p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(calm.extended, false);
    });

    let hammer = 0;
    await t.test('closing the lot sells it to the high bidder and records a debt', async () => {
      const before = await rpc('club_auction_lot_json', { p_lot: LOT1 });
      hammer = before.highMinor;

      const r = await rpc('club_auction_lot_close', {
        p_club: CLUB, p_lot: LOT1, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(r.outcome, 'ok');
      assert.equal(r.sold, true);
      assert.equal(r.amountMinor, hammer);
      assert.equal(r.lot.status, 'sold');
      assert.ok(r.settlementId);

      const [s] = await call('GET',
        `/rest/v1/club_auction_settlements?lot_id=eq.${LOT1}&select=amount_minor,status,card_id,guest_name,session_id`);
      assert.equal(s.amount_minor, hammer);
      assert.equal(s.status, 'owed', 'winning creates a debt, not a payment');
      assert.ok(s.session_id, 'it lands in tonight\'s figures');

      // Closing twice is a no-op, because the admin and the clock can both land on the same lot.
      const twice = await rpc('club_auction_lot_close', {
        p_club: CLUB, p_lot: LOT1, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(twice.outcome, 'not_live');
      const all = await call('GET', `/rest/v1/club_auction_settlements?lot_id=eq.${LOT1}&select=id`);
      assert.equal(all.length, 1, 'one lot, one settlement');
    });

    await t.test('the auction never touches a card balance', async () => {
      // The promise the whole "scan a card and you are in" model rests on: there is no code path
      // from a bid to somebody's prepaid money, so a bid placed with a stolen card code cannot
      // spend anything. Asserted against the balances taken before any bid was placed.
      const after = await call('GET',
        `/rest/v1/club_cards?club_id=eq.${CLUB}&select=id,balance_minor,held_minor,billed_minor&order=card_code`);
      assert.deepEqual(after, balancesBefore,
        'bidding, winning and settling must leave every card exactly as it was');
    });

    await t.test('taking the money settles the debt, and only once', async () => {
      const [s] = await call('GET', `/rest/v1/club_auction_settlements?lot_id=eq.${LOT1}&select=id`);
      const paid = await rpc('club_auction_settle', {
        p_club: CLUB, p_settlement: s.id, p_method: 'upi', p_note: null,
        p_actor: null, p_actor_name: 'till',
      });
      assert.equal(paid.outcome, 'ok');
      assert.equal(paid.amountMinor, hammer);

      const twice = await rpc('club_auction_settle', {
        p_club: CLUB, p_settlement: s.id, p_method: 'cash', p_note: null,
        p_actor: null, p_actor_name: 'till',
      });
      assert.equal(twice.retry, true, 'a second payment is recognised, not taken');
      const [row] = await call('GET', `/rest/v1/club_auction_settlements?id=eq.${s.id}&select=status,method`);
      assert.equal(row.status, 'paid');
      assert.equal(row.method, 'upi', 'the first method stands');
    });

    await t.test('retracting a bid restores whoever was second', async () => {
      await rpc('club_auction_lot_open', {
        p_club: CLUB, p_lot: LOT2, p_seconds: 600, p_actor: null, p_actor_name: 'admin',
      });
      const low = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT2, p_card: ROHIT, p_amount: R(2000), p_request: null, p_ip: null, p_ua: null,
      });
      const high = await rpc('club_auction_bid', {
        p_club: CLUB, p_lot: LOT2, p_card: MEERA, p_amount: R(2500), p_request: null, p_ip: null, p_ua: null,
      });
      assert.equal(high.lot.highMinor, R(2500));
      assert.equal(high.lot.highBidder, 'Meera I.');

      const r = await rpc('club_auction_bid_retract', {
        p_club: CLUB, p_bid: high.bidId, p_reason: 'ZZ bid in error',
        p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(r.outcome, 'ok');
      assert.equal(r.restored, true);
      assert.equal(r.lot.highMinor, R(2000), 'the lot falls back to the bid below it');
      assert.equal(r.lot.highBidder, 'Rohit S.');
      assert.equal(r.lot.bidsCount, 1, 'a retracted bid is not counted');

      // Retracting the last one standing leaves the lot with nothing, not with a stale high.
      const r2 = await rpc('club_auction_bid_retract', {
        p_club: CLUB, p_bid: low.bidId, p_reason: null, p_actor: null, p_actor_name: 'admin',
      });
      assert.equal(r2.restored, false);
      assert.equal(r2.lot.highMinor, 0);
      assert.equal(r2.lot.nextMinor, R(2000), 'back to the start price');
    });

    await t.test('the clock ends a lot by itself', async () => {
      await call('PATCH', `/rest/v1/club_auction_lots?id=eq.${LOT2}`,
        { closes_at: new Date(Date.now() - 1000).toISOString() });
      await sleep(50);

      // A backend running alongside the tests has its own clock sweeping every two seconds, and it
      // may get there first. Either way the lot must end up closed, unsold, exactly once.
      const swept = await rpc('club_auction_sweep', {});
      const mine = swept.closed.filter((c) => c.lot.id === LOT2);
      if (mine.length) {
        assert.equal(mine.length, 1, 'the expired lot was closed once');
        assert.equal(mine[0].sold, false, 'it had no bids left after the retractions');
      }
      const [lot] = await call('GET', `/rest/v1/club_auction_lots?id=eq.${LOT2}&select=status`);
      assert.equal(lot.status, 'unsold', 'the expired lot was closed, with no bids left after the retractions');

      // Nothing left to sweep, so a ticker running every two seconds does no work all night.
      assert.deepEqual((await rpc('club_auction_sweep', {})).closed, []);
    });

    await t.test('the night\'s auction figures stand apart from the bar', async () => {
      const r = await rpc('club_auction_report', { p_club: CLUB, p_session: null });
      assert.equal(r.lots, 2);
      assert.equal(r.sold, 1);
      assert.equal(r.unsold, 1);
      assert.equal(r.hammerMinor, hammer);
      assert.equal(r.paidMinor, hammer);
      assert.equal(r.owedMinor, 0);
      assert.ok(r.bidders >= 2);
      assert.equal(r.settlements.length, 1);
      assert.equal(r.settlements[0].status, 'paid');

      // The club's own report is the bar, and knows nothing of the hammer price.
      const bar = await rpc('club_report', { p_club: CLUB });
      assert.equal(bar.loadedMinor, R(3000), 'three cards topped up, and not a paisa of auction money');
      assert.equal(bar.billedMinor, 0);
    });

  } finally {
    // deleting the club cascades to its tables, cards, auctions, lots, bids and settlements
    await call('DELETE', `/rest/v1/clubs?id=eq.${CLUB}`);
  }
});
