// What a signed-in user may do. There are two separate worlds and a role in one says nothing about
// the other, which is why the helpers come in two sets:
//
//   EVENTS - the ticketed door: tickets, scanning, check-in, WhatsApp tickets.
//            isMaster, globalRoles: ['scanner'|'distributor'], memberships: [{ eventId, role }]
//   CLUBS  - the floor: tables, cards, orders, bills.  Roles: admin / till / waiter / biller / viewer.
//            clubMemberships: [{ clubId, role }]
//
// A master admin can do everything in both. The server enforces all of this; these helpers only
// decide what to show.
// One label map for both worlds. `distributor` is an EVENT role only - it used to be a club role
// as well, where it merely duplicated the till's one power under a name that meant something else
// entirely on the door side.
export const ROLE_LABELS = {
  admin: 'Admin', scanner: 'Scanner', distributor: 'Distributor',
  till: 'Till', waiter: 'Waiter', biller: 'Biller', viewer: 'Viewer', auctioneer: 'Auctioneer',
};

// ── Events ─────────────────────────────────────────────────────────────────
export const ALL_ROLES = ['admin', 'scanner', 'distributor'];
/** Event roles that can be granted across every event (admin is master-only). */
export const GLOBAL_ROLES = ['scanner', 'distributor'];
export const ROLE_HINTS = {
  admin: 'runs the event: tickets, reports, people',
  scanner: 'scans tickets at the gate',
  distributor: 'sends WhatsApp tickets',
};

// ── Clubs ──────────────────────────────────────────────────────────────────
export const CLUB_ROLES = ['admin', 'till', 'waiter', 'biller', 'viewer', 'auctioneer'];
/**
 * The roles that are a job ON THE FLOOR. `auctioneer` is a club role but not a floor one: it runs
 * the auction and can reach nothing else - not the tables, not a balance, and above all not the
 * guest list with its names and phone numbers. Mirrors FLOOR_ROLES in backend/src/lib/access.js,
 * which is where it is actually enforced.
 */
export const FLOOR_ROLES = ['admin', 'till', 'waiter', 'biller', 'viewer'];
export const CLUB_ROLE_HINTS = {
  admin: 'runs the club: tables, cards, menu, settings',
  till: 'takes the money, puts it on a card, seats it at a table',
  waiter: 'assigns items to a card',
  biller: 'bills a card or a whole table',
  viewer: 'sees everything at the club and changes nothing',
  auctioneer: 'runs the silent auction and nothing else — the role to sign the projector in with',
};

// A session saved by an older version only has { role, assignedEventId }.
function normalise(user) {
  if (!user) return { isMaster: false, globalRoles: [], memberships: [], clubMemberships: [] };
  if (user.isMaster !== undefined || user.memberships) {
    return {
      isMaster: !!user.isMaster,
      globalRoles: user.globalRoles || [],
      memberships: user.memberships || [],
      clubMemberships: user.clubMemberships || [],
    };
  }
  const roles = user.roles?.length ? user.roles : user.role ? [user.role] : [];
  const rest = roles.filter((r) => r !== 'admin');
  return {
    isMaster: roles.includes('admin'),
    globalRoles: user.assignedEventId ? [] : rest,
    memberships: user.assignedEventId ? rest.map((role) => ({ eventId: user.assignedEventId, role })) : [],
    clubMemberships: [],
  };
}

export const isMaster = (user) => normalise(user).isMaster;

// ── Event permissions ──────────────────────────────────────────────────────

/** Roles held on one event. */
export function eventRoles(user, eventId) {
  const a = normalise(user);
  if (a.isMaster) return new Set(ALL_ROLES);
  const out = new Set(a.globalRoles);
  for (const m of a.memberships) if (m.eventId === eventId) out.add(m.role);
  return out;
}
export const hasEventRole = (user, eventId, ...roles) => { const have = eventRoles(user, eventId); return roles.some((r) => have.has(r)); };
export const canAdminEvent = (user, eventId) => hasEventRole(user, eventId, 'admin');
export const canScanEvent = (user, eventId) => hasEventRole(user, eventId, 'admin', 'scanner');
export const canDistributeEvent = (user, eventId) => hasEventRole(user, eventId, 'admin', 'distributor');

/** Does the user hold one of these event roles on at least one event (or globally)? */
export function hasRole(user, ...wanted) {
  const a = normalise(user);
  if (a.isMaster) return true;
  return wanted.some((r) => a.globalRoles.includes(r) || a.memberships.some((m) => m.role === r));
}

