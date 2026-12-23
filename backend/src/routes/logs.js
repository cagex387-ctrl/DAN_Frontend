import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { wrap, isUuid } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { sendCsv } from '../lib/csv.js';
import { adminEventIds, adminClubIds, hasRoleAnywhere, hasClubRoleAnywhere } from '../lib/access.js';

const router = express.Router();
router.use(requireAuth);

// POST /api/logs/client — frontend reports runtime errors (any signed-in user)
router.post('/client', wrap(async (req, res) => {
  const { message, stack, url } = req.body || {};
  audit('CLIENT_ERROR', {
    level: 'error', req,
    message: String(message || 'Unknown client error').slice(0, 300),
    meta: { stack: String(stack || '').slice(0, 1500), url: String(url || '').slice(0, 200), ua: req.get('user-agent') },
  });
  res.status(204).end();
}));

// Everything below: admins. A master sees every row; an event admin sees their events' rows and a
// club admin their clubs' rows, which is what scoped() works out.
router.use((req, res, next) => {
  if (!hasRoleAnywhere(req.user, 'admin') && !hasClubRoleAnywhere(req.user, 'admin')) {
    return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
  }
  next();
});

const safe = (s) => String(s).replace(/[,()%*\\_:"']/g, ' ').trim().slice(0, 60);

const NIL = '00000000-0000-0000-0000-000000000000';

/**
 * What of the log an admin may read. A master sees everything. Anyone else sees the rows belonging
 * to the events they run plus the rows belonging to the clubs they run - and nothing else, so rows
 * with neither (sign-ins, server errors) stay master-only.
 */
function scoped(q, user) {
  const eventIds = adminEventIds(user);
  const clubIds = adminClubIds(user);
  if (eventIds === null && clubIds === null) return q;            // master
  const parts = [];
  if (eventIds === null) parts.push('event_id.not.is.null');      // every event, via a global role
  else if (eventIds.length) parts.push(`event_id.in.(${eventIds.join(',')})`);
  if (clubIds === null) parts.push('club_id.not.is.null');
  else if (clubIds.length) parts.push(`club_id.in.(${clubIds.join(',')})`);
  if (!parts.length) return q.eq('event_id', NIL);                // runs nothing: show nothing
  return q.or(parts.join(','));
}

function filtered(q, query, user) {
  q = scoped(q, user);
  if (['info', 'warn', 'error'].includes(query.level)) q = q.eq('level', query.level);
  if (query.action && /^[A-Z_]{2,32}$/.test(query.action)) q = q.eq('action', query.action);
  if (isUuid(query.eventId)) q = q.eq('event_id', query.eventId);
  if (isUuid(query.clubId)) q = q.eq('club_id', query.clubId);
  if (query.since && !Number.isNaN(Date.parse(query.since))) q = q.gte('ts', query.since);
  if (query.until && !Number.isNaN(Date.parse(query.until))) q = q.lte('ts', query.until);
  const s = query.search ? safe(query.search) : '';
  if (s) q = q.or(`message.ilike.%${s}%,ticket_code.ilike.%${s}%,actor_name.ilike.%${s}%`);
  return q;
}

// GET /api/logs?level=&action=&eventId=&clubId=&search=&since=&until=&page=&limit=
router.get('/', wrap(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const offset = (page - 1) * limit;
  const q = filtered(supabase.from('audit_logs').select('*', { count: 'exact' }).order('ts', { ascending: false }).range(offset, offset + limit - 1), req.query, req.user);
  const { data, error, count } = await q;
  if (error) throw error;
  res.json({ logs: data, total: count, page, limit });
}));

// GET /api/logs/export - same filters, CSV, up to 20,000 newest rows
router.get('/export', wrap(async (req, res) => {
  const rows = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await filtered(
      supabase.from('audit_logs').select('ts, level, action, actor_name, event_id, club_id, ticket_code, message, ip').order('ts', { ascending: false }).range(from, from + 999),
      req.query, req.user);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  audit('REPORT_EXPORT', { req, message: `Exported ${rows.length} log rows` });
  sendCsv(res, 'logs.csv', ['time', 'level', 'action', 'by', 'event_id', 'club_id', 'barcode', 'message', 'ip'],
    rows.map((r) => [r.ts, r.level, r.action, r.actor_name, r.event_id, r.club_id, r.ticket_code, r.message, r.ip]));
}));

// GET /api/logs/summary — last 24h counters
router.get('/summary', wrap(async (req, res) => {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const count = (filter) => filter(scoped(supabase.from('audit_logs').select('id', { count: 'exact', head: true }).gte('ts', since), req.user));
  const [ok, dup, nf, err] = await Promise.all([
    count((q) => q.eq('action', 'SCAN_OK')),
    count((q) => q.eq('action', 'SCAN_DUPLICATE')),
    count((q) => q.eq('action', 'SCAN_NOT_FOUND')),
    count((q) => q.eq('level', 'error')),
  ]);
  for (const r of [ok, dup, nf, err]) if (r.error) throw r.error;
  res.json({ last24h: { scansOk: ok.count, duplicates: dup.count, notFound: nf.count, errors: err.count } });
}));

export default router;
