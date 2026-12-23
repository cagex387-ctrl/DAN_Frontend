import express from 'express';
import bcrypt from 'bcryptjs';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { toPublic, invalidate, legacyColumns, PUBLIC_COLS } from '../lib/users.js';
import { ROLES, GLOBAL_ROLES, CLUB_ROLES, isMaster, adminEventIds, adminClubIds, hasRoleAnywhere, hasClubRoleAnywhere } from '../lib/access.js';
import { wrap, HttpError, isUuid, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';

// Masters manage every account. An event admin manages the people of the events they run, and a club admin the
// people at their clubs: each can add roles on what they run, reset those people's passwords and take them off,
// but never see anyone else, never touch a master, and never grant master or all-event roles.
// The two worlds are kept apart here too: an event admin cannot hand out a waiter's job, and a club admin
// cannot hand out a scanner's.
const router = express.Router();
// Anyone who runs an event or a club manages the people who work there; a master manages everyone.
router.use(requireAuth, (req, res, next) => {
  if (!hasRoleAnywhere(req.user, 'admin') && !hasClubRoleAnywhere(req.user, 'admin')) {
    return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
  }
  next();
});

const USERNAME_RE = /^[a-zA-Z0-9._@-]{3,50}$/;
const NIL = '00000000-0000-0000-0000-000000000000';

function validateBasics({ username, password, displayName }, { partial = false } = {}) {
  if (!partial || username !== undefined) {
    if (!USERNAME_RE.test(username || '')) throw new HttpError(400, 'Username must be 3-50 characters with no spaces (letters, numbers, . _ - @ only)');
  }
  if (!partial || password !== undefined) {
    if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
      throw new HttpError(400, 'Password must be 8 to 72 characters');
    }
  }
  if (displayName !== undefined && (!String(displayName).trim() || String(displayName).length > 60)) {
    throw new HttpError(400, 'Display name must be 1-60 characters');
  }
}

/**
 * Reads the access part of a request body. Returns only the parts that were sent (undefined = leave unchanged).
 *   isMaster: boolean            globalRoles: ['scanner'|'distributor']      memberships: [{ eventId, role }]
 * The older shape is still accepted: roles: [...] / role: '...' with an optional assignedEventId
 * (admin -> master; scanner/distributor -> that event, or every event when none is given).
 */
function parseAccess(body) {
  const out = {};
  if (body.isMaster !== undefined) out.isMaster = body.isMaster === true;
  if (body.globalRoles !== undefined) {
    if (!Array.isArray(body.globalRoles) || body.globalRoles.some((r) => !GLOBAL_ROLES.includes(r))) throw new HttpError(400, 'Invalid global roles');
    out.globalRoles = GLOBAL_ROLES.filter((r) => body.globalRoles.includes(r));
  }
  if (body.memberships !== undefined) {
    if (!Array.isArray(body.memberships)) throw new HttpError(400, 'memberships must be a list');
    const seen = new Set();
    out.memberships = [];
    for (const m of body.memberships) {
      if (!m || !isUuid(m.eventId) || !ROLES.includes(m.role)) throw new HttpError(400, 'Each membership needs an event and a role (admin, scanner or distributor)');
      const key = `${m.eventId}:${m.role}`;
      if (!seen.has(key)) { seen.add(key); out.memberships.push({ eventId: m.eventId, role: m.role }); }
    }
  }
  if (body.clubMemberships !== undefined) {
    if (!Array.isArray(body.clubMemberships)) throw new HttpError(400, 'clubMemberships must be a list');
    const seen = new Set();
    out.clubMemberships = [];
    for (const m of body.clubMemberships) {
      if (!m || !isUuid(m.clubId) || !CLUB_ROLES.includes(m.role)) throw new HttpError(400, `Each club role needs a club and one of: ${CLUB_ROLES.join(', ')}`);
      const key = `${m.clubId}:${m.role}`;
      if (!seen.has(key)) { seen.add(key); out.clubMemberships.push({ clubId: m.clubId, role: m.role }); }
    }
  }
  const legacy = body.roles !== undefined ? body.roles : body.role !== undefined ? [body.role] : undefined;
  if (legacy !== undefined && out.isMaster === undefined && out.globalRoles === undefined && out.memberships === undefined && out.clubMemberships === undefined) {
    if (!Array.isArray(legacy) || !legacy.length || legacy.some((r) => !ROLES.includes(r))) throw new HttpError(400, `Pick at least one role: ${ROLES.join(', ')}`);   // the older shape only ever meant event roles
    out.isMaster = legacy.includes('admin');
    const rest = legacy.filter((r) => r !== 'admin');
    if (body.assignedEventId && isUuid(body.assignedEventId)) { out.globalRoles = []; out.memberships = rest.map((role) => ({ eventId: body.assignedEventId, role })); }
    else { out.globalRoles = rest; out.memberships = []; }
  }
  return out;
}

