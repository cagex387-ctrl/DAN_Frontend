import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth, requireMaster } from '../middleware/auth.js';
import { isMaster, canAdminClub, canAuditClub, canRunAuction, visibleClubIds, adminClubIds } from '../lib/access.js';
import { wrap, HttpError, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { invalidate } from '../lib/users.js';

// Clubs themselves: the venues whose floors the club routes work on. A club is nothing to do with
// an event - it runs night after night, with its own tables, cards, menu and staff.
const router = express.Router();
router.use(requireAuth);

// `currency` rides along so the floor and the till can format money straight away: the settings
// endpoint is admin-only, and a waiter still has to read a price.
const shape = (c) => ({
  id: c.id, name: c.name, venue: c.venue, active: c.active, createdAt: c.created_at,
  currency: c.club_settings?.currency || 'INR',
  // The trading day. A club's night crosses midnight, so the date a night belongs to is the local
  // date shifted back by dayCutoverHour: with 6, anything before 06:00 is still last night.
  timezone: c.timezone || 'Asia/Kolkata',
  dayCutoverHour: c.day_cutover_hour ?? 6,
});
const BASE_COLS = 'id, name, venue, active, created_at, club_settings(currency)';
const SELECT = 'id, name, venue, active, created_at, timezone, day_cutover_hour, club_settings(currency)';

// The trading-day columns arrive with the club-sessions migration. A deploy can reach the servers
// before the migration reaches the database, and a club list that 500s takes the whole floor down
// with it - so the first time those columns are missing, fall back to the old shape and carry the
// defaults. `shape` already supplies them, and the flag flips back nowhere: once the migration lands
// a restart picks the real columns up, and until then nobody is locked out of their own club.
let hasTradingDay = true;
async function selectClubs(build) {
  if (hasTradingDay) {
    const r = await build(SELECT);
    if (!r.error || !/column .* does not exist|day_cutover_hour|timezone/i.test(r.error.message || '')) return r;
    hasTradingDay = false;
    console.warn('[clubs] no trading-day columns yet - run the club-sessions migration');
  }
  return build(BASE_COLS);
}

const str = (v, max) => String(v ?? '').trim().slice(0, max);

// The timezone decides which night every rupee is filed under, so a typo here would misfile a whole
// evening. Checked against the platform's own IANA list rather than a regex.
const ZONES = (() => {
  try { return new Set(Intl.supportedValuesOf('timeZone')); } catch { return null; }
})();
function readZone(v) {
  const tz = str(v, 64);
  if (!tz) throw new HttpError(400, 'timezone cannot be blank');
  if (ZONES ? !ZONES.has(tz) : !/^[A-Za-z][A-Za-z0-9+_-]*(\/[A-Za-z0-9+._-]+)+$/.test(tz)) {
    throw new HttpError(400, `"${tz}" is not an IANA timezone name, such as Asia/Kolkata`);
  }
  return tz;
}
function readCutover(v) {
  const h = Number(v);
  if (!Number.isInteger(h) || h < 0 || h > 23) {
    throw new HttpError(400, 'dayCutoverHour must be a whole hour from 0 to 23');
  }
  return h;
}

// GET /api/clubs - the clubs this person works at (a master sees every one).
router.get('/', wrap(async (req, res) => {
  const ids = visibleClubIds(req.user);
  if (ids && !ids.length) return res.json({ clubs: [] });
  const { data, error } = await selectClubs((cols) => {
    let q = supabase.from('clubs').select(cols).order('name');
    if (ids) q = q.in('id', ids);
    return q;
  });
  if (error) throw error;
  // Tell the UI which of them this person can set up, and which they can merely read, so it can
  // show the right tabs. A viewer gets canAudit without canAdmin: the set-up screens open for them
  // read-only rather than not at all.
  const adminIds = adminClubIds(req.user);
  res.json({
    clubs: data.map((c) => ({
      ...shape(c),
      canAdmin: adminIds === null || adminIds.includes(c.id),
      canAudit: canAuditClub(req.user, c.id),
      // An auctioneer gets neither of the above and still needs the club in their list: the
      // Auction tab is the whole of their job.
      canAuction: canRunAuction(req.user, c.id),
    })),
  });
}));

// POST /api/clubs - only a master creates a club, the same rule as events.
router.post('/', requireMaster, wrap(async (req, res) => {
  const name = str(req.body?.name, 80);
  if (!name) throw new HttpError(400, 'The club needs a name');
  const row = {
    name, venue: str(req.body?.venue, 120) || null,
    created_by: req.user.displayName || req.user.username,
    ...(req.body?.timezone !== undefined ? { timezone: readZone(req.body.timezone) } : {}),
    ...(req.body?.dayCutoverHour !== undefined ? { day_cutover_hour: readCutover(req.body.dayCutoverHour) } : {}),
  };
  const { data, error } = await selectClubs((cols) =>
    supabase.from('clubs').insert(row).select(cols).maybeSingle());
  if (error) throw error.code === '23505' ? new HttpError(409, `A club called ${name} already exists`) : error;
  audit('CLUB_CREATE', { req, message: `Club "${name}" created`, meta: { clubId: data.id } });
  res.status(201).json({ club: { ...shape(data), canAdmin: true, canAudit: true, canAuction: true } });
}));

// PATCH /api/clubs/:clubId - a club admin may rename their own club or close it for the season.
router.patch('/:clubId', requireUuidParams('clubId'), wrap(async (req, res) => {
  if (!canAdminClub(req.user, req.params.clubId)) throw new HttpError(403, 'Forbidden: you do not run this club');
  const patch = {};
  if (req.body?.name !== undefined) {
    patch.name = str(req.body.name, 80);
    if (!patch.name) throw new HttpError(400, 'The club needs a name');
  }
  if (req.body?.venue !== undefined) patch.venue = str(req.body.venue, 120) || null;
  if (req.body?.active !== undefined) patch.active = req.body.active === true;
  if (req.body?.timezone !== undefined) patch.timezone = readZone(req.body.timezone);
  if (req.body?.dayCutoverHour !== undefined) patch.day_cutover_hour = readCutover(req.body.dayCutoverHour);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change');

  const { data, error } = await selectClubs((cols) =>
    supabase.from('clubs').update(patch).eq('id', req.params.clubId).select(cols).maybeSingle());
  if (error) throw error.code === '23505' ? new HttpError(409, 'Another club already has that name') : error;
  if (!data) throw new HttpError(404, 'Club not found');
  audit('CLUB_UPDATE', { req, clubId: data.id, message: `Club "${data.name}" updated`, meta: patch });
  res.json({ club: { ...shape(data), canAdmin: true, canAudit: true, canAuction: true } });
}));

// DELETE /api/clubs/:clubId - master only, and never while money is still on a card.
router.delete('/:clubId', requireUuidParams('clubId'), requireMaster, wrap(async (req, res) => {
  const { clubId } = req.params;
  const { data: live, error: lErr } = await supabase.from('club_cards')
    .select('card_code, held_minor, balance_minor').eq('club_id', clubId)
    .or('held_minor.gt.0,balance_minor.neq.0').limit(1);
  if (lErr) throw lErr;
  if (live?.length) {
    throw new HttpError(409, `Card ${live[0].card_code} still has an open tab. Settle every card before deleting this club.`);
  }
  const { data, error } = await supabase.from('clubs').delete().eq('id', clubId).select('name').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Club not found');
  invalidate();   // memberships went with it
  audit('CLUB_DELETE', { level: 'warn', req, message: `Club "${data.name}" deleted`, meta: { clubId } });
  res.json({ ok: true });
}));

// GET /api/clubs/:clubId/members - who works here (club admins and masters).
router.get('/:clubId/members', requireUuidParams('clubId'), wrap(async (req, res) => {
  if (!canAdminClub(req.user, req.params.clubId)) throw new HttpError(403, 'Forbidden: you do not run this club');
  const { data, error } = await supabase.from('club_members')
    .select('role, app_users(id, username, display_name, is_master)').eq('club_id', req.params.clubId);
  if (error) throw error;
  const by = new Map();
  for (const m of data) {
    const u = m.app_users;
    if (!u) continue;
    if (!by.has(u.id)) by.set(u.id, { id: u.id, username: u.username, displayName: u.display_name, isMaster: u.is_master, roles: [] });
    by.get(u.id).roles.push(m.role);
  }
  res.json({ members: [...by.values()].sort((a, b) => a.username.localeCompare(b.username)) });
}));

export { isMaster };
export default router;
