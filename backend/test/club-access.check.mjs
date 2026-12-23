// Who may touch the money on a club card, and the wall between the two worlds.
// Run: node backend/test/club-access.check.mjs
//
// Two things are checked here, and both are the kind of bug that loses money quietly:
//
//  1. The till / waiter / biller split, so no single account can both put value on a card and
//     spend it.
//  2. That an EVENT role grants nothing at a CLUB and a club role nothing at the door. Before the
//     split, club tables hung off events and an event admin silently ran every floor on that event.
//
// The frontend helpers are checked against the backend ones throughout: if they ever disagree, the
// UI offers a button the server will refuse.
import assert from 'node:assert/strict';
import {
  ROLES, GLOBAL_ROLES, CLUB_ROLES, canTopUpClub, canOrderClub, canBillClub, canViewClub,
  canAuditClub, canSeatClub, canRunAuction,
  canAdminClub, canAdminEvent, canScanEvent, hasClubRoleAnywhere, adminClubIds, summaryRoles,
} from '../src/lib/access.js';
import * as ui from '../../frontend/src/lib/roles.js';
import { TICKET_FORMATS, CARD_FORMATS } from '../../frontend/src/lib/scanFormats.js';

const EV = '11111111-1111-1111-1111-111111111111';
const EV2 = '22222222-2222-2222-2222-222222222222';
const CLUB = '33333333-3333-3333-3333-333333333333';
const CLUB2 = '44444444-4444-4444-4444-444444444444';

/** A user as toPublic() builds them. */
const base = { isMaster: false, globalRoles: [], memberships: [], clubMemberships: [] };
/** Event roles on event EV. */
const onEvent = (...roles) => ({ ...base, memberships: roles.map((role) => ({ eventId: EV, role })) });
/** Club roles at club CLUB. */
const atClub = (...roles) => ({ ...base, clubMemberships: roles.map((role) => ({ clubId: CLUB, role })) });
const global = (...roles) => ({ ...base, globalRoles: roles });
const master = { ...base, isMaster: true };

// ── the two worlds have separate role vocabularies ────────────────────────
// The lists the UI offers must match the lists the server accepts, or the UI shows a role that
// cannot be saved.
assert.deepEqual([...ROLES], [...ui.ALL_ROLES], 'event role lists must match between backend and UI');
assert.deepEqual([...GLOBAL_ROLES], [...ui.GLOBAL_ROLES], 'global event-role lists must match');
assert.deepEqual([...CLUB_ROLES], [...ui.CLUB_ROLES], 'club role lists must match between backend and UI');

assert.deepEqual([...ROLES], ['admin', 'scanner', 'distributor'], 'an event is about the door only');
for (const r of ['till', 'waiter', 'biller']) {
  assert.ok(!ROLES.includes(r), `${r} must NOT be an event role any more`);
  assert.ok(!GLOBAL_ROLES.includes(r), `${r} must NOT be grantable across events`);
  assert.ok(CLUB_ROLES.includes(r), `${r} must be a club role`);
}
assert.ok(!CLUB_ROLES.includes('scanner'), 'scanner must NOT be a club role - there is no gate on a floor');
// The two names withdrawn by 20261024: 'writer' renamed to 'till', and 'distributor' dropped from
// the club world entirely because it only ever duplicated the till's single power under a name that
// means something unrelated at the door. If either comes back as a club role, a stale grant in the
// database would start being honoured again.
assert.ok(!CLUB_ROLES.includes('writer'), "'writer' is the old name for the till and must not be a club role");
assert.ok(!CLUB_ROLES.includes('distributor'), "'distributor' is an event role only - a club uses the till");
assert.ok(ROLES.includes('distributor'), 'distributor must still be an event role - only its club meaning was withdrawn');
assert.ok(!GLOBAL_ROLES.includes('admin'), 'admin must never be a global role - that is what master is for');
for (const r of CLUB_ROLES) {
  assert.ok(ui.ROLE_LABELS[r], `${r} needs a label`);
  assert.ok(ui.CLUB_ROLE_HINTS[r], `${r} needs an explanation in the club role picker`);
}
for (const r of ROLES) assert.ok(ui.ROLE_HINTS[r], `${r} needs an explanation in the event role picker`);