const eventAdminScope = (req) => (isMaster(req.user) ? null : adminEventIds(req.user) || []);
const clubAdminScope = (req) => (isMaster(req.user) ? null : adminClubIds(req.user) || []);

async function loadUser(id) {
  const { data, error } = await supabase.from('app_users').select(PUBLIC_COLS).eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}

/** What the caller may see of a user: an admin only sees roles on the events / clubs they themselves run. */
function shape(row, scope, clubScope) {
  const pub = toPublic(row);
  if (scope) pub.memberships = pub.memberships.filter((m) => scope.includes(m.eventId));
  if (clubScope) pub.clubMemberships = pub.clubMemberships.filter((m) => clubScope.includes(m.clubId));
  return pub;
}

/** Does this person work ONLY inside what the caller runs? Their name and password are off limits otherwise. */
const withinScope = (pub, scope, clubScope) =>
  (!scope || pub.memberships.every((m) => scope.includes(m.eventId)))
  && (!clubScope || pub.clubMemberships.every((m) => clubScope.includes(m.clubId)))
  && !pub.globalRoles.length && !pub.isMaster;

async function countOtherMasters(id) {
  const { count } = await supabase.from('app_users').select('id', { count: 'exact', head: true }).eq('is_master', true).neq('id', id);
  return count || 0;
}

/**
 * Replace a user's roles inside what the caller runs (`scope` / `clubScope`; null = everything) and
 * refresh the display summary. Event roles and club roles are written independently, so an event
 * admin saving someone's gate roles cannot disturb that person's job on a club floor.
 */
async function writeAccess(userId, { isMaster: m, globalRoles, memberships, clubMemberships }, scope, clubScope) {
  if (memberships !== undefined) {
    let del = supabase.from('event_members').delete().eq('user_id', userId);
    if (scope) del = del.in('event_id', scope.length ? scope : [NIL]);
    const { error: delErr } = await del;
    if (delErr) throw delErr;
    const rows = memberships.filter((x) => !scope || scope.includes(x.eventId)).map((x) => ({ user_id: userId, event_id: x.eventId, role: x.role }));
    if (rows.length) {
      const { error } = await supabase.from('event_members').insert(rows);
      if (error) { if (error.code === '23503') throw new HttpError(400, 'That event does not exist'); throw error; }
    }
  }
  if (clubMemberships !== undefined) {
    let del = supabase.from('club_members').delete().eq('user_id', userId);
    if (clubScope) del = del.in('club_id', clubScope.length ? clubScope : [NIL]);
    const { error: delErr } = await del;
    if (delErr) throw delErr;
    const rows = clubMemberships.filter((x) => !clubScope || clubScope.includes(x.clubId)).map((x) => ({ user_id: userId, club_id: x.clubId, role: x.role }));
    if (rows.length) {
      const { error } = await supabase.from('club_members').insert(rows);
      if (error) { if (error.code === '23503') throw new HttpError(400, 'That club does not exist'); throw error; }
    }
  }
  const patch = {};
  if (m !== undefined) patch.is_master = m;
  if (globalRoles !== undefined) patch.global_roles = globalRoles;
  const row = await loadUser(userId);
  const pub = toPublic({ ...row, ...patch });
  Object.assign(patch, legacyColumns(pub));
  const { error } = await supabase.from('app_users').update(patch).eq('id', userId);
  if (error) throw error;
  invalidate(userId);
}

