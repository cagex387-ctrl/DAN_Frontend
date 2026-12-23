import { supabase } from './supabase.js';
import { audit } from './audit.js';
import { emitFlag } from './alerts.js';

const norm = (s) => String(s ?? '').trim().toLowerCase();

const names = new Map();   // eventId -> { name, exp }: the name is only needed for the notification text
async function eventName(eventId) {
  const hit = names.get(eventId);
  if (hit && hit.exp > Date.now()) return hit.name;
  const { data } = await supabase.from('events').select('name').eq('id', eventId).maybeSingle();
  names.set(eventId, { name: data?.name || null, exp: Date.now() + 60_000 });
  return data?.name || null;
}

const LABEL = { offline_conflict: 'Admitted twice (offline conflict)', two_counters: 'Scanned at two counters' };

/**
 * Decide whether a duplicate scan must be flagged for the admin, and record it.
 *   offline_conflict : the scan came from the offline queue and the ticket was already admitted -> both people got in
 *   two_counters     : a live scan of an already-used ticket at a DIFFERENT counter than the one that admitted it
 * A repeat scan at the same counter is just an ordinary duplicate (not flagged); so is a ticket an admin checked in by hand.
 */
export async function maybeFlag({ req, user, eventId, r, gate, offline, scanId, when }) {
  const firstGate = r.checkedInBy;
  let kind = null;
  if (offline) kind = 'offline_conflict';
  else if (norm(firstGate) !== norm(gate) && !norm(firstGate).startsWith('manual override')) kind = 'two_counters';
  if (!kind) return null;

  const base = {
    event_id: eventId, ticket_code: r.ticketCode, attendee_name: r.attendeeName, ticket_type: r.ticketType,
    people: r.people ?? 1, day: r.day, first_gate: firstGate, first_at: r.checkedInAt,
    second_gate: gate, second_at: when, second_user: user?.displayName || user?.username || null, kind,
  };

  let row;
  let isNew = true;
  if (kind === 'offline_conflict') {
    // one row per offline scan: a re-sent batch (lost response) must not create a second flag
    const ins = await supabase.from('offline_conflicts').insert({ ...base, scan_id: scanId || null }).select().maybeSingle();
    if (ins.error?.code === '23505') return null;
    if (ins.error) throw ins.error;
    row = ins.data;
  } else {
    // One open flag per (ticket, counter): the database enforces it (unique partial index), so simultaneous repeat
    // scans at the same counter cannot create two. A repeat just raises the attempt count.
    const ins = await supabase.from('offline_conflicts').insert(base).select().maybeSingle();
    if (ins.error?.code === '23505') {
      isNew = false;
      const { data: open, error } = await supabase.from('offline_conflicts').select('*')
        .eq('event_id', eventId).eq('ticket_code', r.ticketCode).eq('kind', kind).eq('second_gate', gate).is('resolved_at', null).limit(1);
      if (error) throw error;
      if (!open?.length) return null;
      const upd = await supabase.from('offline_conflicts').update({ attempts: open[0].attempts + 1, last_at: new Date().toISOString() }).eq('id', open[0].id).select().maybeSingle();
      if (upd.error) throw upd.error;
      row = upd.data;
    } else if (ins.error) {
      throw ins.error;
    } else {
      row = ins.data;
    }
  }

  if (isNew) {
    row.event_name = await eventName(eventId);
    const message = kind === 'offline_conflict'
      ? `Ticket ${row.ticket_code} (${row.attendee_name || 'attendee'}) was admitted at ${row.first_gate} and again offline at ${row.second_gate}`
      : `Ticket ${row.ticket_code} (${row.attendee_name || 'attendee'}) used at ${row.first_gate} was scanned at a different counter: ${row.second_gate}`;
    audit(kind === 'offline_conflict' ? 'OFFLINE_CONFLICT' : 'TWO_COUNTERS', { level: 'warn', req, user, eventId, ticketCode: row.ticket_code, message, meta: { conflictId: row.id, firstGate: row.first_gate, secondGate: row.second_gate } });
    emitFlag(row, `${LABEL[kind]}: ${message}`);
  }
  return row;
}