// ── each club job gets exactly its own power ──────────────────────────────
// `seat` is putting a guest's card on a table - counter work, because a table fills up as people
// arrive one card each. `audit` is reading the club's whole record, which is all `viewer` can do.
//                         topUp   order   bill   seat   audit
const EXPECT = {
  till:   [true,  false, false, true,  false],
  waiter: [false, true,  false, false, false],
  biller: [false, false, true,  false, false],
  viewer: [false, false, false, false, true],
  admin:  [true,  true,  true,  true,  true],    // the CLUB admin, not an event admin
  // Runs the auction and nothing else: no money on cards, no orders, no bills, no seating.
  auctioneer: [false, false, false, false, false],
};
for (const [role, [t, o, b, s_, a]] of Object.entries(EXPECT)) {
  const u = atClub(role);
  assert.equal(canTopUpClub(u, CLUB), t, `${role} top-up`);
  assert.equal(canOrderClub(u, CLUB), o, `${role} order`);
  assert.equal(canBillClub(u, CLUB), b, `${role} bill`);
  assert.equal(canSeatClub(u, CLUB), s_, `${role} seat`);
  assert.equal(canAuditClub(u, CLUB), a, `${role} audit`);
  assert.equal(ui.canTopUpClub(u, CLUB), t, `${role} top-up (UI)`);
  assert.equal(ui.canOrderClub(u, CLUB), o, `${role} order (UI)`);
  assert.equal(ui.canBillClub(u, CLUB), b, `${role} bill (UI)`);
  assert.equal(ui.canSeatClub(u, CLUB), s_, `${role} seat (UI)`);
  assert.equal(ui.canAuditClub(u, CLUB), a, `${role} audit (UI)`);
}

// Every club role must be in EXPECT: a role added without a row here would otherwise be granted
// whatever the helpers happen to give it, with nothing asserting what that should be.
assert.deepEqual([...CLUB_ROLES].sort(), Object.keys(EXPECT).sort(),
  'every club role needs a row in the capability matrix');

// The auction is its own power: admin and auctioneer run it, nobody else does.
for (const r of CLUB_ROLES) {
  assert.equal(canRunAuction(atClub(r), CLUB), r === 'admin' || r === 'auctioneer', `${r} run auction`);
  assert.equal(canRunAuction(atClub(r), CLUB2), false, `${r} runs no auction at another club`);
}
assert.equal(canAdminClub(atClub('auctioneer'), CLUB), false, 'an auctioneer is not a club admin');

// The read-only role, stated plainly: it reads everything and writes nothing.
const viewer = atClub('viewer');
assert.equal(canViewClub(viewer, CLUB), true, 'a viewer sees the floor');
assert.equal(canAuditClub(viewer, CLUB), true, 'a viewer reads the whole record');
for (const fn of [canTopUpClub, canOrderClub, canBillClub, canSeatClub, canAdminClub]) {
  assert.equal(fn(viewer, CLUB), false, 'a viewer must not be able to change anything');
}
assert.equal(canAuditClub(viewer, CLUB2), false, 'and only at the club they are a viewer of');
assert.deepEqual(ui.auditClubIds(viewer), [CLUB]);
assert.deepEqual(ui.auditClubIds(atClub('waiter')), [], 'a waiter reads no record');

// a waiter cannot bill their own round, and a biller cannot serve one
assert.equal(canBillClub(atClub('waiter'), CLUB), false);
assert.equal(canOrderClub(atClub('biller'), CLUB), false);
// nor can a waiter load the card they are spending from
assert.equal(canTopUpClub(atClub('waiter'), CLUB), false);