// GET /api/users?search=&page=&limit=
// GET /api/users?world=events|clubs - `world` narrows the list to the people who actually work in
// that one, so an event screen never shows a club's waiters and a club screen never shows gate
// scanners. Without it, everyone the caller can manage is listed.
router.get('/', wrap(async (req, res) => {
  const scope = eventAdminScope(req);
  const clubScope = clubAdminScope(req);
  const world = ['events', 'clubs'].includes(req.query.world) ? req.query.world : null;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));

  let q = supabase.from('app_users').select(PUBLIC_COLS, { count: 'exact' }).order('created_at', { ascending: true }).range((page - 1) * limit, page * limit - 1);

  // Which side(s) of the wall to look at: what the caller runs, narrowed by `world`.
  const useEvents = world !== 'clubs';
  const useClubs = world !== 'events';
  const limited = !!(scope || clubScope) || !!world;

  if (limited) {
    const ids = new Set();
    let unbounded = false;   // a master asking for one world: every member of it, not a fixed list

    if (useEvents) {
      if (scope === null) unbounded = true;                       // master: all events
      else if (scope?.length) {
        const { data, error } = await supabase.from('event_members').select('user_id').in('event_id', scope);
        if (error) throw error;
        data.forEach((m) => ids.add(m.user_id));
      }
    }
    if (useClubs) {
      if (clubScope === null) unbounded = true;                   // master: all clubs
      else if (clubScope?.length) {
        const { data, error } = await supabase.from('club_members').select('user_id').in('club_id', clubScope);
        if (error) throw error;
        data.forEach((m) => ids.add(m.user_id));
      }
    }

    if (unbounded) {
      // A master filtering by world: everyone who holds a membership on that side.
      const table = useEvents && !useClubs ? 'event_members' : 'club_members';
      if (world) {
        const { data, error } = await supabase.from(table).select('user_id');
        if (error) throw error;
        data.forEach((m) => ids.add(m.user_id));
        // masters belong to both worlds, so they stay in either list
        const { data: ms, error: mErr } = await supabase.from('app_users').select('id').eq('is_master', true);
        if (mErr) throw mErr;
        ms.forEach((u) => ids.add(u.id));
        if (!ids.size) return res.json({ users: [], total: 0, page, limit });
        q = q.in('id', [...ids]);
      }
      // no world filter + master = no narrowing at all
    } else {
      if (!ids.size) return res.json({ users: [], total: 0, page, limit });
      q = q.in('id', [...ids]);
      if (scope || clubScope) q = q.eq('is_master', false);
    }
  }
  const term = String(req.query.search || '').replace(/[,()%*\\:"']/g, ' ').trim().slice(0, 60);   // "_" stays: it is common in usernames (as a LIKE wildcard it only over-matches)
  if (term) q = q.or(`username.ilike.%${term}%,display_name.ilike.%${term}%`);
  const { data, error, count } = await q;
  if (error) throw error;
  res.json({ users: data.map((u) => shape(u, scope, clubScope)), total: count, page, limit });
}));

