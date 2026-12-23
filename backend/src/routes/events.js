import express from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth, requireMaster, requireEventRole, canAccessEvent } from '../middleware/auth.js';
import { wrap, HttpError, isUuid, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { visibleEventIds } from '../lib/access.js';
import { sendCsv } from '../lib/csv.js';
import { liveBus, publishResync, onResync } from '../lib/live.js';
import { DEFAULT_TYPES, parseDays, parseTimezone, parseTypes, loadTypes, saveTypes } from '../lib/ticketTypes.js';

const router = express.Router();
router.use(requireAuth);

function parseEventBody(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.name !== undefined) {
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 120) throw new HttpError(400, 'Event name is required (max 120 chars)');
    out.name = name;
  }
  if (body.date !== undefined) {
    if (body.date && Number.isNaN(Date.parse(body.date))) throw new HttpError(400, 'Invalid date');
    out.date = body.date || null;
  }
  if (body.days !== undefined) {
    out.days = parseDays(body.days);
    if (out.days.length && body.date === undefined) out.date = out.days[0]; // keep the legacy single "date" = first day
  }
  if (body.timezone !== undefined) out.timezone = parseTimezone(body.timezone);
  if (body.venue !== undefined) out.venue = String(body.venue || '').trim().slice(0, 200) || null;
  if (body.logoUrl !== undefined) {
    const logo = body.logoUrl;
    if (logo === null || logo === '') out.logo_url = null;
    else if (typeof logo === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(logo) && logo.length <= 80_000) out.logo_url = logo;
    else throw new HttpError(400, 'Logo must be a PNG/JPEG/WebP image under ~60 KB');
  }
  if (body.timeLabel !== undefined) out.time_label = String(body.timeLabel || '').trim().slice(0, 60) || null;
  if (body.posterUrl !== undefined) {
    const poster = body.posterUrl;
    if (poster === null || poster === '') out.poster_url = null;
    else if (typeof poster === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(poster) && poster.length <= 160_000) out.poster_url = poster;
    else throw new HttpError(400, 'Poster must be a PNG/JPEG/WebP image under ~120 KB');
  }
  if (body.capacity !== undefined) {
    const cap = body.capacity === '' || body.capacity === null ? null : Number(body.capacity);
    if (cap !== null && (!Number.isInteger(cap) || cap < 0)) throw new HttpError(400, 'Invalid capacity');
    out.capacity = cap;
  }
  return out;
}

// Never put the (large) logo data URL into the audit log.
const loggable = (fields) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, k === 'logo_url' || k === 'poster_url' ? (v ? '[image]' : null) : v]));

// GET /api/events — scanners with an assignment only see their event
router.get('/', wrap(async (req, res) => {
  let q = supabase.from('events').select('*, tickets(count), ticket_types(id, name, people, mode, perks, sort)').order('date', { ascending: false, nullsFirst: false });
  const visible = visibleEventIds(req.user);          // null = every event (master or a global role)
  if (visible) {
    if (!visible.length) return res.json({ events: [] });
    q = q.in('id', visible);
  }
  const { data, error } = await q;
  if (error) throw error;
  for (const e of data) e.ticket_types?.sort((a, b) => a.sort - b.sort);
  res.json({ events: data });
}));

// POST /api/events — body may include days[], timezone, ticketTypes[] (omitted => the standard types)
router.post('/', requireMaster, wrap(async (req, res) => {
  const body = req.body || {};
  const fields = parseEventBody(body);
  const types = parseTypes(body.ticketTypes ?? DEFAULT_TYPES);
  const { data, error } = await supabase.from('events').insert({ ...fields, created_by: req.user.id }).select().single();
  if (error) throw error;
  if (types.length) await saveTypes(data.id, types);
  audit('EVENT_CREATE', { req, eventId: data.id, message: `Created event "${data.name}"`, meta: { days: data.days, types: types.map((t) => t.name) } });
  res.status(201).json({ event: { ...data, ticket_types: await loadTypes(data.id) } });
}));

