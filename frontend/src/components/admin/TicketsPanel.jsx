import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api } from '../../lib/api';
import Icon from '../Icon';
import TypeSelect from './TypeSelect';
import { fmtDay, typeInfo } from '../../lib/events';
import { saveBlob, safeName } from '../../lib/download';
import Pager from '../Pager';
import EventPicker from '../EventPicker';
import { SkeletonRows, LoadError } from '../LoadState';
import { useDialog } from '../../hooks/useDialog';
import { useDebounced } from '../../hooks/useDebounced';
import { useSelectedEvent } from '../../contexts/eventsContext';
import { useToast } from '../../contexts/toastContext';

const PAGE_SIZES = [25, 50, 100, 200];

// "code, name, type" per line (tab or comma separated, so a copy from Excel works) -> CSV text for the import endpoint
function pasteToCsv(text, defaultType) {
  const q = (v) => `"${String(v ?? '').trim().replace(/"/g, '""')}"`;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = lines.map((l) => {
    const [code, name = '', type = ''] = l.split(/\t|,/).map((x) => x.trim());
    return [code, name, type || defaultType || ''];
  }).filter((r) => r[0]);
  return { csv: ['ticket_code,attendee_name,ticket_type', ...rows.map((r) => r.map(q).join(','))].join('\n'), count: rows.length };
}

