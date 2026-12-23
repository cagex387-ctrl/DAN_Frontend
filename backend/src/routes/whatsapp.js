import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth, requireEventRole } from '../middleware/auth.js';
import { wrap, HttpError, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { loadTypes, resolveType } from '../lib/ticketTypes.js';
import { publishResync } from '../lib/live.js';
import { canAdminEvent } from '../lib/access.js';
import { generateTicketCode, normalizePhone } from '../lib/whatsappTicket.js';
import { newToken } from './ticketLink.js';

// Tickets sent to buyers on WhatsApp. Admins and distributors may issue and send them;
// a distributor only sees (and can re-send) the tickets they issued themselves.
const router = express.Router();
router.use(requireAuth);
router.use('/:eventId/tickets/whatsapp', requireUuidParams('eventId'), requireEventRole('admin', 'distributor'));

const EVENT_FIELDS = 'id, name, venue, date, days, timezone, logo_url, poster_url, time_label';
const cleanText = (v, max) => String(v ?? '').trim().slice(0, max);
const safeSearch = (s) => String(s).replace(/[,()%*\\_:"']/g, ' ').trim().slice(0, 60);
const isAdmin = (req) => canAdminEvent(req.user, req.params.eventId);   // admin of THIS event sees everyone's tickets

const assertEventAccess = () => {};   // access is enforced by the per-event middleware above (kept so the handlers read the same)

// Canonical spelling of the ticket type; events without defined types accept free text (older events).
async function resolveTicketType(types, input) {
  const name = cleanText(input, 40);
  if (!types.length) return name || 'General';
  if (!name) return types[0].name;
  const canon = resolveType(types, name);
  if (!canon) throw new HttpError(400, `Unknown ticket type "${name}". Use one of: ${types.map((t) => t.name).join(', ')}`);
  return canon;
}

// GET /api/events/:eventId/tickets/whatsapp?search=&page=&limit=
router.get('/:eventId/tickets/whatsapp', requireUuidParams('eventId'), wrap(async (req, res) => {
  assertEventAccess(req);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  let q = supabase.from('tickets').select('*, issuer:app_users(username)', { count: 'exact' })
    .eq('event_id', req.params.eventId).eq('source', 'whatsapp')
    .order('created_at', { ascending: false }).order('id')
    .range((page - 1) * limit, page * limit - 1);
  if (!isAdmin(req)) q = q.eq('issued_by', req.user.id);
  const term = req.query.search ? safeSearch(req.query.search) : '';
  if (term) q = q.or(`attendee_name.ilike.%${term}%,ticket_code.ilike.%${term}%,buyer_phone.ilike.%${term.replace(/\D/g, '') || term}%`);
  const { data, error, count } = await q;
  if (error) throw error;
  res.json({ tickets: data, total: count, page, limit });
}));

// POST /api/events/:eventId/tickets/whatsapp — create a ticket with a generated DAN... code for a buyer.
// Body: { attendeeName, phone, ticketType?, quantity?, price? }. One ticket admits the whole group in one scan.
router.post('/:eventId/tickets/whatsapp', requireUuidParams('eventId'), wrap(async (req, res) => {
  assertEventAccess(req);
  const { eventId } = req.params;
  const b = req.body || {};
  const { data: event } = await supabase.from('events').select(EVENT_FIELDS).eq('id', eventId).maybeSingle();
  if (!event) throw new HttpError(404, 'Event not found');

  const name = cleanText(b.attendeeName, 120);
  if (!name) throw new HttpError(400, 'Buyer name is required');
  const phone = normalizePhone(b.phone);
  if (!phone) throw new HttpError(400, 'Enter a valid WhatsApp number (10 digits, or with the country code)');
  const quantity = b.quantity === undefined || b.quantity === '' ? 1 : Number(b.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 500) throw new HttpError(400, 'Quantity must be a whole number from 1 to 500');
  let price = null;
  if (b.price !== undefined && b.price !== null && b.price !== '') {
    price = Number(b.price);
    if (!Number.isFinite(price) || price < 0 || price > 10_000_000) throw new HttpError(400, 'Price must be a number, 0 or more');
    price = Math.round(price * 100) / 100;
  }

  const types = await loadTypes(eventId);
  const ticketType = await resolveTicketType(types, b.ticketType);
  const typePeople = types.find((t) => t.name === ticketType)?.people ?? 1;

  let ticket = null;
  for (let attempt = 0; attempt < 5 && !ticket; attempt++) {
    const { data, error } = await supabase.from('tickets').insert({
      event_id: eventId,
      ticket_code: generateTicketCode(),
      attendee_name: name,
      ticket_type: ticketType,
      source: 'whatsapp',
      buyer_phone: phone,
      price,
      people_override: quantity === typePeople ? null : quantity,
      issued_by: req.user.id,
      issued_by_name: req.user.displayName || req.user.username,
    }).select().single();
    if (!error) ticket = data;
    else if (error.code !== '23505') throw error;
  }
  if (!ticket) throw new HttpError(503, 'Could not generate a unique ticket code, please try again');

  publishResync(eventId);
  audit('TICKET_WHATSAPP_ISSUE', { req, eventId, ticketCode: ticket.ticket_code, message: `Issued ${ticket.ticket_code} to ${name} (${quantity} person${quantity === 1 ? '' : 's'}) for WhatsApp` });
  res.status(201).json({ ticket, event, people: quantity });
}));

// PUT /api/events/:eventId/tickets/:ticketId/image  (body: the PNG) - stores the drawn ticket behind a public link /t/<token>,
// so the WhatsApp message can open the buyer's chat directly with the link (WhatsApp shows the ticket as a preview).
router.put('/:eventId/tickets/:ticketId/image', requireUuidParams('eventId', 'ticketId'), requireEventRole('admin', 'distributor'),
  express.raw({ type: ['image/png', 'image/jpeg'], limit: '3mb' }), wrap(async (req, res) => {
    const png = req.body;
    const isPng = Buffer.isBuffer(png) && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    const isJpeg = Buffer.isBuffer(png) && png.subarray(0, 3).toString('hex') === 'ffd8ff';
    if (!Buffer.isBuffer(png) || png.length < 100 || png.length > 2_500_000 || !(isPng || isJpeg)) {
      throw new HttpError(400, `The ticket picture must be a PNG or JPEG under 2.5 MB (this one is ${Buffer.isBuffer(png) ? Math.round(png.length / 1024) : 0} KB)`);
    }
    let q = supabase.from('tickets').select('id, attendee_name, events(name)').eq('id', req.params.ticketId).eq('event_id', req.params.eventId).eq('source', 'whatsapp');
    if (!isAdmin(req)) q = q.eq('issued_by', req.user.id);
    const { data: ticket, error } = await q.maybeSingle();
    if (error) throw error;
    if (!ticket) throw new HttpError(404, 'Ticket not found');

    const { data: existing } = await supabase.from('ticket_images').select('token').eq('ticket_id', ticket.id).maybeSingle();
    const token = existing?.token || newToken();
    const { error: upErr } = await supabase.from('ticket_images').upsert({
      ticket_id: ticket.id, token, png_b64: png.toString('base64'), content_type: isJpeg ? 'image/jpeg' : 'image/png',
      title: `${ticket.events?.name || 'Event'} - ticket for ${ticket.attendee_name || 'guest'}`.slice(0, 200), updated_at: new Date().toISOString(),
    });
    if (upErr) throw upErr;
    res.json({ token, path: `/t/${token}`, ext: isJpeg ? 'jpg' : 'png' });
  }));

// POST /api/events/:eventId/tickets/:ticketId/sent — the ticket was sent (or re-sent)
router.post('/:eventId/tickets/:ticketId/sent', requireUuidParams('eventId', 'ticketId'), requireEventRole('admin', 'distributor'), wrap(async (req, res) => {
  assertEventAccess(req);
  let q = supabase.from('tickets').update({ last_sent_at: new Date().toISOString() })
    .eq('id', req.params.ticketId).eq('event_id', req.params.eventId).eq('source', 'whatsapp');
  if (!isAdmin(req)) q = q.eq('issued_by', req.user.id);
  const { data, error } = await q.select('ticket_code, last_sent_at').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Ticket not found');
  audit('TICKET_WHATSAPP_SENT', { req, eventId: req.params.eventId, ticketCode: data.ticket_code, message: `Sent ${data.ticket_code} on WhatsApp` });
  res.json({ lastSentAt: data.last_sent_at });
}));

export default router;