// POST /api/users — takes effect instantly (login works on the very next request)
router.post('/', wrap(async (req, res) => {
  const scope = eventAdminScope(req);
  const clubScope = clubAdminScope(req);
  const { username, password, displayName } = req.body || {};
  validateBasics({ username, password, displayName });
  const access = parseAccess(req.body || {});
  const a = {
    isMaster: !!access.isMaster, globalRoles: access.globalRoles || [],
    memberships: access.memberships || [], clubMemberships: access.clubMemberships || [],
  };
  if (!a.isMaster && !a.globalRoles.length && !a.memberships.length && !a.clubMemberships.length) {
    throw new HttpError(400, 'Give the user at least one role');
  }

  if (scope || clubScope) {   // not a master: only what they run, never master / all-event roles
    if (a.isMaster || a.globalRoles.length) throw new HttpError(403, 'Only a master admin can create master admins or all-event roles');
    if (a.memberships.some((m) => !scope?.includes(m.eventId))) throw new HttpError(403, 'You can only add people to events you administer');
    if (a.clubMemberships.some((m) => !clubScope?.includes(m.clubId))) throw new HttpError(403, 'You can only add people to clubs you administer');
  }

  const legacy = legacyColumns({ ...a });
  const { data, error } = await supabase.from('app_users').insert({
    username: username.trim(),
    password_hash: await bcrypt.hash(password, 10),
    display_name: (displayName || username).trim(),
    is_master: a.isMaster,
    global_roles: a.globalRoles,
    must_change_password: req.body?.mustChangePassword === true,
    ...legacy,
  }).select('id').single();
  if (error) {
    if (error.code === '23505') throw new HttpError(409, 'Username already exists');
    throw error;
  }
  try {
    await writeAccess(data.id, { memberships: a.memberships, clubMemberships: a.clubMemberships }, null, null);
  } catch (e) {
    await supabase.from('app_users').delete().eq('id', data.id);
    throw e;
  }
  const row = await loadUser(data.id);
  const eventId = a.memberships.length === 1 ? a.memberships[0].eventId : undefined;
  const clubId = a.clubMemberships.length === 1 ? a.clubMemberships[0].clubId : undefined;
  audit('USER_CREATE', { req, eventId, clubId, message: `Created "${row.username}" (${toPublic(row).roles.join(' + ') || 'no role'})`, meta: { userId: row.id, memberships: a.memberships, clubMemberships: a.clubMemberships } });
  res.status(201).json({ success: true, user: shape(row, scope, clubScope) });
}));

// PATCH /api/users/:id — name, password, master flag, global roles, event memberships (also the older role/assignedEventId shape)
router.patch('/:id', requireUuidParams('id'), wrap(async (req, res) => {
  const scope = eventAdminScope(req);
  const clubScope = clubAdminScope(req);
  const { password, displayName } = req.body || {};
  validateBasics({ password, displayName }, { partial: true });
  const access = parseAccess(req.body || {});

  const current = await loadUser(req.params.id);
  if (!current) throw new HttpError(404, 'User not found');
  const cur = toPublic(current);

  if (scope || clubScope) {
    const reachable = cur.memberships.some((m) => scope?.includes(m.eventId))
      || cur.clubMemberships.some((m) => clubScope?.includes(m.clubId));
    if (cur.isMaster || !reachable) throw new HttpError(404, 'User not found');
    if ((access.isMaster !== undefined) || (access.globalRoles !== undefined)) throw new HttpError(403, 'Only a master admin can change master or all-event roles');
    if (access.memberships?.some((m) => !scope?.includes(m.eventId))) throw new HttpError(403, 'You can only manage roles on events you administer');
    if (access.clubMemberships?.some((m) => !clubScope?.includes(m.clubId))) throw new HttpError(403, 'You can only manage roles at clubs you administer');
    // name / password belong to the account, so they may only be changed when the person works nowhere else
    if ((password !== undefined || displayName !== undefined) && !withinScope(cur, scope, clubScope)) {
      throw new HttpError(403, 'This person also works elsewhere, ask a master admin to change their password or name');
    }
  }

  // never leave the system without a master
  if (!scope && cur.isMaster && access.isMaster === false && !(await countOtherMasters(cur.id))) throw new HttpError(400, 'Cannot remove the last master admin.');

  const patch = {};
  if (password !== undefined) {
    patch.password_hash = await bcrypt.hash(password, 10);
    patch.must_change_password = req.body?.mustChangePassword === true;   // an admin-set password is temporary when asked to
  }
  if (displayName !== undefined) patch.display_name = displayName.trim();
  const hasAccess = access.isMaster !== undefined || access.globalRoles !== undefined || access.memberships !== undefined || access.clubMemberships !== undefined;
  if (!Object.keys(patch).length && !hasAccess) throw new HttpError(400, 'Nothing to update');

  if (Object.keys(patch).length) {
    const { error } = await supabase.from('app_users').update(patch).eq('id', cur.id);
    if (error) throw error;
  }
  if (hasAccess) await writeAccess(cur.id, access, scope, clubScope);
  invalidate(cur.id);

  const row = await loadUser(cur.id);
  const fields = [...Object.keys(patch).map((k) => (k === 'password_hash' ? 'password' : k)), ...Object.keys(access)];
  audit('USER_UPDATE', { req, eventId: scope?.length === 1 ? scope[0] : undefined, clubId: clubScope?.length === 1 ? clubScope[0] : undefined, message: `Updated "${row.username}"`, meta: { userId: row.id, fields } });
  res.json({ success: true, user: shape(row, scope, clubScope) });
}));

