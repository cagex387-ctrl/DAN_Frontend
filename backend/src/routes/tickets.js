import express from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// GET /api/events/:eventId/tickets
router.get('/:eventId/tickets', requireAuth, async (req, res) => {
  const { eventId } = req.params;
  const { search, page = 1, limit = 50 } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  let query = supabase
    .from('tickets')
    .select('*', { count: 'exact' })
    .eq('event_id', eventId)
    .order('created_at', { ascending: false })
    .range(offset, offset + Number(limit) - 1);

  if (search) {
    query = query.or(`attendee_name.ilike.%${search}%,ticket_code.ilike.%${search}%`);
  }

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });

  return res.json({ tickets: data, total: count, page: Number(page), limit: Number(limit) });
});

// POST /api/events/:eventId/tickets/upload  — CSV bulk import
router.post('/:eventId/tickets/upload', requireAuth, upload.single('file'), async (req, res) => {
  const { eventId } = req.params;

  if (!req.file) return res.status(400).json({ error: 'No CSV file uploaded' });

  let records;
  try {
    records = parse(req.file.buffer.toString('utf-8'), {
      columns: true,
      skip_empty_lines: true,
      trim: true,
    });
  } catch (parseErr) {
    return res.status(400).json({ error: `CSV parse error: ${parseErr.message}` });
  }

  if (!records.length) return res.status(400).json({ error: 'CSV file is empty' });

  // Validate & normalise rows
  const rows = records.map((r) => ({
    event_id: eventId,
    ticket_code: (r.ticket_code || r['Ticket Code'] || r.code || '').trim().toUpperCase(),
    attendee_name: (r.attendee_name || r['Attendee Name'] || r.name || '').trim(),
    ticket_type: (r.ticket_type || r['Ticket Type'] || r.type || 'General').trim(),
  })).filter((r) => r.ticket_code);

  if (!rows.length) {
    return res.status(400).json({ error: 'No valid ticket_code column found in CSV' });
  }

  // Bulk upsert — on conflict of ticket_code+event_id, skip
  const { data, error } = await supabase
    .from('tickets')
    .upsert(rows, { onConflict: 'ticket_code,event_id', ignoreDuplicates: true })
    .select();

  if (error) return res.status(500).json({ error: error.message });

  return res.status(201).json({ imported: data.length, skipped: rows.length - data.length, total: rows.length });
});

// PATCH /api/events/:eventId/tickets/:ticketId/override  — manual check-in
router.patch('/:eventId/tickets/:ticketId/override', requireAuth, async (req, res) => {
  const { ticketId } = req.params;
  const { checkedIn } = req.body;

  const { data, error } = await supabase
    .from('tickets')
    .update({
      checked_in: checkedIn,
      checked_in_at: checkedIn ? new Date().toISOString() : null,
      checked_in_by: checkedIn ? `Manual override by ${req.user.displayName}` : null,
    })
    .eq('id', ticketId)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });
  return res.json({ ticket: data });
});

export default router;
