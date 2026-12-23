import { useState } from 'react';
import Icon from './Icon';
import { useConflicts } from '../contexts/ConflictsContext';
import { useDialog } from '../hooks/useDialog';

const KIND = {
  offline_conflict: 'Admitted twice · offline conflict',
  two_counters: 'Scanned at two counters',
};
const at = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');
const who = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

function Detail({ c }) {
  if (c.kind === 'offline_conflict') {
    return (
      <>
        Admitted at <b>{c.first_gate}</b> ({at(c.first_at)}) <b>and again</b> offline at <b>{c.second_gate}</b> ({at(c.second_at)}).
        {' '}Both parties were let in ({who(c.people)} each time) — the same ticket may have been shared or copied.
      </>
    );
  }
  return (
    <>
      Used at <b>{c.first_gate}</b> ({at(c.first_at)}), then scanned at a different counter, <b>{c.second_gate}</b> ({at(c.last_at || c.second_at)}).
      {c.attempts > 1 && <> {c.attempts} attempts there.</>} Entry was refused at the second counter.
    </>
  );
}

/** Admin dashboard notification: tickets that need a human decision. Stays until each one is marked reviewed. */
export default function ConflictBanner({ eventId }) {
  const { conflicts: all, resolve } = useConflicts();
  const conflicts = eventId ? all.filter((c) => c.event_id === eventId) : all;   // the dashboard shows the selected event's flags
  const dialog = useDialog();
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  if (!conflicts.length) return null;

  const review = async (c) => {
    const note = await dialog.prompt({
      title: `Mark ${c.ticket_code} as reviewed`, message: 'Add a note for the record (optional). The flag is removed from this list.',
      label: 'Note', placeholder: 'e.g. checked ID, same family', confirmLabel: 'Mark reviewed', maxLength: 300,
    });
    if (note === null) return;
    setBusy(c.id);
    setError('');
    try { await resolve(c.id, note.trim()); } catch (e) { setError(e.message); }
    setBusy(null);
  };

  return (
    <section className="conflict-card" role="alert" aria-label="Tickets that need review">
      <div className="conflict-head">
        <Icon name="alert" size={22} />
        <div>
          <b>{conflicts.length} ticket{conflicts.length === 1 ? '' : 's'} need{conflicts.length === 1 ? 's' : ''} review</b>
          <div className="conflict-sub">The same ticket was used in two places. Check the attendees at the gate and mark each one reviewed.</div>
        </div>
      </div>
      {error && <div className="alert alert-error" style={{ margin: '.6rem 0 0' }}>{error}</div>}
      <ul className="conflict-list">
        {conflicts.map((c) => (
          <li key={c.id}>
            <div className="conflict-main">
              <div className="conflict-title">
                <span className="badge badge-danger">{KIND[c.kind] || c.kind}</span>
                <b style={{ fontFamily: 'monospace' }}>{c.ticket_code}</b>
                <span>{c.attendee_name || 'Unknown attendee'}</span>
                {c.ticket_type && <span className="badge">{c.ticket_type}</span>}
                {c.event_name && <span className="muted">· {c.event_name}</span>}
              </div>
              <div className="conflict-detail"><Detail c={c} /></div>
            </div>
            <button type="button" className="btn btn-secondary" disabled={busy === c.id} onClick={() => review(c)}>
              <Icon name="check" size={14} />Mark reviewed
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
