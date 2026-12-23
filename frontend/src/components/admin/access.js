// The shape the access editor works in, and how it maps to the API.
//   access = {
//     isMaster,
//     globalRoles: ['scanner'|'distributor'],          // event roles on every event
//     rows:     [{ eventId, roles: [...] }],           // event roles, per event
//     clubRows: [{ clubId,  roles: [...] }],           // club roles, per club
//   }
// Events and clubs are kept in separate lists all the way through, because they are separate
// permissions: nothing a person holds on an event grants them anything at a club.
//
// `world` ('events' | 'clubs' | undefined) is which side the screen is editing. It matters most in
// accessToBody: the API leaves out what it is not sent, so a one-world screen must OMIT the other
// world's key rather than send an empty list - otherwise saving someone's gate roles from the event
// screen would silently strip the job they do on a club floor.

export const emptyAccess = (events, clubs = [], world) => ({
  isMaster: false,
  globalRoles: [],
  rows: world === 'clubs' || !events.length ? [] : [{ eventId: events[0].id, roles: ['scanner'] }],
  clubRows: world === 'clubs' && clubs.length ? [{ clubId: clubs[0].id, roles: ['waiter'] }]
    : (!world && !events.length && clubs.length ? [{ clubId: clubs[0].id, roles: ['waiter'] }] : []),
});

export const accessFromUser = (u) => {
  const byEvent = new Map();
  for (const m of u.memberships || []) byEvent.set(m.eventId, [...(byEvent.get(m.eventId) || []), m.role]);
  const byClub = new Map();
  for (const m of u.clubMemberships || []) byClub.set(m.clubId, [...(byClub.get(m.clubId) || []), m.role]);
  return {
    isMaster: !!u.isMaster,
    globalRoles: u.globalRoles || [],
    rows: [...byEvent].map(([eventId, roles]) => ({ eventId, roles })),
    clubRows: [...byClub].map(([clubId, roles]) => ({ clubId, roles })),
  };
};

/**
 * Request body part for the API. Only what the screen is actually editing is included, because the
 * API leaves out what it is not sent:
 *
 *   - the world not being edited is omitted, so it is left alone rather than cleared;
 *   - `isMaster` and `globalRoles` are omitted unless the caller is a master, because the server
 *     refuses those keys from anyone else outright. Sending them "just in case" made every save by
 *     an event or club admin fail with 403.
 */
export function accessToBody(a, world, canMaster) {
  const body = {};
  if (canMaster) body.isMaster = a.isMaster;
  if (world !== 'clubs') {
    if (canMaster) body.globalRoles = a.isMaster ? [] : a.globalRoles;
    body.memberships = a.isMaster ? [] : a.rows.flatMap((r) => r.roles.map((role) => ({ eventId: r.eventId, role })));
  }
  if (world !== 'events') {
    body.clubMemberships = a.isMaster ? [] : (a.clubRows || []).flatMap((r) => r.roles.map((role) => ({ clubId: r.clubId, role })));
  }
  return body;
}

/** Has the person been given nothing at all on the side being edited? */
export function accessIsEmpty(a, world) {
  if (a.isMaster) return false;
  const noEvents = !a.globalRoles.length && !a.rows.some((r) => r.roles.length);
  const noClubs = !(a.clubRows || []).some((r) => r.roles.length);
  if (world === 'events') return noEvents;
  if (world === 'clubs') return noClubs;
  return noEvents && noClubs;
}