/** Event ids where the user holds one of the roles; null = every event. */
export function eventIdsFor(user, ...roles) {
  const a = normalise(user);
  if (a.isMaster || roles.some((r) => a.globalRoles.includes(r))) return null;
  return [...new Set(a.memberships.filter((m) => roles.includes(m.role)).map((m) => m.eventId))];
}
export const adminEventIds = (user) => eventIdsFor(user, 'admin');

// ── Club permissions ───────────────────────────────────────────────────────
// Money is split on purpose: whoever loads a card never spends it, and neither of them settles the bill.

/** Roles held at one club. */
export function clubRoles(user, clubId) {
  const a = normalise(user);
  if (a.isMaster) return new Set(CLUB_ROLES);
  const out = new Set();
  for (const m of a.clubMemberships) if (m.clubId === clubId) out.add(m.role);
  return out;
}
export const hasClubRoleAt = (user, clubId, ...roles) => { const have = clubRoles(user, clubId); return roles.some((r) => have.has(r)); };
export const canAdminClub = (user, clubId) => hasClubRoleAt(user, clubId, 'admin');
export const canTopUpClub = (user, clubId) => hasClubRoleAt(user, clubId, 'admin', 'till');
export const canOrderClub = (user, clubId) => hasClubRoleAt(user, clubId, 'admin', 'waiter');
export const canBillClub = (user, clubId) => hasClubRoleAt(user, clubId, 'admin', 'biller');
export const canViewClub = (user, clubId) => hasClubRoleAt(user, clubId, ...FLOOR_ROLES);
/** Read the club's whole record - every table, every card, the night's report and the exports. */
export const canAuditClub = (user, clubId) => hasClubRoleAt(user, clubId, 'admin', 'viewer');
/** Put a guest's card on a table: counter work, because a table fills up as people arrive. */
export const canSeatClub = (user, clubId) => hasClubRoleAt(user, clubId, 'admin', 'till', 'waiter');
/** Run the auction: the queue, the clock, the bids, the hammer price. */
export const canRunAuction = (user, clubId) => hasClubRoleAt(user, clubId, 'admin', 'auctioneer');

/** Does this person have any job at any club? Decides whether the Club workspace is offered at all. */
export function hasAnyClubRole(user, ...wanted) {
  const a = normalise(user);
  if (a.isMaster) return true;
  const want = wanted.length ? wanted : CLUB_ROLES;
  return a.clubMemberships.some((m) => want.includes(m.role));
}
/** Does this person have any job on any event? */
export const hasAnyEventRole = (user) => hasRole(user, ...ALL_ROLES);

/** Club ids where the user holds one of the roles; null = every club (master). */
export function clubIdsFor(user, ...roles) {
  const a = normalise(user);
  if (a.isMaster) return null;
  const want = roles.length ? roles : CLUB_ROLES;
  return [...new Set(a.clubMemberships.filter((m) => want.includes(m.role)).map((m) => m.clubId))];
}
export const adminClubIds = (user) => clubIdsFor(user, 'admin');
/** Clubs whose whole record this person may read: the ones they run, plus the ones they view. */
export const auditClubIds = (user) => clubIdsFor(user, 'admin', 'viewer');
/** Clubs whose auction this person may run. */
export const auctionClubIds = (user) => clubIdsFor(user, 'admin', 'auctioneer');
/** Clubs where this person has a job on the FLOOR - decides whether /club is any use to them. */
export const floorClubIds = (user) => clubIdsFor(user, ...FLOOR_ROLES);

// ── Display ────────────────────────────────────────────────────────────────

/** Short list of roles for display, e.g. "Master admin", or "Scanner · Waiter". */
export function roleSummary(user) {
  const a = normalise(user);
  if (a.isMaster) return 'Master admin';
  const set = new Set([...a.globalRoles, ...a.memberships.map((m) => m.role), ...a.clubMemberships.map((m) => m.role)]);
  return [...new Set([...ALL_ROLES, ...CLUB_ROLES])].filter((r) => set.has(r)).map((r) => ROLE_LABELS[r]).join(' · ') || 'No role';
}

/**
 * Where a user lands after signing in: whichever world they actually work in. Someone who only
 * waits tables should never see a gate scanner, and someone who only scans should never see a floor.
 */
export const homePath = (user) => {
  if (hasRole(user, 'admin', 'scanner')) return '/scan';
  if (hasRole(user, 'distributor')) return '/send';
  if (hasAnyClubRole(user, ...FLOOR_ROLES)) return '/club';
  // An auctioneer has no floor to land on: /club would be an empty room. The auction is their
  // whole job, and it is also what the projector signs in to show.
  if (hasAnyClubRole(user, 'auctioneer')) return '/club/manage/auction';
  return '/login';
};
