import express from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import { supabase } from '../lib/supabase.js';
import { requireAuth, requireEventRole } from '../middleware/auth.js';
import { wrap, HttpError, isUuid, requireUuidParams, normalizeCode } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { sendCsv } from '../lib/csv.js';
import { loadTypes, resolveType } from '../lib/ticketTypes.js';
import { checkInTicket } from '../lib/checkin.js';
import { publishResync } from '../lib/live.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

// Barcode / ticket management: event admins and masters.
router.use(requireAuth);
// every route below is /:eventId/...: only an admin of that event (or a master) may use it
router.use('/:eventId', requireUuidParams('eventId'), requireEventRole('admin'));

const CHUNK = 1000;
const MAX_CODE = 100;
const cleanText = (v, max) => String(v ?? '').trim().slice(0, max);

// Strip characters that have meaning inside PostgREST filter strings / LIKE patterns.
const safeSearch = (s) => String(s).replace(/[,()%*\\_:"']/g, ' ').trim().slice(0, 60);

async function assertEvent(eventId) {
  const { data } = await supabase.from('events').select('id').eq('id', eventId).maybeSingle();
  if (!data) throw new HttpError(404, 'Event not found');
}

// The ticket type must be one of the event's defined types (canonical spelling is stored).
// Events without any defined types keep accepting free text (older events).
async function resolveTicketType(eventId, input) {
  const types = await loadTypes(eventId);
  const name = cleanText(input, 40);
  if (!types.length) return name || 'General';
  if (!name) return types[0].name;
  const canon = resolveType(types, name);
  if (!canon) throw new HttpError(400, `Unknown ticket type "${name}". Use one of: ${types.map((t) => t.name).join(', ')}`);
  return canon;
}

function dupOrThrow(error) {
  if (error.code === '23505') throw new HttpError(409, 'That ticket code already exists for this event');
  throw error;
}

// The same filters the Barcodes tab uses, so "select everything matching" resolves exactly what the admin sees.
function applyListFilters(q, { status, search, prefix }) {
  if (status === 'in') q = q.eq('checked_in', true);
  if (status === 'out') q = q.eq('checked_in', false).eq('status', 'active');
  if (status === 'void') q = q.eq('status', 'void');
  const term = search ? safeSearch(search) : '';
  if (term) q = q.or(`attendee_name.ilike.%${term}%,ticket_code.ilike.%${term}%`);
  // "starts with": only characters that can appear in a barcode, so nothing can act as a LIKE wildcard
  const start = String(prefix ?? '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 30);
  // code_norm = upper-case code without Code39 asterisks; escape '_' so it is a literal character, not a LIKE wildcard
  if (start) q = q.like('code_norm', `${start.toUpperCase().replace(/_/g, '\\_')}%`);
  return q;
}

// GET /api/events/:eventId/tickets/prefixes?len=2 - ticket-code groups (first N characters) with counts
router.get('/:eventId/tickets/prefixes', requireUuidParams('eventId'), wrap(async (req, res) => {
  const len = Math.min(12, Math.max(1, parseInt(req.query.len, 10) || 2));
  const { data, error } = await supabase.rpc('ticket_prefixes', { p_event: req.params.eventId, p_len: len });
  if (error) throw error;
  res.json({ len, prefixes: data });
}));

// GET /api/events/:eventId/tickets?search=&prefix=&status=all|in|out|void&page=&limit=
router.get('/:eventId/tickets', requireUuidParams('eventId'), wrap(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const offset = (page - 1) * limit;

  let q = supabase.from('tickets').select('*, ticket_entries(day, entered_at, gate, people), issuer:app_users(username)', { count: 'exact' })
    .eq('event_id', req.params.eventId)
    .order('created_at', { ascending: false }).order('id')
    .range(offset, offset + limit - 1);

  q = applyListFilters(q, req.query);

  const { data, error, count } = await q;
  if (error) throw error;
  res.json({ tickets: data, total: count, page, limit });
}));

// GET /api/events/:eventId/tickets/export — CSV of every barcode (re-importable)
router.get('/:eventId/tickets/export', requireUuidParams('eventId'), wrap(async (req, res) => {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('tickets')
      .select('ticket_code, attendee_name, ticket_type, checked_in, checked_in_at, checked_in_by')
      .eq('event_id', req.params.eventId).order('created_at').order('id').range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  audit('TICKETS_EXPORT', { req, eventId: req.params.eventId, message: `Exported ${rows.length} tickets` });
  sendCsv(res, 'tickets.csv', ['ticket_code', 'attendee_name', 'ticket_type', 'checked_in', 'checked_in_at', 'checked_in_by'],
    rows.map((r) => [r.ticket_code, r.attendee_name, r.ticket_type, r.checked_in, r.checked_in_at, r.checked_in_by]));
}));

// POST /api/events/:eventId/tickets — add a single ticket/barcode
router.post('/:eventId/tickets', requireUuidParams('eventId'), wrap(async (req, res) => {
  await assertEvent(req.params.eventId);
  const code = normalizeCode(req.body?.ticketCode);
  if (!code || code.length > MAX_CODE) throw new HttpError(400, `Ticket code is required (max ${MAX_CODE} chars)`);

  const { data, error } = await supabase.from('tickets').insert({
    event_id: req.params.eventId,
    ticket_code: code,
    attendee_name: cleanText(req.body?.attendeeName, 120),
    ticket_type: await resolveTicketType(req.params.eventId, req.body?.ticketType),
  }).select().single();
  if (error) dupOrThrow(error);

  publishResync(req.params.eventId);
  audit('TICKET_CREATE', { req, eventId: req.params.eventId, ticketCode: code, message: `Added ticket ${code}` });
  res.status(201).json({ ticket: data });
}));

// POST /api/events/:eventId/tickets/export-selected - CSV of the selected tickets, built on the server (no paging through the browser).
// Body: { ids: [uuid...] } or { filter: { status, search, prefix } }.
router.post('/:eventId/tickets/export-selected', requireUuidParams('eventId'), wrap(async (req, res) => {
  const { eventId } = req.params;
  const b = req.body || {};
  const cols = 'ticket_code, attendee_name, ticket_type, status, checked_in, ticket_entries(day)';
  const rows = [];
  if (Array.isArray(b.ids)) {
    const ids = [...new Set(b.ids)];
    if (!ids.length || ids.length > 20000 || !ids.every(isUuid)) throw new HttpError(400, 'Select between 1 and 20000 tickets');
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabase.from('tickets').select(cols).eq('event_id', eventId).in('id', ids.slice(i, i + 100));
      if (error) throw error;
      rows.push(...data);
    }
  } else if (b.filter && typeof b.filter === 'object') {
    for (let from = 0; from < 20000; from += 1000) {
      const { data, error } = await applyListFilters(
        supabase.from('tickets').select(cols).eq('event_id', eventId).order('created_at', { ascending: false }).order('id').range(from, from + 999), b.filter);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) break;
    }
  } else {
    throw new HttpError(400, 'Send ids[] or a filter');
  }
  audit('TICKETS_EXPORT', { req, eventId, message: `Exported ${rows.length} selected tickets` });
  sendCsv(res, 'selected-tickets.csv', ['ticket_code', 'attendee_name', 'ticket_type', 'status', 'checked_in', 'days_entered'],
    rows.map((t) => [t.ticket_code, t.attendee_name, t.ticket_type, t.status, t.checked_in ? 'yes' : 'no', (t.ticket_entries || []).map((e) => e.day).sort().join(' ')]));
}));

