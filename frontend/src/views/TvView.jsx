import { useState, useEffect, useCallback } from 'react';
import { useParams, Link, Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useEvents } from '../contexts/eventsContext';
import { canAdminEvent } from '../lib/roles';
import { api } from '../lib/api';
import Icon from '../components/Icon';
import Ring from '../components/Ring';
import Brand from '../components/Brand';
import EventLogo from '../components/EventLogo';
import ConflictBanner from '../components/ConflictBanner';
import { daysLabel } from '../lib/events';

const POLL_MS = 2000;
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Big-screen live board for the venue TV / control room. Admin only; polls the cached stats endpoint. */
function TvBoard({ eventId }) {
  const { events } = useEvents();
  const logo = events.find((e) => e.id === eventId)?.logo_url ?? null;
  const [stats, setStats] = useState(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(() => new Date());
  const [full, setFull] = useState(!!document.fullscreenElement);

  const load = useCallback(async (signal) => {
    try { setStats(await api.get(`/api/events/${eventId}/stats`, { signal })); setError(''); }
    catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [eventId]);

  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    const t = setInterval(() => load(ctrl.signal), POLL_MS);     // a TV is always visible: no pause-when-hidden here
    return () => { ctrl.abort(); clearInterval(t); };
  }, [load]);

  useEffect(() => {
    const clock = setInterval(() => setNow(new Date()), 1000);
    const onFs = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => { clearInterval(clock); document.removeEventListener('fullscreenchange', onFs); };
  }, []);

  const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());

  const ev = stats?.event && { ...stats.event, logo_url: logo };
  const pct = stats?.peopleTotal > 0 ? (stats.peopleIn / stats.peopleTotal) * 100 : 0;

  return (
    <div className="tv">
      <header className="tv-head">
        <div className="tv-event">
          {ev && <EventLogo event={ev} size={64} />}
          <div>
            <div className="tv-title">{ev?.name || 'Loading…'}</div>
            <div className="muted">{[ev?.venue, daysLabel(ev?.days)].filter(Boolean).join(' · ')}</div>
          </div>
        </div>
        <div className="tv-right">
          <div className="tv-clock">{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</div>
          <Brand />
          <button className="icon-btn" onClick={toggleFullscreen} title={full ? 'Exit full screen' : 'Full screen'} aria-label="Toggle full screen"><Icon name="maximize" /></button>
          <Link className="icon-btn" to="/dashboard" title="Back to dashboard" aria-label="Back to dashboard"><Icon name="x" /></Link>
        </div>
      </header>

      {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}
      <ConflictBanner eventId={eventId} />

      {stats && (
        <>
          <div className="tv-grid">
            <div className="card tv-ring"><Ring pct={pct} label="of expected people admitted" /></div>
            <div className="card tv-kpi"><span className="tv-label">People inside today</span><span className="tv-number">{stats.peopleToday}</span></div>
            <div className="card tv-kpi"><span className="tv-label">Admitted (all days)</span><span className="tv-number">{stats.peopleIn}<small> / {stats.peopleTotal}</small></span></div>
            <div className="card tv-kpi"><span className="tv-label">Still to arrive</span><span className="tv-number">{stats.peopleRemaining}</span></div>
          </div>

          <div className="card">
            <h2 className="card-title"><span className="live-dot" />Latest entries</h2>
            {stats.recent.length === 0 ? <div className="empty">No entries yet.</div> : (
              <ul className="feed tv-feed">
                {stats.recent.slice(0, 8).map((s) => (
                  <li key={s.id}>
                    <span className="avatar">{(s.attendee_name || '?').slice(0, 1).toUpperCase()}</span>
                    <span className="feed-main"><b>{s.attendee_name || 'Unknown'}</b><small>{s.ticket_code} · {s.checked_in_by}</small></span>
                    {s.people > 1 && <span className="badge" style={{ background: 'var(--success-soft)', color: 'var(--success-color)' }}>+{s.people}</span>}
                    <span className="badge">{s.ticket_type}</span>
                    <time className="muted">{hhmm(s.checked_in_at)}</time>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// Only a master or an admin of THIS event may put its numbers on a screen.
export default function TvView() {
  const { eventId } = useParams();
  const { user } = useAuth();
  if (!canAdminEvent(user, eventId)) return <Navigate to="/" replace />;
  return <TvBoard eventId={eventId} />;
}
