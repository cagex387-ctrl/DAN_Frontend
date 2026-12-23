/** The club dropdown shared by every floor screen. One club is shown as plain text, not a menu. */
export default function ClubPicker({ clubs, value, onChange, className = 'input compact', style }) {
  if (clubs.length === 1) return <b className="event-single" style={style}>{clubs[0].name}</b>;
  return (
    <select className={className} value={value} onChange={(e) => onChange(e.target.value)} aria-label="Club" style={style}>
      {clubs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  );
}
