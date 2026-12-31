// Who may do what. Pure functions over the user object built by toPublic() (lib/users.js):
//   { isMaster, globalRoles: ['scanner'|'distributor'], memberships: [{ eventId, role }],
//     clubMemberships: [{ clubId, role }] }
//
// There are two separate worlds, and a role in one says nothing about the other:
//   EVENTS - the ticketed door: tickets, scanning, check-in, WhatsApp tickets.
//            Roles: admin / scanner / distributor, per event, or scanner / distributor on all events.
//   CLUBS  - the floor: tables, cards, orders, bills.
//            Roles: admin / till / waiter / biller / viewer, per club.
//
// A master admin can do everything in both, and is the only one who creates events and clubs.
export const ROLES = ['admin', 'scanner', 'distributor'];
export const GLOBAL_ROLES = ['scanner', 'distributor'];
export const CLUB_ROLES = ['admin', 'till', 'waiter', 'biller', 'viewer', 'auctioneer'];
/**
 * The roles that are a job ON THE FLOOR, and so may read tables, cards and guests.
 *
 * `auctioneer` is a club role but is NOT one of these, and that distinction is the whole point of
 * the role: the person running the auction gets every auction power an admin has and no way at
 * all to the bar - not the tables, not a balance, and above all not the guest list, which carries
 * names and phone numbers. Keeping this list separate from CLUB_ROLES is what stops a future role
 * being handed the floor by accident simply because somebody appended it to the array above.
 */
export const FLOOR_ROLES = ['admin', 'till', 'waiter', 'biller', 'viewer'];
/** Every role name either side can grant - used for the display summary on an account. */
export const ALL_ROLE_NAMES = [...new Set([...ROLES, ...CLUB_ROLES])];

export const isMaster = (u) => !!u?.isMaster;

// ── Events ─────────────────────────────────────────────────────────────────

/** The roles a user holds on one event. */
export function eventRoles(u, eventId) {
  if (isMaster(u)) return new Set(ROLES);
  const out = new Set(u?.globalRoles || []);
  for (const m of u?.memberships || []) if (m.eventId === eventId) out.add(m.role);
  return out;
}
export const hasEventRole = (u, eventId, ...roles) => { const have = eventRoles(u, eventId); return roles.some((r) => have.has(r)); };
export const canAdminEvent = (u, eventId) => hasEventRole(u, eventId, 'admin');
export const canScanEvent = (u, eventId) => hasEventRole(u, eventId, 'admin', 'scanner');
export const canDistributeEvent = (u, eventId) => hasEventRole(u, eventId, 'admin', 'distributor');

/** Does the user hold any of these event roles on at least one event (or globally)? */
export function hasRoleAnywhere(u, ...roles) {
  if (isMaster(u)) return true;
  return roles.some((r) => (u?.globalRoles || []).includes(r) || (u?.memberships || []).some((m) => m.role === r));
}

/** Event ids where the user holds one of `roles`. null = every event (master, or a global role among them). */
export function eventIdsFor(u, ...roles) {
  if (isMaster(u) || roles.some((r) => (u?.globalRoles || []).includes(r))) return null;
  return [...new Set((u?.memberships || []).filter((m) => roles.includes(m.role)).map((m) => m.eventId))];
}
export const adminEventIds = (u) => eventIdsFor(u, 'admin');
/** Every event the user can see at all. */
export const visibleEventIds = (u) => eventIdsFor(u, ...ROLES);

// ── Clubs ──────────────────────────────────────────────────────────────────
// There is no "all clubs" role: a master already covers every club, and a venue has few of them,
// so every other club role is an explicit membership. That keeps the money trail unambiguous.

/** The roles a user holds at one club. */
export function clubRoles(u, clubId) {
  if (isMaster(u)) return new Set(CLUB_ROLES);
  const out = new Set();
  for (const m of u?.clubMemberships || []) if (m.clubId === clubId) out.add(m.role);
  return out;
}
export const hasClubRole = (u, clubId, ...roles) => { const have = clubRoles(u, clubId); return roles.some((r) => have.has(r)); };

// The money split: whoever loads a card never spends it, and neither of them settles the bill.
export const canAdminClub = (u, clubId) => hasClubRole(u, clubId, 'admin');
export const canTopUpClub = (u, clubId) => hasClubRole(u, clubId, 'admin', 'till');
export const canOrderClub = (u, clubId) => hasClubRole(u, clubId, 'admin', 'waiter');
export const canBillClub = (u, clubId) => hasClubRole(u, clubId, 'admin', 'biller');
/** Anyone with a job on the floor may see the tables and a card's balance. */
export const canViewClub = (u, clubId) => hasClubRole(u, clubId, ...FLOOR_ROLES);

/**
 * Read the club's whole record, not just your own corner of it: every table, every card, the
 * night's report and the exports. `viewer` exists for exactly this and can do nothing else, which
 * is what makes it safe to hand to an owner or an accountant.
 */
export const canAuditClub = (u, clubId) => hasClubRole(u, clubId, 'admin', 'viewer');
/**
 * Put a guest's card on a table. Each person carries their own card, so a table fills up as people
 * arrive - which is counter work, not an admin errand. A waiter still cannot seat: they assign items
 * to a card that is already there.
 */
export const canSeatClub = (u, clubId) => hasClubRole(u, clubId, 'admin', 'till', 'waiter');

/**
 * The auction, end to end: build the queue, open and close a lot, retract a bid, read the figures
 * and take the hammer price. An `auctioneer` has exactly what an admin has HERE and nothing
 * anywhere else - that is what the venue asked for, and it is safe to grant precisely because
 * auction money never touches a card (see CLUB_TABLES.md).
 */
export const canRunAuction = (u, clubId) => hasClubRole(u, clubId, 'admin', 'auctioneer');

/** Does the user hold any of these club roles at some club? */
export function hasClubRoleAnywhere(u, ...roles) {
  if (isMaster(u)) return true;
  const want = roles.length ? roles : CLUB_ROLES;
  return (u?.clubMemberships || []).some((m) => want.includes(m.role));
}

/** Club ids where the user holds one of `roles`. null = every club (master). */
export function clubIdsFor(u, ...roles) {
  if (isMaster(u)) return null;
  const want = roles.length ? roles : CLUB_ROLES;
  return [...new Set((u?.clubMemberships || []).filter((m) => want.includes(m.role)).map((m) => m.clubId))];
}
export const adminClubIds = (u) => clubIdsFor(u, 'admin');
/** Every club the user can see at all. */
export const visibleClubIds = (u) => clubIdsFor(u);

// ── Display summary ────────────────────────────────────────────────────────
/**
 * The older `role` / `roles` columns, kept only so an account shows something sensible in a list.
 * It spans both worlds, so a club-only waiter still reads "Waiter" instead of nothing. It grants
 * nothing: every real decision above goes through memberships.
 */
export function summaryRoles(isM, globalRoles, memberships, clubMemberships) {
  const set = new Set([
    ...(globalRoles || []),
    ...(memberships || []).map((m) => m.role),
    ...(clubMemberships || []).map((m) => m.role),
  ]);
  if (isM) set.add('admin');
  return ALL_ROLE_NAMES.filter((r) => set.has(r));
}
export const primaryRole = (roles) => ALL_ROLE_NAMES.find((r) => roles?.includes(r)) || 'scanner';
