// Dropdown of the event's ticket types (free text for older events that have none defined).
export default function TypeSelect({ event, value, onChange, ariaLabel = 'Ticket type' }) {
  const types = event?.ticket_types || [];
  if (!types.length) {
    return <input className="input compact" placeholder="Type (General, VIP…)" value={value} maxLength={40} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel} />;
  }
  // An older ticket may carry a type the event doesn't define (e.g. "General"): show it truthfully instead of
  // pretending the first option is selected, so it can still be edited without being forced to change type.
  const selected = value || types[0].name;
  const known = types.some((t) => t.name.toLowerCase() === selected.toLowerCase());
  return (
    <select className="input compact" value={selected} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel}>
      {!known && <option value={selected}>{selected} (not a defined type)</option>}
      {types.map((t) => <option key={t.id} value={t.name}>{t.name}{t.people > 1 ? ` (${t.people} people)` : ''}</option>)}
    </select>
  );
}