// Rules (days, timezone, ticket types) and the ticket total change rarely but were re-read on every phone poll.
// Cache them for a few seconds and let simultaneous callers share one lookup; any ticket/event change drops the cache.
const metaCache = new Map();   // eventId -> { exp, promise }
const META_TTL = 5000;
function manifestMeta(id) {
  const hit = metaCache.get(id);
  if (hit && hit.exp > Date.now()) return hit.promise;
  const promise = (async () => {
    const [event, types, total] = await Promise.all([
      supabase.from('events').select('days, timezone').eq('id', id).maybeSingle(),
      loadTypes(id),
      supabase.from('tickets').select('id', { count: 'exact', head: true }).eq('event_id', id),
    ]);
    if (event.error) throw event.error;
    if (total.error) throw total.error;
    if (!event.data) return null;
    return { total: total.count, rules: { days: event.data.days, tz: event.data.timezone, types: types.map((t) => ({ name: t.name, people: t.people, mode: t.mode, perks: t.perks })) } };
  })();
  metaCache.set(id, { exp: Date.now() + META_TTL, promise });
  promise.catch(() => metaCache.delete(id));
  if (metaCache.size > 200) metaCache.clear();
  return promise;
}

// GET /api/events/:id/manifest?since=<iso>&after=<id> - ticket list + rules for offline scanning (paged, incremental).
// Rows are ordered by (updated_at, id); the client passes the last row's cursor back as since/after.
router.get('/:id/manifest', requireUuidParams('id'), requireEventRole('admin', 'scanner'), wrap(async (req, res) => {
  const { id } = req.params;
  if (!canAccessEvent(req.user, id)) throw new HttpError(403, 'Forbidden: not your assigned event');
  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 5000));
  const since = req.query.since && !Number.isNaN(Date.parse(req.query.since)) ? req.query.since : null;
  const after = isUuid(req.query.after) ? req.query.after : null;

  const [rows, meta] = await Promise.all([
    supabase.rpc('event_manifest', { p_event: id, p_since: since, p_after: after, p_limit: limit }),
    manifestMeta(id),
  ]);
  if (rows.error) throw rows.error;
  if (!meta) throw new HttpError(404, 'Event not found');

  const list = rows.data;
  const last = list[list.length - 1];
  res.json({
    tickets: list.map((t) => ({ c: t.c, n: t.n, t: t.t, i: t.i, a: t.a, b: t.b, d: t.d, st: t.st, p: t.p, src: t.src })),
    cursor: last ? { since: last.u, after: last.id } : null,
    more: list.length === limit,
    total: meta.total,
    rules: meta.rules,
    serverTime: new Date().toISOString(),
  });
}));

// GET /api/events/:id/live - server-sent events that keep a gate's offline ticket cache in sync (see lib/live.js)
router.get('/:id/live', requireUuidParams('id'), requireEventRole('admin', 'scanner'), (req, res) => {
  const { id } = req.params;
  if (!canAccessEvent(req.user, id)) return res.status(403).json({ error: 'Forbidden: not your assigned event' });
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  const send = (m) => res.write(`event: ${m.type}\ndata: ${JSON.stringify(m)}\n\n`);
  liveBus.on(id, send);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); liveBus.off(id, send); });
});

// GET /api/events/:id/export/attendance - CSV of every ticket and its check-in status (admin)
router.get('/:id/export/attendance', requireUuidParams('id'), requireEventRole('admin'), wrap(async (req, res) => {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('tickets')
      .select('ticket_code, attendee_name, ticket_type, checked_in, checked_in_at, checked_in_by, ticket_entries(day, people)')
      .eq('event_id', req.params.id).order('created_at').order('id').range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  audit('REPORT_EXPORT', { req, eventId: req.params.id, message: `Exported attendance (${rows.length} rows)` });
  sendCsv(res, 'attendance.csv', ['ticket_code', 'attendee_name', 'ticket_type', 'checked_in', 'days_entered', 'last_entry_at', 'last_entry_by'],
    rows.map((r) => [r.ticket_code, r.attendee_name, r.ticket_type, r.checked_in ? 'yes' : 'no',
      (r.ticket_entries || []).map((e) => e.day).sort().join(' '), r.checked_in_at, r.checked_in_by]));
}));

// Dashboards poll this every few seconds: share one DB round per event (3 s cache) and let simultaneous callers
// wait for the same computation instead of each running the aggregate queries (cache stampede under load).
const statsCache = new Map();
const statsInflight = new Map();
const STATS_TTL = 3000;
onResync((id) => { metaCache.delete(id); statsCache.delete(id); });

// GET /api/events/:id/report — admin analytics (aggregated in SQL)
router.get('/:id/report', requireUuidParams('id'), requireEventRole('admin'), wrap(async (req, res) => {
  const { data, error } = await supabase.rpc('event_report', { p_event: req.params.id });
  if (error) throw error;
  res.json({ report: data });
}));

