import Icon from './Icon';

// Event logo if one is uploaded, otherwise a coloured badge with the event icon (colour derived from the name).
export default function EventLogo({ event, size = 48 }) {
  if (event?.logo_url) {
    return <img className="event-logo" src={event.logo_url} alt="" width={size} height={size} style={{ width: size, height: size }} decoding="async" />;
  }
  let h = 0;
  for (const c of event?.name || '') h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className="event-logo event-logo-fallback" style={{ width: size, height: size, background: `hsl(${h} 55% 38%)` }} aria-hidden="true">
      <Icon name="calendar" size={Math.round(size * 0.5)} />
    </span>
  );
}

export function EventBanner({ event }) {
  if (!event) return null;
  const date = event.date ? new Date(event.date).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '';
  return (
    <div className="event-banner">
      <EventLogo event={event} size={56} />
      <div className="event-info">
        <div className="event-name">{event.name}</div>
        <div className="event-sub">
          {event.venue && <span><Icon name="pin" size={14} />{event.venue}</span>}
          {date && <span><Icon name="calendar" size={14} />{date}</span>}
        </div>
      </div>
    </div>
  );
}
