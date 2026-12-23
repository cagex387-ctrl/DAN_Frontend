/** The event dropdown shared by every screen. `events` is what this screen allows; one event is shown as plain text. */
export default function EventPicker({ events, value, onChange, className = 'input compact', style }) {
  if (events.length === 1) return <b className="event-single" style={style}>{events[0].name}</b>;
  return (
    <select className={className} value={value} onChange={(e) => onChange(e.target.value)} aria-label="Event" style={style}>
      {events.map((ev) => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
    </select>
  );
}