// DELETE /api/users/:id — master: deletes the account. An event or club admin: takes the person off
// what they run (the account itself goes only when nothing is left for it anywhere).
router.delete('/:id', requireUuidParams('id'), wrap(async (req, res) => {
  const scope = eventAdminScope(req);
  const clubScope = clubAdminScope(req);
  const target = await loadUser(req.params.id);
  if (!target) throw new HttpError(404, 'User not found');
  const pub = toPublic(target);
  if (pub.id === req.user.id) throw new HttpError(400, 'You cannot delete your own account.');

  if (!scope && !clubScope) {
    if (pub.isMaster && !(await countOtherMasters(pub.id))) throw new HttpError(400, 'Cannot remove the last master admin.');
    const { error } = await supabase.from('app_users').delete().eq('id', pub.id);
    if (error) throw error;
    invalidate(pub.id);
    audit('USER_DELETE', { req, message: `Deleted "${pub.username}"`, meta: { userId: pub.id } });
    return res.json({ success: true, deleted: true });
  }

  const reachable = pub.memberships.some((m) => scope?.includes(m.eventId))
    || pub.clubMemberships.some((m) => clubScope?.includes(m.clubId));
  if (pub.isMaster || !reachable) throw new HttpError(404, 'User not found');

  // Take them off everything the caller runs, on both sides.
  if (scope?.length) {
    const { error } = await supabase.from('event_members').delete().eq('user_id', pub.id).in('event_id', scope);
    if (error) throw error;
  }
  if (clubScope?.length) {
    const { error } = await supabase.from('club_members').delete().eq('user_id', pub.id).in('club_id', clubScope);
    if (error) throw error;
  }

  // The account itself only goes when the person is left with no work anywhere.
  const leftEvents = pub.memberships.filter((m) => !scope?.includes(m.eventId));
  const leftClubs = pub.clubMemberships.filter((m) => !clubScope?.includes(m.clubId));
  const deleted = !leftEvents.length && !leftClubs.length && !pub.globalRoles.length;
  if (deleted) {
    const { error } = await supabase.from('app_users').delete().eq('id', pub.id);
    if (error) throw error;
  } else {
    await writeAccess(pub.id, {}, scope, clubScope);
  }
  invalidate(pub.id);
  audit('USER_DELETE', { req, eventId: scope?.length === 1 ? scope[0] : undefined, clubId: clubScope?.length === 1 ? clubScope[0] : undefined, message: `${deleted ? 'Deleted' : 'Removed from what you run'} "${pub.username}"`, meta: { userId: pub.id, deleted } });
  res.json({ success: true, deleted });
}));

export default router;
