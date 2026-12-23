// Shared event helpers (types, day formatting, rule text).

// Standard types offered for every new event (mirrors backend/src/lib/ticketTypes.js DEFAULT_TYPES).
export const DEFAULT_TYPES = [
  { name: 'Single',        people: 1, mode: 'once',  perks: '1 person · one entry on any event day' },
  { name: 'Couple',        people: 2, mode: 'once',  perks: '2 people · one scan admits both · one entry on any event day' },
  { name: 'Family',        people: 4, mode: 'once',  perks: '4 people · one scan admits all · one entry on any event day' },
  { name: 'Complimentary', people: 1, mode: 'daily', perks: '1 person · 1 entry per day on each event day' },
  { name: 'VIP',           people: 1, mode: 'daily', perks: 'Same perks as Complimentary' },
];

export const fmtDay = (d) => new Date(`${d}T00:00:00`).toLocaleDateString([], { day: 'numeric', month: 'short' });

export const daysLabel = (days) => {
  if (!days?.length) return '';
  return days.length === 1 ? fmtDay(days[0]) : `${days.length} days · ${fmtDay(days[0])} – ${fmtDay(days[days.length - 1])}`;
};

export const typeInfo = (event, name) =>
  event?.ticket_types?.find((t) => t.name.toLowerCase() === String(name || '').toLowerCase()) || null;