// GET /api/events/:id/stats — cheap counters + latest entries (dashboard polls this)
router.get('/:id/stats', requireUuidParams('id'), requireEventRole('admin', 'scanner'), wrap(async (req, res) => {
  const { id } = req.params;
  if (!canAccessEvent(req.user, id)) throw new HttpError(403, 'Forbidden: not your assigned event');

  const hit = statsCache.get(id);
  if (hit && hit.exp > Date.now()) return res.json(hit.body);

  let pending = statsInflight.get(id);
  if (!pending) {
    pending = computeStats(id).finally(() => statsInflight.delete(id));
    statsInflight.set(id, pending);
  }
  const body = await pending;
  if (!body) throw new HttpError(404, 'Event not found');
  statsCache.set(id, { exp: Date.now() + STATS_TTL, body });
  if (statsCache.size > 200) statsCache.clear();
  res.json(body);
}));

async function computeStats(id) {
  const [event, stats, entries, legacy] = await Promise.all([
    // no logo here: it is up to 80 KB and was being re-sent to every dashboard on every poll (clients get it from /api/events)
    supabase.from('events').select('id, name, date, days, venue, capacity').eq('id', id).maybeSingle(),
    supabase.rpc('event_stats', { p_event: id }),
    supabase.from('ticket_entries')
      .select('id, entered_at, gate, people, tickets(ticket_code, attendee_name, ticket_type)')
      .eq('event_id', id).order('entered_at', { ascending: false }).limit(10),
    // tickets checked in before per-day entries existed
    supabase.from('tickets').select('id, ticket_code, attendee_name, ticket_type, checked_in_at, checked_in_by')
      .eq('event_id', id).eq('checked_in', true).order('checked_in_at', { ascending: false }).limit(10),
  ]);
  for (const r of [event, stats, entries, legacy]) if (r.error) throw r.error;
  if (!event.data) return null;

  const seen = new Set();
  const recent = [
    ...entries.data.map((e) => ({ id: `e${e.id}`, ticket_code: e.tickets?.ticket_code, attendee_name: e.tickets?.attendee_name, ticket_type: e.tickets?.ticket_type, checked_in_at: e.entered_at, checked_in_by: e.gate, people: e.people })),
    ...legacy.data.map((t) => ({ ...t, id: `t${t.id}`, people: 1 })),
  ].filter((r) => (seen.has(`${r.ticket_code}|${r.checked_in_at}`) ? false : (seen.add(`${r.ticket_code}|${r.checked_in_at}`), true)))
    .sort((a, b) => new Date(b.checked_in_at) - new Date(a.checked_in_at)).slice(0, 10);

  const s = stats.data;
  const e = event.data;
  return {
    event: { id: e.id, name: e.name, date: e.date, days: e.days, venue: e.venue, capacity: e.capacity },
    total: s.total, checkedIn: s.checkedIn, remaining: s.total - s.checkedIn,
    peopleTotal: s.peopleTotal, peopleIn: s.peopleIn, peopleRemaining: s.peopleTotal - s.peopleIn, peopleToday: s.peopleToday, today: s.today,
    recent,
  };
}

// PATCH /api/events/:id — may include days[], timezone, ticketTypes[] (full replace; send ids to rename safely)
router.patch('/:id', requireUuidParams('id'), requireEventRole('admin'), wrap(async (req, res) => {
  const body = req.body || {};
  const fields = parseEventBody(body, { partial: true });
  const types = body.ticketTypes !== undefined ? parseTypes(body.ticketTypes) : null;
  if (!Object.keys(fields).length && !types) throw new HttpError(400, 'Nothing to update');

  let data;
  if (Object.keys(fields).length) {
    const r = await supabase.from('events').update(fields).eq('id', req.params.id).select().maybeSingle();
    if (r.error) throw r.error;
    data = r.data;
  } else {
    const r = await supabase.from('events').select().eq('id', req.params.id).maybeSingle();
    if (r.error) throw r.error;
    data = r.data;
  }
  if (!data) throw new HttpError(404, 'Event not found');
  if (types) await saveTypes(data.id, types);

  statsCache.delete(data.id);
  publishResync(data.id);
  audit('EVENT_UPDATE', { req, eventId: data.id, message: `Updated event "${data.name}"`, meta: { ...loggable(fields), ...(types && { types: types.map((t) => t.name) }) } });
  res.json({ event: { ...data, ticket_types: await loadTypes(data.id) } });
}));

// DELETE /api/events/:id
router.delete('/:id', requireUuidParams('id'), requireMaster, wrap(async (req, res) => {
  const { data, error } = await supabase.from('events').delete().eq('id', req.params.id).select('id, name').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Event not found');
  audit('EVENT_DELETE', { req, message: `Deleted event "${data.name}" and all its tickets`, meta: { eventId: data.id } });
  res.json({ success: true });
}));

export default router;
