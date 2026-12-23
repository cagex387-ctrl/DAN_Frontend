import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { wrap, HttpError, isUuid, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { adminEventIds, canAdminEvent } from '../lib/access.js';

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

// GET /api/conflicts?status=open|resolved|all&eventId=  — flagged tickets (offline double admissions, two counters)
router.get('/', wrap(async (req, res) => {
  const status = ['open', 'resolved', 'all'].includes(req.query.status) ? req.query.status : 'open';
  let q = supabase.from('offline_conflicts').select('*, events(name)').order('created_at', { ascending: false }).limit(200);
  if (status === 'open') q = q.is('resolved_at', null);
  if (status === 'resolved') q = q.not('resolved_at', 'is', null);
  if (isUuid(req.query.eventId)) q = q.eq('event_id', req.query.eventId);
  const ids = adminEventIds(req.user);            // an event admin only sees flags of their own events
  if (ids) { if (!ids.length) return res.json({ conflicts: [] }); q = q.in('event_id', ids); }
  const { data, error } = await q;
  if (error) throw error;
  res.json({ conflicts: data.map(({ events, ...c }) => ({ ...c, event_name: events?.name || null })) });
}));

// PATCH /api/conflicts/:id/resolve  { note? }  — admin marks a flag as reviewed
router.patch('/:id/resolve', requireUuidParams('id'), wrap(async (req, res) => {
  const note = String(req.body?.note ?? '').trim().slice(0, 300) || null;
  const { data: found } = await supabase.from('offline_conflicts').select('event_id').eq('id', req.params.id).maybeSingle();
  if (found && !canAdminEvent(req.user, found.event_id)) throw new HttpError(403, 'Forbidden: you do not have access to this event');
  const { data, error } = await supabase.from('offline_conflicts')
    .update({ resolved_at: new Date().toISOString(), resolved_by: req.user.displayName, note })
    .eq('id', req.params.id).is('resolved_at', null).select().maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Flag not found or already resolved');
  audit('CONFLICT_RESOLVED', { req, eventId: data.event_id, ticketCode: data.ticket_code, message: `Reviewed flag for ${data.ticket_code}${note ? `: ${note}` : ''}`, meta: { conflictId: data.id, kind: data.kind } });
  res.json({ conflict: data });
}));

export default router;
