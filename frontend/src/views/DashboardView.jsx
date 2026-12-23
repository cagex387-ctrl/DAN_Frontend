import { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../lib/api';
import Icon from '../components/Icon';
import { EventBanner } from '../components/EventLogo';
import ConflictBanner from '../components/ConflictBanner';
import Ring from '../components/Ring';
import { Link } from 'react-router-dom';
import { canAdminEvent, canScanEvent } from '../lib/roles';
import { useEvents, useSelectedEvent } from '../contexts/eventsContext';
import EventPicker from '../components/EventPicker';
import { LoadError } from '../components/LoadState';

const POLL_MS = 3000;

export default function DashboardView() {
  const { user } = useAuth();
  const { events: allEvents, status: eventsStatus, error: eventsError, reload } = useEvents();
  const events = useMemo(() => allEvents.filter((e) => canScanEvent(user, e.id)), [allEvents, user]);
  const [eventId, setEventId] = useSelectedEvent(events);
  const [stats, setStats] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async (id, signal) => {
    try {
      setStats(await api.get(`/api/events/${id}/stats`, { signal }));
      setError('');
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
    }
  }, []);

  // Poll the lightweight stats endpoint; pause while the tab is hidden.
  useEffect(() => {
    if (!eventId) return;
    const ctrl = new AbortController();
    load(eventId, ctrl.signal);
    const t = setInterval(() => { if (!document.hidden) load(eventId, ctrl.signal); }, POLL_MS);
    const onVisible = () => { if (!document.hidden) load(eventId, ctrl.signal); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { ctrl.abort(); clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [eventId, load]);

  const cur = stats?.event?.id === eventId ? stats : null;
  // Progress counts people (a Couple ticket = 2, Family = 4), falling back to tickets for events without types.
  const pct = cur?.peopleTotal > 0 ? (cur.peopleIn / cur.peopleTotal) * 100 : 0;
  const isEventAdmin = !!eventId && canAdminEvent(user, eventId);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Live dashboard</h1>
          <p className="muted"><span className="live-dot" />Updates every {POLL_MS / 1000}s{cur ? ` · ${cur.event.name}` : ''}</p>
        </div>
        {isEventAdmin && (
          <Link className="btn btn-secondary" to={`/tv/${eventId}`}><Icon name="monitor" size={16} />TV mode</Link>
        )}
        <EventPicker events={events} value={eventId} onChange={setEventId} className="input select-lg" />
      </div>

      {isEventAdmin && <ConflictBanner eventId={eventId} />}
      {eventsStatus === 'error' && <LoadError what="your events" message={eventsError} onRetry={reload} />}

      {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}

      {cur && <div className="card" style={{ padding: 0, marginBottom: '1rem', overflow: 'hidden' }}><EventBanner event={{ ...cur.event, logo_url: events.find((e) => e.id === eventId)?.logo_url }} /></div>}

      {!cur ? (
        <div className="card empty">{eventId ? 'Loading…' : 'Select an event to see live numbers.'}</div>
      ) : (
        <>
          <div className="dash-top">
            <div className="card ring-card"><Ring pct={pct} /><div className="muted">checked in</div></div>
            <div className="kpis">
              <div className="card kpi kpi-ok"><Icon name="users" /><span className="kpi-label">People admitted</span><span className="stat">{cur.peopleIn}<small> / {cur.peopleTotal}</small></span></div>
              <div className="card kpi"><Icon name="calendar" /><span className="kpi-label">People today</span><span className="stat">{cur.peopleToday}</span></div>
              <div className="card kpi kpi-warn"><Icon name="ticket" /><span className="kpi-label">Tickets used</span><span className="stat">{cur.checkedIn}<small> / {cur.total}</small></span></div>
            </div>
          </div>

          <div className="card">
            <h2 className="card-title">Latest scans</h2>
            {cur.recent.length === 0 ? (
              <div className="empty">No scans yet.</div>
            ) : (
              <ul className="feed">
                {cur.recent.map((s) => (
                  <li key={s.id}>
                    <span className="avatar">{(s.attendee_name || '?').slice(0, 1).toUpperCase()}</span>
                    <span className="feed-main"><b>{s.attendee_name || 'Unknown'}</b><small>{s.ticket_code} · {s.checked_in_by}</small></span>
                    {s.people > 1 && <span className="badge" style={{ background: 'var(--success-soft)', color: 'var(--success-color)' }}>+{s.people}</span>}
                    <span className="badge">{s.ticket_type}</span>
                    <time className="muted">{new Date(s.checked_in_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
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
