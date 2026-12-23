// Circular progress (people admitted / people expected). The gradient id is unique per instance.
export default function Ring({ pct, label = 'checked in' }) {
  const r = 54, c = 2 * Math.PI * r;
  return (
    <svg className="ring" viewBox="0 0 128 128" role="img" aria-label={`${Math.round(pct)} percent ${label}`}>
      <defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#02f2fd" /><stop offset="1" stopColor="#02aefa" /></linearGradient></defs>
      <circle cx="64" cy="64" r={r} className="ring-bg" />
      <circle cx="64" cy="64" r={r} className="ring-fg" strokeDasharray={c} strokeDashoffset={c * (1 - Math.min(100, pct) / 100)} />
      <text x="64" y="64" className="ring-text">{Math.round(pct)}%</text>
    </svg>
  );
}