// ── the wall between the two worlds ───────────────────────────────────────
for (const r of ROLES) {
  const u = onEvent(r);
  assert.equal(canViewClub(u, CLUB), false, `an event ${r} must not see a club floor`);
  assert.equal(canTopUpClub(u, CLUB), false, `an event ${r} must not top up a card`);
  assert.equal(canOrderClub(u, CLUB), false, `an event ${r} must not serve against a card`);
  assert.equal(canBillClub(u, CLUB), false, `an event ${r} must not bill a card`);
  assert.equal(canAdminClub(u, CLUB), false, `an event ${r} must not run a club`);
  assert.equal(ui.canViewClub(u, CLUB), false, `an event ${r} must not see a club floor (UI)`);
  assert.equal(ui.canAdminClub(u, CLUB), false, `an event ${r} must not run a club (UI)`);
}
for (const r of CLUB_ROLES) {
  const u = atClub(r);
  assert.equal(canScanEvent(u, EV), false, `a club ${r} must not scan at a gate`);
  assert.equal(canAdminEvent(u, EV), false, `a club ${r} must not run an event`);
  assert.equal(ui.canScanEvent(u, EV), false, `a club ${r} must not scan at a gate (UI)`);
  assert.equal(ui.canAdminEvent(u, EV), false, `a club ${r} must not run an event (UI)`);
}
// a global event role is still only an event role
assert.equal(canViewClub(global('scanner', 'distributor'), CLUB), false, 'an all-events role grants nothing at a club');
assert.equal(ui.canViewClub(global('scanner', 'distributor'), CLUB), false);

// ── anyone with a floor job can read a card ───────────────────────────────
for (const r of CLUB_ROLES) {
  // The auctioneer is the one club role with no floor: tables, balances and the guest list (names,
  // phone numbers) are none of the auction's business.
  assert.equal(canViewClub(atClub(r), CLUB), r !== 'auctioneer', `${r} ${r === 'auctioneer' ? 'may NOT' : 'may'} see the floor`);
  assert.equal(ui.canViewClub(atClub(r), CLUB), r !== 'auctioneer', `${r} floor (UI)`);
}
assert.equal(canViewClub(base, CLUB), false, 'no role, no access');
assert.equal(ui.hasAnyClubRole(base), false, 'no club job means no Club workspace');
assert.equal(hasClubRoleAnywhere(base), false);
assert.equal(ui.hasAnyClubRole(atClub('waiter')), true);
assert.equal(hasClubRoleAnywhere(atClub('waiter')), true);
// and a pure club account must not be offered the events workspace
assert.equal(ui.hasAnyEventRole(atClub('waiter')), false);
assert.equal(ui.hasAnyEventRole(onEvent('scanner')), true);

// ── club roles do not leak across clubs ───────────────────────────────────
const waiterHere = atClub('waiter');
assert.equal(canOrderClub(waiterHere, CLUB), true);
assert.equal(canOrderClub(waiterHere, CLUB2), false, 'a waiter at one club is nobody at another');
assert.equal(canViewClub(waiterHere, CLUB2), false);
assert.equal(ui.canOrderClub(waiterHere, CLUB2), false);
// there is no "all clubs" role: only a master spans every club
assert.deepEqual(adminClubIds(atClub('admin')), [CLUB]);
assert.deepEqual(ui.adminClubIds(atClub('admin')), [CLUB]);
assert.equal(adminClubIds(master), null, 'a master spans every club');
assert.equal(ui.adminClubIds(master), null);

// ── master spans both worlds ──────────────────────────────────────────────
for (const fn of [canTopUpClub, canOrderClub, canBillClub, canViewClub, canAdminClub, canAuditClub, canSeatClub]) {
  assert.equal(fn(master, CLUB2), true, 'a master may do everything at every club');
}
// A grant under either withdrawn name must buy nothing. The migration rewrites the rows, but a row
// inserted by hand, restored from an old backup, or left by a half-applied deploy would still read
// 'writer' or 'distributor' - and the helpers must fail closed rather than quietly keep honouring it.
for (const stale of ['writer', 'distributor']) {
  const u = atClub(stale);
  assert.equal(canTopUpClub(u, CLUB), false, `a stale '${stale}' club grant must not be able to top up`);
  assert.equal(canViewClub(u, CLUB), false, `a stale '${stale}' club grant must not even see the floor`);
  assert.equal(ui.canTopUpClub(u, CLUB), false, `a stale '${stale}' club grant must not be able to top up (UI)`);
  assert.equal(ui.canViewClub(u, CLUB), false, `a stale '${stale}' club grant must not even see the floor (UI)`);
}

