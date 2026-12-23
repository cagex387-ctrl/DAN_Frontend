// Text shown on tickets and in the WhatsApp message (kept apart from the canvas code so screens need not load it).

const longDay = (d) => { const x = new Date(`${d}T00:00:00`); return `${x.toLocaleDateString('en-IN', { weekday: 'short' })}, ${x.getDate()} ${x.toLocaleDateString('en-IN', { month: 'short' })} ${x.getFullYear()}`; };

/** "Fri, 16 Oct 2026 – Sun, 18 Oct 2026" */
export function eventDatesText(event) {
  const days = event?.days || [];
  if (days.length) return days.length === 1 ? longDay(days[0]) : `${longDay(days[0])} – ${longDay(days[days.length - 1])}`;
  if (!event?.date) return '';
  const d = new Date(event.date); const tz = event.timezone || 'Asia/Kolkata';
  return `${d.toLocaleDateString('en-IN', { weekday: 'short', timeZone: tz })}, ${d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: tz }).replace(/,/g, '')}`;
}

/** The admin-typed timing, e.g. "5:00 PM onwards till 10:00 PM" (events have no structured time of day). */
export const eventTimeText = (event) => String(event?.time_label || '').trim();

export const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

