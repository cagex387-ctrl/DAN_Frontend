import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';

const router = express.Router();

// POST /api/checkin
router.post('/', requireAuth, async (req, res) => {
  const { ticketCode, eventId, gateId } = req.body;

  if (!ticketCode || !eventId) {
    return res.status(400).json({ valid: false, reason: 'MISSING_FIELDS', message: 'ticketCode and eventId are required' });
  }

  // Strip start/stop asterisks (common in Code 39)
  const cleanCode = ticketCode.trim().toUpperCase().replace(/^\*|\*$/g, '');

  // 1. Lookup ticket (check for code with or without asterisks)
  const { data: ticket, error: lookupError } = await supabase
    .from('tickets')
    .select('*')
    .in('ticket_code', [cleanCode, `*${cleanCode}*`])
    .eq('event_id', eventId)
    .single();

  if (lookupError || !ticket) {
    return res.status(404).json({ valid: false, reason: 'NOT_FOUND', message: 'Ticket not found for this event' });
  }

  // 2. Already checked in?
  if (ticket.checked_in) {
    return res.status(409).json({
      valid: false,
      reason: 'ALREADY_CHECKED_IN',
      message: 'This ticket has already been used',
      checkedInAt: ticket.checked_in_at,
      checkedInBy: ticket.checked_in_by,
      attendeeName: ticket.attendee_name,
      ticketType: ticket.ticket_type,
    });
  }

  // 3. Mark as checked in — Supabase Realtime will broadcast this UPDATE to the dashboard
  const { data: updated, error: updateError } = await supabase
    .from('tickets')
    .update({
      checked_in: true,
      checked_in_at: new Date().toISOString(),
      checked_in_by: gateId || req.user.displayName || 'Unknown Gate',
    })
    .eq('id', ticket.id)
    .select()
    .single();

  if (updateError) {
    return res.status(500).json({ valid: false, reason: 'SERVER_ERROR', message: updateError.message });
  }

  return res.json({
    valid: true,
    message: 'Check-in successful',
    attendeeName: updated.attendee_name,
    ticketType: updated.ticket_type,
    ticketCode: updated.ticket_code,
    checkedInAt: updated.checked_in_at,
    checkedInBy: updated.checked_in_by,
  });
});

export default router;