for (const fn of [canAdminEvent, canScanEvent]) {
  assert.equal(fn(master, EV2), true, 'a master may do everything on every event');
}
assert.equal(canAdminEvent(onEvent('admin'), EV), true);
assert.equal(canAdminEvent(onEvent('admin'), EV2), false, 'an event admin runs only their own event');
assert.equal(canAdminClub(atClub('admin'), CLUB), true);
assert.equal(canAdminClub(atClub('admin'), CLUB2), false, 'a club admin runs only their own club');

// only a club admin may force an order or bill past a card's balance
for (const r of ['till', 'waiter', 'biller']) {
  assert.equal(canAdminClub(atClub(r), CLUB), false, `${r} must not be able to authorise an overdraft`);
  assert.equal(ui.canAdminClub(atClub(r), CLUB), false, `${r} must not be able to authorise an overdraft (UI)`);
}

// ── the two cameras read different things ─────────────────────────────────
// The club moved to QR cards; the gate still reads whatever a promoter had printed. One shared
// scanner component serves both, so the lists are asserted here rather than left to a prop that
// nobody would notice going missing.
assert.deepEqual([...CARD_FORMATS], ['qr_code'], 'a table card is a QR code and nothing else');
assert.ok(TICKET_FORMATS.includes('qr_code'), 'the gate must still read QR');
for (const oneD of ['code_128', 'code_39', 'ean_13', 'itf']) {
  assert.ok(TICKET_FORMATS.includes(oneD), `the gate must still read ${oneD} - tickets arrive in it`);
  assert.ok(!CARD_FORMATS.includes(oneD), `the floor must not read ${oneD} - that is a gate symbology`);
}
assert.ok(Object.isFrozen(CARD_FORMATS) && Object.isFrozen(TICKET_FORMATS), 'both lists are shared module state, so they are frozen');

// ── a combined account gets the union across both worlds, not more ────────
const both = {
  ...base,
  memberships: [{ eventId: EV, role: 'scanner' }],
  clubMemberships: [{ clubId: CLUB, role: 'till' }, { clubId: CLUB, role: 'biller' }],
};
assert.equal(canScanEvent(both, EV), true);
assert.equal(canAdminEvent(both, EV), false);
assert.equal(canTopUpClub(both, CLUB), true);
assert.equal(canBillClub(both, CLUB), true);
assert.equal(canOrderClub(both, CLUB), false, 'holding two club roles does not imply a third');
assert.equal(canAdminClub(both, CLUB), false);

// ── the display summary spans both worlds ─────────────────────────────────
// It grants nothing, but a club-only account must still read as something rather than "no role".
assert.deepEqual(summaryRoles(false, [], [], [{ clubId: CLUB, role: 'waiter' }]), ['waiter']);
assert.deepEqual(summaryRoles(false, ['scanner'], [], [{ clubId: CLUB, role: 'biller' }]), ['scanner', 'biller']);
assert.deepEqual(summaryRoles(true, [], [], []), ['admin']);
assert.equal(ui.roleSummary(atClub('waiter')), 'Waiter');
assert.equal(ui.roleSummary(master), 'Master admin');
assert.equal(ui.roleSummary(base), 'No role');

// ── where each kind of account lands after signing in ─────────────────────
assert.equal(ui.homePath(onEvent('scanner')), '/scan', 'a gate scanner starts at the gate');
assert.equal(ui.homePath(onEvent('distributor')), '/send');
assert.equal(ui.homePath(atClub('waiter')), '/club', 'floor staff start on the floor, not at a gate');
assert.equal(ui.homePath(atClub('biller')), '/club');
assert.equal(ui.homePath(atClub('admin')), '/club');
assert.equal(ui.homePath(master), '/scan');
assert.equal(ui.homePath(null), '/login');

console.log('club access + world separation checks passed');