// POST /api/events/:eventId/tickets/bulk — one action on many tickets.
// Body: { action, ids: [uuid...]  OR  filter: { status, search } (= everything matching, across pages), ticketType?, voidReason? }
// actions: void | restore | delete | reset | checkin | setType
const BULK_ACTIONS = ['void', 'restore', 'delete', 'reset', 'checkin', 'setType'];
const BULK_MAX = 20000;
const BULK_CHUNK = 100;       // keeps the PostgREST "in (...)" URL short

router.post('/:eventId/tickets/bulk', requireUuidParams('eventId'), wrap(async (req, res) => {
  const { eventId } = req.params;
  const b = req.body || {};
  if (!BULK_ACTIONS.includes(b.action)) throw new HttpError(400, `action must be one of: ${BULK_ACTIONS.join(', ')}`);
  await assertEvent(eventId);

  // 1) which tickets
  let ids;
  if (Array.isArray(b.ids)) {
    ids = [...new Set(b.ids)];
    if (!ids.length) throw new HttpError(400, 'No tickets selected');
    if (ids.length > BULK_MAX) throw new HttpError(400, `Select at most ${BULK_MAX} tickets at once`);
    if (!ids.every(isUuid)) throw new HttpError(400, 'Invalid ticket id in selection');
  } else if (b.filter && typeof b.filter === 'object') {
    ids = [];
    for (let from = 0; from < BULK_MAX; from += 1000) {
      const { data, error } = await applyListFilters(
        supabase.from('tickets').select('id').eq('event_id', eventId).order('created_at', { ascending: false }).order('id').range(from, from + 999),
        b.filter);
      if (error) throw error;
      ids.push(...data.map((t) => t.id));
      if (data.length < 1000) break;
    }
    if (!ids.length) throw new HttpError(400, 'No tickets match that filter');
  } else {
    throw new HttpError(400, 'Send ids[] or a filter');
  }

  const chunks = [];
  for (let i = 0; i < ids.length; i += BULK_CHUNK) chunks.push(ids.slice(i, i + BULK_CHUNK));
  let affected = 0;
  let detail = null;
  const reason = cleanText(b.voidReason, 200) || 'Voided by admin';

  // 2) do it (always scoped to this event, so an id from another event is simply ignored)
  const update = async (patch) => {
    for (const chunk of chunks) {
      const { data, error } = await supabase.from('tickets').update(patch).eq('event_id', eventId).in('id', chunk).select('id');
      if (error) throw error;
      affected += data.length;
    }
  };

  switch (b.action) {
    case 'void': await update({ status: 'void', void_reason: reason }); break;
    case 'restore': await update({ status: 'active', void_reason: null }); break;
    case 'setType': await update({ ticket_type: await resolveTicketType(eventId, b.ticketType) }); break;
    case 'delete':
      for (const chunk of chunks) {
        const { data, error } = await supabase.from('tickets').delete().eq('event_id', eventId).in('id', chunk).select('id');
        if (error) throw error;
        affected += data.length;
      }
      break;
    case 'reset':
      // remove every recorded entry so the tickets can be scanned again
      for (const chunk of chunks) {
        const del = await supabase.from('ticket_entries').delete().eq('event_id', eventId).in('ticket_id', chunk);
        if (del.error) throw del.error;
        const { data, error } = await supabase.from('tickets')
          .update({ checked_in: false, checked_in_at: null, checked_in_by: null, last_scan_id: null }).eq('event_id', eventId).in('id', chunk).select('id');
        if (error) throw error;
        affected += data.length;
      }
      break;
    case 'checkin': {
      // goes through the same rules engine as a scan (people, once/daily, void); the event-day check is skipped for admins
      const codes = [];
      for (const chunk of chunks) {
        const { data, error } = await supabase.from('tickets').select('ticket_code').eq('event_id', eventId).in('id', chunk);
        if (error) throw error;
        codes.push(...data.map((t) => t.ticket_code));
      }
      detail = { admitted: 0, alreadyIn: 0, voided: 0, failed: 0 };
      const queue = [...codes];
      const gate = `Manual override by ${req.user.displayName}`;
      const worker = async () => {
        while (queue.length) {
          const code = queue.shift();
          try {
            const r = await checkInTicket({ req, user: req.user, eventId, ticketCode: code, gate, force: true });
            if (r.outcome === 'ok') detail.admitted++;
            else if (r.outcome === 'duplicate') detail.alreadyIn++;
            else if (r.outcome === 'void') detail.voided++;
            else detail.failed++;
          } catch { detail.failed++; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, codes.length) }, worker));
      affected = detail.admitted;
      break;
    }
    default: break;
  }

  publishResync(eventId, b.action === 'delete');
  audit('TICKETS_BULK', {
    req, eventId, message: `Bulk ${b.action}: ${affected} of ${ids.length} tickets${b.filter ? ' (everything matching a filter)' : ''}`,
    meta: { action: b.action, requested: ids.length, affected, ...(b.action === 'setType' && { ticketType: b.ticketType }), ...(detail && { detail }) },
  });
  res.json({ action: b.action, requested: ids.length, affected, skipped: ids.length - affected, ...(detail && { detail }) });
}));

