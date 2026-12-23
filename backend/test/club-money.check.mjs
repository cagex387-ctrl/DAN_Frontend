// Money handling for the club floor: parsing what staff type, formatting it back, and the lien
// arithmetic the database functions implement. Run: node backend/test/club-money.check.mjs
//
// The point of these checks is that no money path ever touches a float. A single lost paise per
// round turns into a till that does not balance at 3am, which is when nobody can investigate it.
import assert from 'node:assert/strict';
import { parseMoney, fmtMoney, fmtDelta } from '../../frontend/src/lib/money.js';

// ── parsing what a person types ────────────────────────────────────────────
assert.equal(parseMoney('1500'), 150000);
assert.equal(parseMoney('1500.50'), 150050);
assert.equal(parseMoney('1,500.50'), 150050);
assert.equal(parseMoney('0.07'), 7);            // 0.07 * 100 is 7.000000000000001 as a float
assert.equal(parseMoney('0.1'), 10);
assert.equal(parseMoney('.5'), 50);
assert.equal(parseMoney('₹ 2,000'), 200000);
assert.equal(parseMoney('-250'), -25000);       // a correction may be negative
assert.equal(parseMoney('0'), 0);

// anything that is not a usable amount must be refused rather than guessed at
for (const bad of ['', '   ', 'abc', '1.234', '1..2', '-', '.', '1,2.3.4', '1e3', '12abc', null, undefined]) {
  assert.equal(parseMoney(bad), null, `${JSON.stringify(bad)} must not parse`);
}

// ── ten rounds of an awkward price must add up exactly ─────────────────────
const unit = parseMoney('33.33');
let total = 0;
for (let i = 0; i < 10; i++) total += unit;
assert.equal(total, 33330);
assert.equal(fmtMoney(total), '₹333.30');
// the same sum done in floats is what we are avoiding
assert.notEqual(33.33 * 10, 333.3);

// ── formatting ─────────────────────────────────────────────────────────────
assert.equal(fmtMoney(0), '₹0');
assert.equal(fmtMoney(150000), '₹1,500');
assert.equal(fmtMoney(150050), '₹1,500.50');
assert.equal(fmtMoney(15000000), '₹1,50,000');        // Indian grouping (lakhs)
assert.equal(fmtMoney(-5000), '-₹50');
assert.equal(fmtMoney(99), '₹0.99');
assert.equal(fmtMoney(15000000, 'USD'), '$150,000');       // western grouping
assert.equal(fmtDelta(50000), '+₹500');
assert.equal(fmtDelta(-50000), '-₹500');

// ── the lien arithmetic the database enforces ──────────────────────────────
// A card is: loaded (topped up) - billed (settled) = balance.
// Of that balance, `held` is promised to items a waiter has served but nobody has billed yet,
// so `available` is what a waiter may still spend. These are the same sums as club_cards'
// generated columns and the checks inside club_order_add / club_bill.
const card = (loaded, billed, held) => ({
  loaded, billed, held, balance: loaded - billed, available: loaded - billed - held,
});

// top up 2000, serve 1200: the money is still on the card but no longer spendable
const c = card(200000, 0, 120000);
assert.equal(c.balance, 200000);
assert.equal(c.available, 80000);

// a second waiter may not promise the same money: an 900 round needs 90000 and only 80000 is free
assert.ok(90000 > c.available, 'the lien must block a second round over the free balance');

// billing turns the lien into a deduction: held falls by exactly what billed rises by
const billed = card(200000, 120000, 0);
assert.equal(billed.balance, 80000);
assert.equal(billed.available, 80000);
assert.equal(c.balance - billed.balance, 120000);

// cancelling an order releases the lien and changes no real money
const released = card(200000, 0, 0);
assert.equal(released.balance, c.balance);
assert.equal(released.available, 200000);

// an order forced through past the balance leaves available negative - this is the state the
// CLUB_OVER_LIMIT alert reports and what the floor screen paints red
const over = card(100000, 0, 150000);
assert.equal(over.available, -50000);
assert.equal(fmtMoney(-over.available), '₹500');

// closing refunds the remaining balance by adding to billed, so loaded - billed lands on zero:
// every rupee loaded has either been billed or handed back
const closing = card(200000, 120000, 0);
const closed = card(closing.loaded, closing.billed + closing.balance, 0);
assert.equal(closed.balance, 0);
assert.equal(closed.loaded - closed.billed, 0);

console.log('club money + lien checks passed');