export default function TicketsPanel({ events }) {
  const dialog = useDialog();
  const toast = useToast();
  const [eventId, setEventId] = useSelectedEvent(events);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [prefix, setPrefix] = useState('');
  const [prefixes, setPrefixes] = useState([]);
  const [showAllPrefixes, setShowAllPrefixes] = useState(false);
  const [status, setStatus] = useState('all');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(50);
  const [data, setData] = useState({ tickets: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const setMsg = (m) => { if (m) (m.ok ? toast.ok(m.text) : toast.error(m.text)); };   // results show as toasts
  const [editing, setEditing] = useState(null); // { id, ticketCode, attendeeName, ticketType }
  const [adding, setAdding] = useState({ ticketCode: '', attendeeName: '', ticketType: '' });
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteType, setPasteType] = useState('');
  const [bulkType, setBulkType] = useState('');
  const [busy, setBusy] = useState(false);

  // Multi-select: explicit rows (kept across pages) or "everything matching the current search/filter"
  const [sel, setSel] = useState(() => new Map());   // id -> ticket row
  const [allMatching, setAllMatching] = useState(false);
  const [lastIdx, setLastIdx] = useState(null);

  const debounced = useDebounced(search);
  const debouncedPrefix = useDebounced(prefix, 250);

  useEffect(() => { setPage(1); }, [debounced, debouncedPrefix, status, eventId, limit]);
  useEffect(() => { setPrefix(''); setPrefixes([]); }, [eventId]);   // the previous event's chips must not linger
  // a selection only makes sense for the list it was made in
  useEffect(() => { setSel(new Map()); setAllMatching(false); setLastIdx(null); }, [debounced, debouncedPrefix, status, eventId]);

  const seq = useRef(0);   // only the newest request may update the table (a slow older one is ignored)
  const load = useCallback(async () => {
    if (!eventId) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const qs = new URLSearchParams({ page, limit, status });
      if (debounced) qs.set('search', debounced);
      if (debouncedPrefix) qs.set('prefix', debouncedPrefix);
      const d = await api.get(`/api/events/${eventId}/tickets?${qs}`);
      if (mine !== seq.current) return;
      setData(d);
      setLoadError('');
    } catch (e) {
      if (mine === seq.current) setLoadError(e.message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [eventId, page, limit, status, debounced, debouncedPrefix]);

  useEffect(() => { load(); }, [load]);

  // the first-two-letters groups (e.g. PI, BD) with counts; refreshed whenever the list changes
  useEffect(() => {
    if (!eventId) return;
    let alive = true;   // a slow answer for the previous event must not overwrite the new event's chips
    api.get(`/api/events/${eventId}/tickets/prefixes?len=2`).then((d) => { if (alive) setPrefixes(d.prefixes); }).catch(() => {});
    return () => { alive = false; };
  }, [eventId, data.total]);

  const clearSelection = useCallback(() => { setSel(new Map()); setAllMatching(false); setLastIdx(null); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !editing) clearSelection(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, clearSelection]);

  const run = async (fn, okText) => {
    setMsg(null);
    try {
      await fn();
      if (okText) setMsg({ ok: true, text: okText });
      await load();
      return true;
    } catch (e) {
      setMsg({ ok: false, text: e.message });
      return false;
    }
  };

  // ── single-ticket actions ────────────────────────────────────────────────
  const add = async (e) => {
    e.preventDefault();
    const ok = await run(() => api.post(`/api/events/${eventId}/tickets`, adding), 'Ticket added.');
    if (ok) setAdding({ ticketCode: '', attendeeName: '', ticketType: '' });
  };

  const saveEdit = async () => {
    const { id, origType, ...body } = editing;
    if (body.ticketType === origType) delete body.ticketType; // unchanged: don't re-validate a legacy type
    const ok = await run(() => api.patch(`/api/events/${eventId}/tickets/${id}`, body), 'Ticket updated.');
    if (ok) setEditing(null);
  };

  const toggle = (t) => run(() => api.patch(`/api/events/${eventId}/tickets/${t.id}`, { checkedIn: !t.checked_in }),
    t.checked_in ? `${t.ticket_code} reset — it can be scanned again.` : `${t.ticket_code} marked as checked in.`);

  const voidTicket = async (t) => {
    const reason = await dialog.prompt({
      title: `Void ticket ${t.ticket_code}?`, message: 'It will be refused at every gate until you restore it.',
      label: 'Reason (optional)', defaultValue: 'Refunded', confirmLabel: 'Void ticket', danger: true, maxLength: 200,
    });
    if (reason === null) return;
    run(() => api.patch(`/api/events/${eventId}/tickets/${t.id}`, { status: 'void', voidReason: reason }), `${t.ticket_code} voided.`);
  };
  const restoreTicket = (t) => run(() => api.patch(`/api/events/${eventId}/tickets/${t.id}`, { status: 'active' }), `${t.ticket_code} restored.`);

  const remove = async (t) => {
    if (!(await dialog.confirm({ title: `Delete ticket ${t.ticket_code}?`, message: 'This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
    run(() => api.del(`/api/events/${eventId}/tickets/${t.id}`), 'Ticket deleted.');
  };

  const exportCsv = async () => {
    try { saveBlob(await api.download(`/api/events/${eventId}/tickets/export`), `tickets-${safeName(events.find((x) => x.id === eventId)?.name)}.csv`); }
    catch (e) { setMsg({ ok: false, text: e.message }); }
  };

  // ── paste a list ─────────────────────────────────────────────────────────
  const importPasted = async () => {
    const { csv, count } = pasteToCsv(pasteText, pasteType);
    if (!count) { setMsg({ ok: false, text: 'Paste at least one barcode (one per line).' }); return; }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', new Blob([csv], { type: 'text/csv' }), 'pasted.csv');
      const r = await api.upload(`/api/events/${eventId}/tickets/upload`, fd);
      setMsg({ ok: true, text: `Added ${r.imported} · ${r.skipped} already existed · ${r.invalid} skipped${r.unknownTypes?.length ? ` (unknown types: ${r.unknownTypes.join(', ')})` : ''}.` });
      setPasteText('');
      await load();
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  // ── selection ────────────────────────────────────────────────────────────
  const event = events.find((x) => x.id === eventId);
  const rows = data.tickets;
  const selectedCount = allMatching ? data.total : sel.size;
  const pageAllSelected = rows.length > 0 && (allMatching || rows.every((t) => sel.has(t.id)));
  const canOfferAll = !allMatching && pageAllSelected && data.total > rows.length;

  const toggleRow = (t, idx, shift) => {
    if (allMatching) return;
    setSel((prev) => {
      const next = new Map(prev);
      const on = !prev.has(t.id);
      const [a, b] = shift && lastIdx != null ? [Math.min(lastIdx, idx), Math.max(lastIdx, idx)] : [idx, idx];
      for (let i = a; i <= b; i++) { if (on) next.set(rows[i].id, rows[i]); else next.delete(rows[i].id); }
      return next;
    });
    setLastIdx(idx);
  };

  const togglePage = () => {
    if (allMatching) { clearSelection(); return; }
    setSel((prev) => {
      const next = new Map(prev);
      if (pageAllSelected) rows.forEach((t) => next.delete(t.id)); else rows.forEach((t) => next.set(t.id, t));
      return next;
    });
  };

  // ── bulk actions ─────────────────────────────────────────────────────────
  const selectionBody = () => (allMatching ? { filter: { status, search: debounced, prefix: debouncedPrefix } } : { ids: [...sel.keys()] });
  const what = `${selectedCount.toLocaleString()} ticket${selectedCount === 1 ? '' : 's'}`;

  const bulk = async (action, extra = {}, ask) => {
    if (ask && !(await dialog.confirm(ask))) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.post(`/api/events/${eventId}/tickets/bulk`, { action, ...selectionBody(), ...extra });
      const d = r.detail;
      const text = {
        void: `Voided ${r.affected} ticket${r.affected === 1 ? '' : 's'}.`,
        restore: `Restored ${r.affected} ticket${r.affected === 1 ? '' : 's'}.`,
        delete: `Deleted ${r.affected} ticket${r.affected === 1 ? '' : 's'}.`,
        reset: `Reset ${r.affected} ticket${r.affected === 1 ? '' : 's'} — they can be scanned again.`,
        setType: `Changed the type of ${r.affected} ticket${r.affected === 1 ? '' : 's'} to ${extra.ticketType}.`,
        checkin: d ? `Checked in ${d.admitted}${d.alreadyIn ? ` · ${d.alreadyIn} were already in` : ''}${d.voided ? ` · ${d.voided} voided (skipped)` : ''}${d.failed ? ` · ${d.failed} failed` : ''}.` : 'Done.',
      }[action];
      setMsg({ ok: true, text: r.skipped && action !== 'checkin' ? `${text} ${r.skipped} not changed.` : text });
      clearSelection();
      await load();
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const bulkDelete = async () => {
    if (allMatching || selectedCount > 20) {
      const typed = await dialog.prompt({
        title: `Delete ${what}?`, message: 'They are permanently removed with all their entries. This cannot be undone.',
        label: 'Type DELETE to confirm', requireText: 'DELETE', confirmLabel: `Delete ${selectedCount.toLocaleString()}`, danger: true,
      });
      if (typed === null) return;
      bulk('delete');
    } else {
      bulk('delete', {}, { title: `Delete ${what}?`, message: 'They are permanently removed. This cannot be undone.', confirmLabel: 'Delete', danger: true });
    }
  };
  const bulkVoid = async () => {
    const reason = await dialog.prompt({
      title: `Void ${what}?`, message: 'They will be refused at every gate until restored.',
      label: 'Reason (optional)', defaultValue: 'Refunded', confirmLabel: 'Void', danger: true, maxLength: 200,
    });
    if (reason === null) return;
    bulk('void', { voidReason: reason });
  };
  const bulkType_ = () => {
    const t = bulkType || event?.ticket_types?.[0]?.name;
    if (!t) return;
    bulk('setType', { ticketType: t }, { title: `Change type of ${what}?`, message: `They will all become "${t}".`, confirmLabel: 'Change type' });
  };

  // Export exactly what is selected (all pages when "everything matching" is on)
  const exportSelected = async () => {
    setBusy(true);
    try {
      const body = allMatching ? { filter: { status, search: debounced || undefined, prefix: debouncedPrefix || undefined } } : { ids: [...sel.keys()] };
      saveBlob(await api.post(`/api/events/${eventId}/tickets/export-selected`, body, { blob: true, timeout: 90000 }), `selected-tickets-${safeName(event?.name)}.csv`);
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };

  const pages = Math.max(1, Math.ceil((data.total || 0) / limit));
  const setEdit = (k) => (e) => setEditing((x) => ({ ...x, [k]: e.target.value }));
  const hasTypes = useMemo(() => (event?.ticket_types || []).length > 0, [event]);

  if (!events.length) return <div className="card glass"><p style={{ color: 'var(--text-secondary)' }}>No event to manage yet.</p></div>;

  return (
    <div className="card glass">
      <div className="toolbar">
        <EventPicker events={events} value={eventId} onChange={setEventId} />
        <input className="input compact" placeholder="Search barcode or name…" aria-label="Search barcode or name" value={search} onChange={(e) => setSearch(e.target.value)} />
        <input className="input compact" placeholder="Starts with… (e.g. PI)" value={prefix} maxLength={30} autoCapitalize="characters" spellCheck={false}
          onChange={(e) => setPrefix(e.target.value.toUpperCase())} aria-label="Barcode starts with" style={{ flex: '0 1 190px', fontFamily: 'monospace' }} />
        <select className="input compact" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="all">All</option>
          <option value="in">Checked in</option>
          <option value="out">Not checked in</option>
          <option value="void">Voided</option>
        </select>
        <button className="btn btn-secondary" onClick={exportCsv}><Icon name="download" size={16} />Export CSV</button>
      </div>

      {prefixes.length > 1 && (
        <div className="prefix-chips" aria-label="Barcode prefixes">
          <button type="button" className={`prefix-chip ${prefix === '' ? 'active' : ''}`} onClick={() => setPrefix('')}>All</button>
          {(showAllPrefixes ? prefixes : prefixes.slice(0, 14)).map((p) => (
            <button key={p.prefix} type="button" className={`prefix-chip ${prefix === p.prefix ? 'active' : ''}`} onClick={() => setPrefix(prefix === p.prefix ? '' : p.prefix)}
              title={`${p.total} tickets · ${p.used} checked in${p.voided ? ` · ${p.voided} voided` : ''}`}>
              <b>{p.prefix}</b> {p.total.toLocaleString()}<small>{p.used ? ` · ${p.used} in` : ''}</small>
            </button>
          ))}
          {prefixes.length > 14 && <button type="button" className="link-btn" onClick={() => setShowAllPrefixes((v) => !v)}>{showAllPrefixes ? 'Fewer' : `+${prefixes.length - 14} more`}</button>}
        </div>
      )}

      <form className="toolbar" onSubmit={add}>
        <input className="input compact" placeholder="New barcode *" aria-label="New barcode" value={adding.ticketCode} required maxLength={100}
          onChange={(e) => setAdding({ ...adding, ticketCode: e.target.value })} />
        <input className="input compact" placeholder="Attendee name" aria-label="Attendee name" value={adding.attendeeName} maxLength={120}
          onChange={(e) => setAdding({ ...adding, attendeeName: e.target.value })} />
        <TypeSelect event={event} value={adding.ticketType} onChange={(v) => setAdding({ ...adding, ticketType: v })} />
        <button className="btn"><Icon name="plus" size={16} />Add</button>
        <button type="button" className="btn btn-secondary" onClick={() => setPasteOpen((o) => !o)} aria-expanded={pasteOpen}>Paste many</button>
      </form>

      {pasteOpen && (
        <div className="paste-box">
          <div className="muted" style={{ fontSize: '.85rem', marginBottom: '.5rem' }}>
            One ticket per line: <b>barcode</b>, name, type — name and type are optional (copy straight from Excel works). Tickets without a type use the one chosen below.
          </div>
          <textarea className="input" rows={6} value={pasteText} onChange={(e) => setPasteText(e.target.value)} spellCheck={false}
            placeholder={'TKT-1001, Asha Rao, Couple\nTKT-1002, Ben Cole\nTKT-1003'} style={{ fontFamily: 'monospace' }} />
          <div className="toolbar" style={{ marginBottom: 0 }}>
            {hasTypes && <TypeSelect event={event} value={pasteType} onChange={setPasteType} ariaLabel="Default ticket type" />}
            <button type="button" className="btn" disabled={busy || !pasteText.trim()} onClick={importPasted}>{busy ? 'Adding…' : `Add ${pasteToCsv(pasteText, pasteType).count || ''} tickets`}</button>
            <button type="button" className="btn btn-secondary" onClick={() => { setPasteText(''); setPasteOpen(false); }}>Close</button>
          </div>
        </div>
      )}

      {loadError && <LoadError what="the tickets" message={loadError} onRetry={load} />}

      {(canOfferAll || allMatching) && (
        <div className="select-banner">
          {allMatching
            ? <>All <b>{data.total.toLocaleString()}</b> tickets matching this search / filter are selected. <button type="button" className="link-btn" onClick={clearSelection}>Clear selection</button></>
            : <>All {rows.length} on this page are selected. <button type="button" className="link-btn" onClick={() => { setAllMatching(true); setSel(new Map()); }}>Select all {data.total.toLocaleString()} matching tickets</button></>}
        </div>
      )}

      <div style={{ overflowX: 'auto' }} aria-busy={loading}>
        <table className="table cards">
          <thead>
            <tr>
              <th scope="col" style={{ width: 36 }}>
                <input type="checkbox" className="check" checked={pageAllSelected} onChange={togglePage} aria-label="Select all tickets on this page" disabled={!rows.length} />
              </th>
              <th scope="col">Barcode</th><th scope="col">Attendee</th><th scope="col">Type</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t, idx) => (editing?.id === t.id ? (
              <tr key={t.id}>
                <td />
                <td data-label="Barcode"><input className="input compact" aria-label="Barcode" value={editing.ticketCode} onChange={setEdit('ticketCode')} maxLength={100} /></td>
                <td data-label="Attendee"><input className="input compact" aria-label="Attendee name" value={editing.attendeeName} onChange={setEdit('attendeeName')} maxLength={120} /></td>
                <td data-label="Type"><TypeSelect event={event} value={editing.ticketType} onChange={(v) => setEditing((x) => ({ ...x, ticketType: v }))} /></td>
                <td />
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <button className="icon-btn" onClick={saveEdit} title="Save" aria-label="Save"><Icon name="save" /></button>
                  <button className="icon-btn" onClick={() => setEditing(null)} title="Cancel" aria-label="Cancel"><Icon name="x" /></button>
                </td>
              </tr>
            ) : (
              <tr key={t.id} className={allMatching || sel.has(t.id) ? 'row-selected' : ''}>
                <td>
                  <input type="checkbox" className="check" checked={allMatching || sel.has(t.id)} disabled={allMatching}
                    onChange={() => {}} onClick={(e) => toggleRow(t, idx, e.shiftKey)} aria-label={`Select ticket ${t.ticket_code}`} />
                </td>
                <td data-label="Barcode" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{t.ticket_code}</td>
                <td data-label="Attendee">{t.attendee_name || '—'}{t.source === 'whatsapp' && t.issued_by_name && <div className="muted" style={{ fontSize: '.78rem' }}>Issued by {t.issued_by_name}{t.issuer?.username ? ` (@${t.issuer.username})` : ''}</div>}</td>
                <td data-label="Type">
                  {(() => {
                    const info = typeInfo(event, t.ticket_type);
                    return (
                      <span className="badge" title={info?.perks || ''}>
                        {t.ticket_type}{info?.people > 1 ? ` ×${info.people}` : ''}{info?.mode === 'daily' ? ' · daily' : ''}
                      </span>
                    );
                  })()}
                </td>
                <td data-label="Status">
                  {t.ticket_entries?.length ? (
                    <span className="day-chips">
                      {[...t.ticket_entries].sort((a, b) => a.day.localeCompare(b.day)).map((e) => (
                        <span key={e.day} className="day-chip" style={{ paddingRight: '.7rem' }} title={`${new Date(e.entered_at).toLocaleString()} · ${e.gate || ''} · ${e.people} ${e.people === 1 ? 'person' : 'people'}`}>
                          <Icon name="check" size={12} />{fmtDay(e.day)}
                        </span>
                      ))}
                    </span>
                  ) : t.checked_in
                    ? <span style={{ color: 'var(--success-color)' }} title={`${t.checked_in_by || ''}`}><Icon name="check" size={14} style={{ verticalAlign: '-2px', marginRight: 4 }} />{new Date(t.checked_in_at).toLocaleString()}</span>
                    : <span style={{ color: 'var(--text-secondary)' }}>Not yet</span>}
                  {t.status === 'void' && (
                    <div className="void-note"><span className="badge badge-danger">Void</span>{t.void_reason && <span className="muted" title={t.void_reason}> {t.void_reason}</span>}</div>
                  )}
                </td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {t.status === 'void'
                    ? <button className="icon-btn" onClick={() => restoreTicket(t)} title="Restore ticket" aria-label="Restore ticket"><Icon name="undo" /></button>
                    : <button className="icon-btn danger" onClick={() => voidTicket(t)} title="Void ticket (cancelled / refunded)" aria-label="Void ticket"><Icon name="ban" /></button>}
                  {t.status !== 'void' && (
                    <button className="icon-btn" onClick={() => toggle(t)} title={t.checked_in ? 'Reset (allow re-scan)' : 'Mark checked in'} aria-label={t.checked_in ? 'Reset check-in' : 'Mark checked in'}><Icon name={t.checked_in ? 'undo' : 'check'} /></button>
                  )}
                  <button className="icon-btn" onClick={() => setEditing({ id: t.id, ticketCode: t.ticket_code, attendeeName: t.attendee_name || '', ticketType: t.ticket_type || '', origType: t.ticket_type || '' })} title="Edit" aria-label="Edit"><Icon name="edit" /></button>
                  <button className="icon-btn danger" onClick={() => remove(t)} title="Delete" aria-label="Delete"><Icon name="trash" /></button>
                </td>
              </tr>
            )))}
            {loading && rows.length === 0 && <SkeletonRows rows={6} cols={6} />}
            {!loading && !loadError && rows.length === 0 && (
              <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>No tickets found.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Pager page={page} pages={pages} total={data.total} onPage={setPage} limit={limit} sizes={PAGE_SIZES} onLimit={setLimit} noun="tickets" />

      {selectedCount > 0 && (
        <div className="bulkbar" role="toolbar" aria-label="Actions for selected tickets">
          <b className="bulk-count">{selectedCount.toLocaleString()} selected</b>
          <button className="btn btn-secondary" disabled={busy} onClick={() => bulk('checkin', {}, { title: `Check in ${what}?`, message: 'They are marked as admitted (manual override). Voided tickets are skipped.', confirmLabel: 'Check in' })}><Icon name="check" size={14} />Check in</button>
          <button className="btn btn-secondary" disabled={busy} onClick={() => bulk('reset', {}, { title: `Reset ${what}?`, message: 'Their check-in is removed so they can be scanned again.', confirmLabel: 'Reset' })}><Icon name="undo" size={14} />Reset</button>
          <button className="btn btn-secondary" disabled={busy} onClick={bulkVoid}><Icon name="ban" size={14} />Void</button>
          <button className="btn btn-secondary" disabled={busy} onClick={() => bulk('restore', {}, { title: `Restore ${what}?`, message: 'They will be accepted at the gate again.', confirmLabel: 'Restore' })}>Restore</button>
          {hasTypes && (
            <span className="bulk-type">
              <TypeSelect event={event} value={bulkType} onChange={setBulkType} ariaLabel="New ticket type" />
              <button className="btn btn-secondary" disabled={busy} onClick={bulkType_}>Set type</button>
            </span>
          )}
          <button className="btn btn-secondary" disabled={busy} onClick={exportSelected}><Icon name="download" size={14} />Export</button>
          <button className="btn btn-secondary danger-btn" disabled={busy} onClick={bulkDelete}><Icon name="trash" size={14} />Delete</button>
          <button className="icon-btn" onClick={clearSelection} title="Clear selection (Esc)" aria-label="Clear selection"><Icon name="x" /></button>
        </div>
      )}
    </div>
  );
}
