import { useState, useMemo } from 'react';
import { api } from '../../lib/api';
import Icon from '../Icon';
import EventLogo from '../EventLogo';
import EventForm from './EventForm';
import { daysLabel, DEFAULT_TYPES } from '../../lib/events';
import { useDialog } from '../../hooks/useDialog';
import { useAuth } from '../../contexts/AuthContext';
import { useToast } from '../../contexts/toastContext';
import { isMaster } from '../../lib/roles';
import Pager from '../Pager';

const PAGE = 10;

export default function EventsPanel({ events, refresh }) {
  const dialog = useDialog();
  const toast = useToast();
  const { user } = useAuth();
  const master = isMaster(user);   // only a master admin creates or deletes events; an event admin edits the ones they run
  const [editingId, setEditingId] = useState(null);
  const setNotice = (n) => (n.ok ? toast.ok(n.text) : toast.error(n.text));
  const [find, setFind] = useState('');
  const [evPage, setEvPage] = useState(1);
  const shown = useMemo(() => {
    const t = find.trim().toLowerCase();
    return t ? events.filter((e) => `${e.name} ${e.venue || ''}`.toLowerCase().includes(t)) : events;
  }, [events, find]);
  const pageRows = shown.slice((evPage - 1) * PAGE, evPage * PAGE);

  const [importEventId, setImportEventId] = useState('');
  const [file, setFile] = useState(null);
  const [importMsg, setImportMsg] = useState(null);
  const [importing, setImporting] = useState(false);

  const create = async (body) => {
    await api.post('/api/events', body);
    setNotice({ ok: true, text: 'Event created.' });
    refresh();
  };

  const save = (id) => async (body) => {
    await api.patch(`/api/events/${id}`, body);
    setEditingId(null);
    setNotice({ ok: true, text: 'Event updated. Scanners see the changes on their next load.' });
    refresh();
  };

  const deleteEvent = async (ev) => {
    const typed = await dialog.prompt({
      title: `Delete "${ev.name}"?`,
      message: 'This permanently deletes the event and ALL of its tickets, entries and flags. This cannot be undone.',
      label: 'Type the event name to confirm', requireText: ev.name, confirmLabel: 'Delete event', danger: true, maxLength: 200,
    });
    if (typed === null) return;
    try {
      await api.del(`/api/events/${ev.id}`);
      refresh();
    } catch (err) {
      setNotice({ ok: false, text: err.message });
    }
  };

  // Sample sheet with the exact column names; one example row per ticket type of the selected event.
  const downloadSample = () => {
    const ev = events.find((x) => x.id === importEventId);
    const types = ev?.ticket_types?.length ? ev.ticket_types : DEFAULT_TYPES;
    const rows = types.map((t, i) => [`TKT-${String(i + 1).padStart(4, '0')}`, `Guest ${i + 1} (${t.name})`, t.name]);
    const csv = '\uFEFF' + ['ticket_code,attendee_name,ticket_type', ...rows.map((r) => r.join(','))].join('\r\n') + '\r\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = 'tickets-sample.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const importCsv = async (e) => {
    e.preventDefault();
    if (!file || !importEventId) return;
    setImporting(true);
    setImportMsg(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const r = await api.upload(`/api/events/${importEventId}/tickets/upload`, fd);
      setImportMsg({ ok: true, text: `Imported ${r.imported} tickets · ${r.skipped} duplicates skipped · ${r.invalid} invalid rows.` });
      setFile(null);
      e.target.reset();
      refresh();
    } catch (err) {
      setImportMsg({ ok: false, text: err.message });
    } finally {
      setImporting(false);
    }
  };

  return (
    <>
      <div className="grid-2">
        {master && (
          <div className="card">
            <h2 className="card-title">Create New Event</h2>
            <EventForm submitLabel="Create Event" onSubmit={create} />
          </div>
        )}

        <div className="card">
          <h2 className="card-title">Import Tickets (CSV)</h2>
          <form onSubmit={importCsv}>
            <label className="label">Target Event</label>
            <select className="input" value={importEventId} onChange={(e) => setImportEventId(e.target.value)} required>
              <option value="">Select event…</option>
              {events.map((ev) => <option key={ev.id} value={ev.id}>{ev.name}</option>)}
            </select>
            <div className="sample-box">
              <div>
                <b>Not sure about the format?</b>
                <div className="muted" style={{ fontSize: '.8rem' }}>Download the sample, open it in Excel, paste your tickets under the column names, then Save As <b>CSV UTF-8</b> and upload it here.</div>
              </div>
              <button type="button" className="btn btn-secondary" onClick={downloadSample}><Icon name="download" size={16} />Sample CSV</button>
            </div>
            <label className="label">CSV file</label>
            <input type="file" accept=".csv,text/csv" className="input" onChange={(e) => setFile(e.target.files[0] || null)} required />
            <p className="muted" style={{ fontSize: '.8rem', marginBottom: '1rem' }}>
              Columns: <b>ticket_code</b> (the number in the barcode/QR), <b>attendee_name</b>, <b>ticket_type</b> (must be one of this event's types; blank = first type).
              Duplicates are skipped. Max 5 MB. You can also add or edit single barcodes in the Barcodes tab.
            </p>
            <button className="btn btn-block" disabled={importing || !file || !importEventId}>{importing ? 'Importing…' : 'Import Tickets'}</button>
            {importMsg && <div className={`alert ${importMsg.ok ? 'alert-ok' : 'alert-error'}`} style={{ marginTop: '1rem' }}>{importMsg.text}</div>}
          </form>
        </div>
      </div>

      <div className="card" style={{ marginTop: '1.25rem' }}>
        <h2 className="card-title">Events ({events.length})</h2>
        {events.length > PAGE && <input className="input compact" style={{ width: '100%', marginBottom: '.8rem' }} placeholder="Search events…" aria-label="Search events" value={find} onChange={(e) => { setFind(e.target.value); setEvPage(1); }} />}
        {events.length === 0 ? <p className="muted">{master ? 'No events yet.' : 'You do not administer any event yet.'}</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table cards">
              <thead><tr><th>Event</th><th>Days</th><th>Ticket types</th><th>Tickets</th><th /></tr></thead>
              <tbody>
                {pageRows.map((ev) => (editingId === ev.id ? (
                  <tr key={ev.id}>
                    <td colSpan={5} style={{ padding: '1rem .25rem' }}>
                      <EventForm initial={ev} submitLabel="Save changes" onSubmit={save(ev.id)} onCancel={() => setEditingId(null)} />
                    </td>
                  </tr>
                ) : (
                  <tr key={ev.id}>
                    <td data-label="Event">
                      <div className="event-row">
                        <EventLogo event={ev} size={40} />
                        <div><b>{ev.name}</b><small>{ev.venue || 'No venue'}</small></div>
                      </div>
                    </td>
                    <td data-label="Days">{ev.days?.length ? daysLabel(ev.days) : (ev.date ? new Date(ev.date).toLocaleDateString() : '—')}</td>
                    <td data-label="Types">{ev.ticket_types?.length ? ev.ticket_types.map((t) => <span key={t.id} className="badge" style={{ marginRight: 4 }} title={t.perks || ''}>{t.name}{t.people > 1 ? ` ×${t.people}` : ''}</span>) : <span className="muted">none</span>}</td>
                    <td data-label="Tickets">{ev.tickets?.[0]?.count ?? 0}{ev.capacity ? ` / ${ev.capacity}` : ''}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button className="icon-btn" onClick={() => setEditingId(ev.id)} title="Edit event" aria-label={`Edit ${ev.name}`}><Icon name="edit" /></button>
                      {master && <button className="icon-btn danger" onClick={() => deleteEvent(ev)} title="Delete event" aria-label={`Delete ${ev.name}`}><Icon name="trash" /></button>}
                    </td>
                  </tr>
                )))}
              </tbody>
            </table>
          </div>
        )}
        {shown.length > PAGE && <Pager page={evPage} pages={Math.ceil(shown.length / PAGE)} total={shown.length} onPage={setEvPage} noun="events" />}
      </div>
    </>
  );
}
