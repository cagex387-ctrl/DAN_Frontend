import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { adminEventIds } from '../lib/access.js';
import { wrap, isUuid, HttpError, normalizeCode } from '../lib/http.js';
import { checkInTicket } from '../lib/checkin.js';

const router = express.Router();

// GET /api/checkin/history — the signed-in user's own scans (admins may pass ?all=1)
// ?result=ok|duplicate|notfound|denied|wrongday|void &search= &from= &to= &page= &limit=
const RESULT_ACTIONS = { ok: 'SCAN_OK', duplicate: 'SCAN_DUPLICATE', notfound: 'SCAN_NOT_FOUND', denied: 'SCAN_DENIED', wrongday: 'SCAN_WRONG_DAY', void: 'SCAN_VOID' };
router.get('/history', requireAuth, requireRole('admin', 'scanner'), wrap(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
  const offset = (page - 1) * limit;

  let q = supabase.from('audit_logs')
    .select('id, ts, action, ticket_code, message, event_id, actor_name, meta', { count: 'exact' })
    .in('action', Object.values(RESULT_ACTIONS))
    .order('ts', { ascending: false }).range(offset, offset + limit - 1);

  const adminIds = adminEventIds(req.user);   // null = master; otherwise the events this user administers
  const seeAll = req.query.all === '1' && (adminIds === null || adminIds.length > 0);
  if (!seeAll) q = q.eq('actor_id', req.user.id);
  else if (adminIds) q = q.in('event_id', adminIds);
  if (RESULT_ACTIONS[req.query.result]) q = q.eq('action', RESULT_ACTIONS[req.query.result]);
  if (isUuid(req.query.eventId)) q = q.eq('event_id', req.query.eventId);
  const ok = (d) => d && !Number.isNaN(Date.parse(d));
  if (ok(req.query.from)) q = q.gte('ts', req.query.from);
  if (ok(req.query.to)) q = q.lte('ts', req.query.to);
  const s = String(req.query.search || '').replace(/[,()%*_:"']/g, ' ').trim().slice(0, 60);
  if (s) q = q.or(`ticket_code.ilike.%${s}%,message.ilike.%${s}%`);

  const { data, error, count } = await q;
  if (error) throw error;
  res.json({ scans: data, total: count, page, limit });
}));

// POST /api/checkin
router.post('/', requireAuth, requireRole('admin', 'scanner'), wrap(async (req, res) => {
  const { ticketCode, eventId, gateId, scanId } = req.body || {};
  // scanId (optional) makes a retry after a lost response idempotent.
  const r = await checkInTicket({ req, user: req.user, eventId, ticketCode, gate: gateId, scanId });
  res.status(r.status).json(r.body);
}));

// POST /api/checkin/sync - upload scans that were captured offline.
// Body: { scans: [{ scanId, ticketCode, eventId, gateId, scannedAt }] } (max 100).
// Returns one result per scan, in order. Safe to retry: an already-applied scanId is reported as ok.
router.post('/sync', requireAuth, requireRole('admin', 'scanner'), wrap(async (req, res) => {
  const scans = req.body?.scans;
  if (!Array.isArray(scans) || scans.length === 0 || scans.length > 100) {
    throw new HttpError(400, 'scans must be an array of 1-100 items');
  }
  const one = async (s) => {
    if (!isUuid(s?.scanId)) return { scanId: s?.scanId ?? null, result: 'invalid' };
    try {
      const r = await checkInTicket({
        req, user: req.user, eventId: s.eventId, ticketCode: s.ticketCode, gate: s.gateId,
        scannedAt: s.scannedAt, scanId: s.scanId, offline: true,
      });
      return {
        scanId: s.scanId, result: r.outcome,
        attendeeName: r.body.attendeeName ?? null, checkedInAt: r.body.checkedInAt ?? null, checkedInBy: r.body.checkedInBy ?? null,
      };
    } catch (e) {
      // A transient DB error must not drop the whole batch - the client keeps this scan queued and retries.
      return { scanId: s.scanId, result: 'retry', error: e.message };
    }
  };

  // Each scan is one database round trip, so doing 100 one after another took ~23 s (measured). Different tickets
  // are independent, so run them concurrently; scans of the SAME ticket stay in their original order.
  const results = new Array(scans.length);
  const groups = new Map();
  scans.forEach((s, i) => {
    const key = normalizeCode(s?.ticketCode) || `#${i}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const queue = [...groups.values()];
  const worker = async () => {
    while (queue.length) {
      for (const i of queue.shift()) results[i] = await one(scans[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(10, queue.length) }, worker));
  res.json({ results });
}));

export default router;
