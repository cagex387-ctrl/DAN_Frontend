// Formatting a trading night.
//
// A business date arrives as a plain YYYY-MM-DD, deliberately not a timestamp: it names a night,
// and the venue's own timezone has already settled which night that is. Parsing it with
// `new Date('2026-11-28')` would read it as UTC midnight and then render it in the BROWSER's
// timezone, so a manager in another city would see the night before. Pinning both ends to UTC keeps
// the date that the server computed.

export function fmtDate(d) {
  if (!d) return '—';
  const [y, m, day] = String(d).split('-').map(Number);
  if (!y || !m || !day) return String(d);
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

/** A real moment (opened_at, closed_at), which is a timestamp and belongs in local time. */
export const fmtWhen = (t) => (t ? new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
