import { supabase } from './supabase.js';
import { HttpError } from './http.js';

// Standard types offered for every new event (admins can edit them per event).
//   people: how many people one scan admits.   mode: once = single entry on any event day, daily = one entry per day.
export const DEFAULT_TYPES = [
  { name: 'Single',        people: 1, mode: 'once',  perks: '1 person · one entry on any event day' },
  { name: 'Couple',        people: 2, mode: 'once',  perks: '2 people · one scan admits both · one entry on any event day' },
  { name: 'Family',        people: 4, mode: 'once',  perks: '4 people · one scan admits all · one entry on any event day' },
  { name: 'Complimentary', people: 1, mode: 'daily', perks: '1 person · 1 entry per day on each event day' },
  { name: 'VIP',           people: 1, mode: 'daily', perks: 'Same perks as Complimentary' },
];

export function parseDays(input) {
  if (!Array.isArray(input)) throw new HttpError(400, 'days must be a list of dates');
  const out = new Set();
  for (const d of input) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d)) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))) throw new HttpError(400, `Invalid event day: ${d}`);
    out.add(String(d));
  }
  if (out.size > 31) throw new HttpError(400, 'An event can have at most 31 days');
  return [...out].sort();
}

export function parseTimezone(tz) {
  try { new Intl.DateTimeFormat('en', { timeZone: String(tz) }); return String(tz); } catch { throw new HttpError(400, 'Invalid timezone'); }
}

export function parseTypes(input) {
  if (!Array.isArray(input)) throw new HttpError(400, 'ticketTypes must be a list');
  if (input.length > 20) throw new HttpError(400, 'At most 20 ticket types per event');
  const seen = new Set();
  return input.map((t, i) => {
    const name = String(t?.name ?? '').trim();
    if (!name || name.length > 40) throw new HttpError(400, 'Each ticket type needs a name (max 40 characters)');
    if (seen.has(name.toLowerCase())) throw new HttpError(400, `Duplicate ticket type: ${name}`);
    seen.add(name.toLowerCase());
    const people = Number(t.people ?? 1);
    if (!Number.isInteger(people) || people < 1 || people > 50) throw new HttpError(400, `"${name}": people must be between 1 and 50`);
    const mode = t.mode ?? 'once';
    if (!['once', 'daily'].includes(mode)) throw new HttpError(400, `"${name}": entry rule must be once or daily`);
    return { id: t.id || null, name, people, mode, perks: String(t.perks ?? '').trim().slice(0, 200) || null, sort: i };
  });
}

export async function loadTypes(eventId) {
  const { data, error } = await supabase.from('ticket_types').select('id, name, people, mode, perks, sort').eq('event_id', eventId).order('sort').order('name');
  if (error) throw error;
  return data;
}

/** Replace an event's ticket types. Renaming (same id, new name) also renames the type on existing tickets. */
export async function saveTypes(eventId, types) {
  const existing = await loadTypes(eventId);
  const keepIds = new Set(types.filter((t) => t.id).map((t) => t.id));

  const removed = existing.filter((e) => !keepIds.has(e.id) && !types.some((t) => t.name.toLowerCase() === e.name.toLowerCase()));
  if (removed.length) {
    const { error } = await supabase.from('ticket_types').delete().in('id', removed.map((r) => r.id));
    if (error) throw error;
  }
  for (const t of types) {
    const prev = t.id ? existing.find((e) => e.id === t.id) : existing.find((e) => e.name.toLowerCase() === t.name.toLowerCase());
    const row = { event_id: eventId, name: t.name, people: t.people, mode: t.mode, perks: t.perks, sort: t.sort };
    if (prev) {
      if (prev.name !== t.name) {
        await supabase.from('tickets').update({ ticket_type: t.name }).eq('event_id', eventId).ilike('ticket_type', prev.name.replace(/[%_\\]/g, '\\$&'));
      }
      const { error } = await supabase.from('ticket_types').update(row).eq('id', prev.id);
      if (error) throw error;
    } else {
      const { error } = await supabase.from('ticket_types').insert(row);
      if (error) throw error;
    }
  }
  return loadTypes(eventId);
}

/** Canonical (stored) spelling of a type name for this event, or null if the event defines types and this isn't one. */
export function resolveType(types, name) {
  const wanted = String(name ?? '').trim().toLowerCase();
  return types.find((t) => t.name.toLowerCase() === wanted)?.name ?? null;
}
