import { useState, useEffect, useCallback } from 'react';
import { api } from '../../lib/api';
import Icon from '../Icon';
import { saveBlob, safeName } from '../../lib/download';
import EventPicker from '../EventPicker';
import { LoadError, SkeletonBlock } from '../LoadState';
import { useSelectedEvent } from '../../contexts/eventsContext';

const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

function Bar({ label, value, max, extra }) {
  return (
    <div style={{ marginBottom: '0.9rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.9rem', marginBottom: '0.3rem' }}>
        <span>{label}</span><span style={{ color: 'var(--text-secondary)' }}>{extra ?? value}</span>
      </div>
      <div className="bar"><div style={{ width: `${pct(value, max)}%` }} /></div>
    </div>
  );
}

export default function ReportsPanel({ events }) {
  const [eventId, setEventId] = useSelectedEvent(events);
  const [r, setR] = useState(null);
  const [error, setError] = useState('');

  const [tick, setTick] = useState(0);   // bumping it re-runs the load (Retry)
  const retry = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (!eventId) return undefined;
    const ctrl = new AbortController();
    setR(null); setError('');
    api.get(`/api/events/${eventId}/report`, { signal: ctrl.signal })
      .then((d) => { setR(d.report); setError(''); })
      .catch((e) => { if (!ctrl.signal.aborted) setError(e.message); });
    return () => ctrl.abort();
  }, [eventId, tick]);

  const eventName = events.find((e) => e.id === eventId)?.name || 'event';
  const exportCsv = async () => {
    try { saveBlob(await api.download(`/api/events/${eventId}/export/attendance`), `attendance-${safeName(eventName)}.csv`); }
    catch (e) { setError(e.message); }
  };

  if (!events.length) return <div className="card glass"><p style={{ color: 'var(--text-secondary)' }}>No event to report on yet.</p></div>;

  const peak = r ? Math.max(1, ...r.hourly.map((h) => h.count)) : 1;
  const maxGate = r ? Math.max(1, ...r.byGate.map((g) => g.count)) : 1;

  return (
    <>
      <div className="toolbar">
        <EventPicker events={events} value={eventId} onChange={setEventId} style={{ maxWidth: 360 }} />
        <button className="btn btn-secondary" onClick={exportCsv} disabled={!eventId}><Icon name="download" size={16} />Export CSV</button>
        <button className="btn btn-secondary" onClick={() => window.print()} disabled={!r}><Icon name="printer" size={16} />Print / Save as PDF</button>
      </div>
      <div className="print-only"><h1>{eventName} — attendance report</h1><p>Generated {new Date().toLocaleString()}</p></div>
      {error && <LoadError what="the report" message={error} onRetry={retry} />}
      {!r && !error && <div className="card glass"><SkeletonBlock lines={4} /></div>}

      {r && (
        <>
          <div className="stat-grid" style={{ marginBottom: '1.5rem' }}>
            <div className="card glass"><div className="label">People admitted</div><div className="stat">{r.peopleIn}<small style={{ fontSize: '1.1rem', color: 'var(--text-secondary)' }}> / {r.peopleTotal}</small></div>
              <div style={{ color: 'var(--text-secondary)' }}>{r.checkedIn} of {r.total} tickets used ({pct(r.peopleIn, r.peopleTotal)}%)</div></div>
            <div className="card glass"><div className="label">Duplicate scans</div><div className="stat">{r.duplicates}</div></div>
            <div className="card glass"><div className="label">Unknown tickets</div><div className="stat">{r.notFound}</div></div>
            <div className="card glass"><div className="label">Wrong-day scans</div><div className="stat">{r.wrongDay ?? 0}</div></div>
            <div className="card glass"><div className="label">First / last scan</div>
              <div style={{ marginTop: '0.5rem' }}>{r.firstScan ? new Date(r.firstScan).toLocaleString() : '—'}</div>
              <div>{r.lastScan ? new Date(r.lastScan).toLocaleString() : '—'}</div></div>
          </div>

          <div className="grid-2">
            <div className="card glass">
              <h2 className="card-title">By ticket type</h2>
              {r.byType.map((t) => <Bar key={t.type} label={t.type} value={t.checkedIn} max={t.total} extra={`${t.checkedIn} / ${t.total}${t.people ? ` · ${t.people} people` : ''}`} />)}
              {!r.byType.length && <p style={{ color: 'var(--text-secondary)' }}>No tickets.</p>}
            </div>
            <div className="card glass">
              <h2 className="card-title">By gate</h2>
              {r.byGate.map((g) => <Bar key={g.gate} label={g.gate} value={g.count} max={maxGate} />)}
              {!r.byGate.length && <p style={{ color: 'var(--text-secondary)' }}>No scans yet.</p>}
            </div>
          </div>

          {r.byDay?.length > 0 && (
            <div className="card glass" style={{ marginTop: '2rem' }}>
              <h2 className="card-title">People per event day</h2>
              {r.byDay.map((d) => <Bar key={d.day} label={new Date(`${d.day}T00:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} value={d.people} max={Math.max(1, ...r.byDay.map((x) => x.people))} extra={`${d.people} people · ${d.tickets} tickets`} />)}
            </div>
          )}

          <div className="card glass" style={{ marginTop: '2rem' }}>
            <h2 className="card-title">Arrivals per hour{r.hourly.length > 48 ? ' (busiest 48 hours)' : ''}</h2>
            {(r.hourly.length > 48 ? [...r.hourly].sort((a, b) => b.count - a.count).slice(0, 48).sort((a, b) => a.hour.localeCompare(b.hour)) : r.hourly).map((h) => (
              <Bar key={h.hour} label={new Date(h.hour).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} value={h.count} max={peak} />
            ))}
            {!r.hourly.length && <p style={{ color: 'var(--text-secondary)' }}>No scans yet.</p>}
          </div>
        </>
      )}
    </>
  );
}