// POST /api/events/:eventId/tickets/upload — CSV bulk import
router.post('/:eventId/tickets/upload', requireUuidParams('eventId'), upload.single('file'), wrap(async (req, res) => {
  const { eventId } = req.params;
  if (!req.file) throw new HttpError(400, 'No CSV file uploaded');
  await assertEvent(eventId);

  // .xlsx files are zip archives (start with "PK"). Tell the admin how to export a CSV instead of a parse error.
  if (/\.xlsx?$/i.test(req.file.originalname || '') || req.file.buffer.subarray(0, 2).toString() === 'PK') {
    throw new HttpError(400, 'That looks like an Excel file. In Excel use File > Save As > "CSV UTF-8 (Comma delimited)" and upload the .csv');
  }

  let records;
  try {
    records = parse(req.file.buffer.toString('utf-8'), { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
  } catch (e) {
    throw new HttpError(400, `CSV parse error: ${e.message}`);
  }
  if (!records.length) throw new HttpError(400, 'CSV file is empty');

  // Normalise + de-duplicate within the file (first occurrence wins)
  const types = await loadTypes(eventId);
  const unknownTypes = new Set();
  const seen = new Map();
  let invalid = 0;
  for (const r of records) {
    const code = normalizeCode(r.ticket_code || r['Ticket Code'] || r.code || r.barcode || r.Barcode);
    if (!code || code.length > MAX_CODE) { invalid++; continue; }
    if (seen.has(code)) continue;
    const rawType = cleanText(r.ticket_type || r['Ticket Type'] || r.type || r.Type, 40);
    let ticketType = rawType || 'General';
    if (types.length) {
      ticketType = rawType ? resolveType(types, rawType) : types[0].name;
      if (!ticketType) { unknownTypes.add(rawType); invalid++; continue; }
    }
    seen.set(code, {
      event_id: eventId,
      ticket_code: code,
      attendee_name: cleanText(r.attendee_name || r['Attendee Name'] || r.name || r.Name, 120),
      ticket_type: ticketType,
    });
  }
  const rows = [...seen.values()];
  if (!rows.length) {
    throw new HttpError(400, unknownTypes.size
      ? `No rows imported: unknown ticket types ${[...unknownTypes].join(', ')}. Valid types: ${types.map((t) => t.name).join(', ')}`
      : 'No valid ticket_code / barcode column found in CSV');
  }

  let imported = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const { data, error } = await supabase.from('tickets')
      .upsert(rows.slice(i, i + CHUNK), { onConflict: 'event_id,ticket_code', ignoreDuplicates: true })
      .select('id');
    if (error) throw error;
    imported += data.length;
  }
  const result = { imported, skipped: records.length - imported - invalid, invalid, total: records.length, unknownTypes: [...unknownTypes] };
  publishResync(eventId);
  audit('TICKETS_IMPORT', { req, eventId, message: `Imported ${imported}/${records.length} tickets from CSV`, meta: result });
  res.status(201).json(result);
}));

// PATCH /api/events/:eventId/tickets/:ticketId — edit barcode/name/type and/or check-in status
router.patch('/:eventId/tickets/:ticketId', requireUuidParams('eventId', 'ticketId'), wrap(async (req, res) => {
  const { eventId, ticketId } = req.params;
  const b = req.body || {};
  const patch = {};

  if (b.ticketCode !== undefined) {
    const code = normalizeCode(b.ticketCode);
    if (!code || code.length > MAX_CODE) throw new HttpError(400, `Ticket code is required (max ${MAX_CODE} chars)`);
    patch.ticket_code = code;
  }
  if (b.attendeeName !== undefined) patch.attendee_name = cleanText(b.attendeeName, 120);
  if (b.ticketType !== undefined) patch.ticket_type = await resolveTicketType(eventId, b.ticketType);
  const wantsCheckIn = b.checkedIn !== undefined;
  if (b.status !== undefined) {
    if (!['active', 'void'].includes(b.status)) throw new HttpError(400, 'status must be active or void');
    patch.status = b.status;
    patch.void_reason = b.status === 'void' ? (cleanText(b.voidReason, 200) || 'Voided by admin') : null;
  }
  if (!Object.keys(patch).length && !wantsCheckIn) throw new HttpError(400, 'Nothing to update');

  const { data: before } = await supabase.from('tickets').select('ticket_code').eq('id', ticketId).eq('event_id', eventId).maybeSingle();
  if (!before) throw new HttpError(404, 'Ticket not found');

  if (Object.keys(patch).length) {
    const { error } = await supabase.from('tickets').update(patch).eq('id', ticketId).eq('event_id', eventId);
    if (error) dupOrThrow(error);
  }
  const code = patch.ticket_code || before.ticket_code;

  if (wantsCheckIn) {
    if (b.checkedIn === true) {
      // Manual check-in goes through the same rules engine (people, once/daily); the event-day check is skipped for admins.
      const r = await checkInTicket({ req, user: req.user, eventId, ticketCode: code, gate: `Manual override by ${req.user.displayName}`, force: true });
      if (r.outcome === 'duplicate') throw new HttpError(409, r.body.scope === 'today' ? 'Already entered today' : 'Already checked in');
      if (r.outcome !== 'ok') throw new HttpError(r.status, r.body.message || 'Check-in failed');
    } else {
      // Reset: remove every recorded entry so the ticket can be scanned again.
      const del = await supabase.from('ticket_entries').delete().eq('ticket_id', ticketId);
      if (del.error) throw del.error;
      const { error } = await supabase.from('tickets').update({ checked_in: false, checked_in_at: null, checked_in_by: null, last_scan_id: null }).eq('id', ticketId);
      if (error) throw error;
    }
  }

  const { data, error } = await supabase.from('tickets').select('*, ticket_entries(day, entered_at, gate, people)').eq('id', ticketId).maybeSingle();
  if (error) throw error;

  publishResync(eventId);
  const onlyStatus = b.status !== undefined && Object.keys(patch).length === 2 && !wantsCheckIn;
  audit(onlyStatus ? (b.status === 'void' ? 'TICKET_VOID' : 'TICKET_RESTORE') : wantsCheckIn && !Object.keys(patch).length ? 'TICKET_OVERRIDE' : 'TICKET_UPDATE', {
    req, eventId, ticketCode: data.ticket_code,
    message: onlyStatus ? `${b.status === 'void' ? 'Voided' : 'Restored'} ticket ${before.ticket_code}${b.status === 'void' ? ` (${patch.void_reason})` : ''}`
      : wantsCheckIn && !Object.keys(patch).length ? `${b.checkedIn ? 'Manually checked in' : 'Reset check-in of'} ticket ${before.ticket_code}` : `Updated ticket ${before.ticket_code}`,
    meta: { before: before.ticket_code, changes: patch, ...(wantsCheckIn && { checkedIn: b.checkedIn === true }) },
  });
  res.json({ ticket: data });
}));

// DELETE /api/events/:eventId/tickets/:ticketId
router.delete('/:eventId/tickets/:ticketId', requireUuidParams('eventId', 'ticketId'), wrap(async (req, res) => {
  const { eventId, ticketId } = req.params;
  const { data, error } = await supabase.from('tickets').delete().eq('id', ticketId).eq('event_id', eventId).select('ticket_code').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Ticket not found');
  publishResync(eventId, true);
  audit('TICKET_DELETE', { req, eventId, ticketCode: data.ticket_code, message: `Deleted ticket ${data.ticket_code}` });
  res.json({ success: true });
}));

export default router;
