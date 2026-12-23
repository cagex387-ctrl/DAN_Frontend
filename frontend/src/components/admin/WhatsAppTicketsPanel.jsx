import { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '../../lib/api';
import Icon from '../Icon';
import Modal from '../Modal';
import Pager from '../Pager';
import EventPicker from '../EventPicker';
import { SkeletonRows, LoadError } from '../LoadState';
import TypeSelect from './TypeSelect';
import { typeInfo } from '../../lib/events';
import { saveBlob } from '../../lib/download';
import { rupees } from '../../lib/ticketText';
import { sendTicket, openChat, isTouchDevice, ticketMessage, ticketFileName } from '../../lib/whatsapp';
import { useDialog } from '../../hooks/useDialog';
import { useDebounced } from '../../hooks/useDebounced';
import { useAuth } from '../../contexts/AuthContext';
import { useSelectedEvent } from '../../contexts/eventsContext';
import { useToast } from '../../contexts/toastContext';
import { canAdminEvent } from '../../lib/roles';

const EMPTY = { attendeeName: '', phone: '', ticketType: '', quantity: '1', price: '' };
const LIMIT = 25;

const peopleOf = (event, t) => t.people_override || typeInfo(event, t.ticket_type)?.people || 1;

export default function WhatsAppTicketsPanel({ events }) {
  const dialog = useDialog();
  const toast = useToast();
  const { user } = useAuth();
  const [eventId, setEventId] = useSelectedEvent(events);
  const admin = !!eventId && canAdminEvent(user, eventId);   // an admin of this event sees everyone's tickets and can void; a distributor only their own
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');                       // how to finish sending on a PC (stays visible, unlike a toast)
  const [data, setData] = useState({ tickets: [], total: 0 });
  const [state, setState] = useState({ loading: true, error: '' });
  const [search, setSearch] = useState('');
  const q = useDebounced(search, 300);
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState(null);                // { ticket, people, price, blob, url }

  const event = useMemo(() => events.find((e) => e.id === eventId), [events, eventId]);
  useEffect(() => { setForm(EMPTY); setPage(1); }, [eventId]);
  useEffect(() => { setPage(1); }, [q]);

  const load = useCallback(async () => {
    if (!eventId) return;
    setState((s) => ({ ...s, loading: true }));
    try {
      const qs = new URLSearchParams({ page, limit: LIMIT });
      if (q) qs.set('search', q);
      setData(await api.get(`/api/events/${eventId}/tickets/whatsapp?${qs}`));
      setState({ loading: false, error: '' });
    } catch (e) { setState({ loading: false, error: e.message }); }
  }, [eventId, page, q]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => () => { if (preview?.url) URL.revokeObjectURL(preview.url); }, [preview]);

  const openPreview = async (ticket, price) => {
    const people = peopleOf(event, ticket);
    const { renderTicket } = await import('../../lib/ticketImage');   // the canvas code only loads when a ticket is drawn
    const blob = await renderTicket({ event, ticket, people, price });
    setPreview({ ticket, people, price, blob, url: URL.createObjectURL(blob) });
  };

  const create = async (e) => {
    e.preventDefault();
    setBusy(true); setNote('');
    try {
      const r = await api.post(`/api/events/${eventId}/tickets/whatsapp`, form);
      setForm({ ...EMPTY, ticketType: form.ticketType });
      setPage(1); load();
      await openPreview(r.ticket, r.ticket.price);
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  // Opens the buyer's chat with the message written, the ticket link included (WhatsApp shows the ticket as a preview).
  const openBuyerChat = async () => {
    const { ticket, people, blob } = preview;
    const win = isTouchDevice() ? null : window.open('', '_blank');   // reserve the tab now: a popup blocker would stop a delayed one
    setBusy(true);
    try {
      const { token } = await api.putBlob(`/api/events/${eventId}/tickets/${ticket.id}/image`, blob);
      const text = `${ticketMessage({ event, ticket, people })}

🎟️ Your ticket: ${window.location.origin}/t/${token}`;
      api.post(`/api/events/${eventId}/tickets/${ticket.id}/sent`).then(load).catch(() => {});
      setPreview(null);
      setNote(`WhatsApp opened on ${ticket.attendee_name}'s chat (+${ticket.buyer_phone}). Just press Send.`);
      openChat({ phone: ticket.buyer_phone, text, win });
    } catch (err) {
      win?.close();
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    const { ticket, people, blob } = preview;
    const text = ticketMessage({ event, ticket, people });
    const r = await sendTicket({ blob, phone: ticket.buyer_phone, text, filename: ticketFileName(ticket) });
    if (!r.ok) return;
    api.post(`/api/events/${eventId}/tickets/${ticket.id}/sent`).then(load).catch(() => {});
    setPreview(null);
    if (r.how === 'web') {
      setNote(r.copied
        ? 'WhatsApp Web opened. The ticket image is copied: click the message box and press Ctrl+V, then Send. (It is also saved in your Downloads.)'
        : 'WhatsApp Web opened. The ticket image was saved to your Downloads: attach it with the + button, then Send.');
    } else toast.ok('Choose the buyer\'s chat in WhatsApp to finish sending.');
  };

  const resend = async (t) => {
    setNote('');
    try { await openPreview(t, t.price); } catch (err) { toast.error(err.message); }
  };

  const setStatus = async (t, status) => {
    try {
      if (status === 'void') {
        const reason = await dialog.prompt({ title: `Void ticket ${t.ticket_code}?`, message: 'It will be refused at every gate until you restore it.', label: 'Reason (optional)', defaultValue: 'Refunded', confirmLabel: 'Void ticket', danger: true, maxLength: 200 });
        if (reason === null) return;
        await api.patch(`/api/events/${eventId}/tickets/${t.id}`, { status, voidReason: reason });
      } else {
        await api.patch(`/api/events/${eventId}/tickets/${t.id}`, { status });
      }
      load();
    } catch (e) { toast.error(e.message); }
  };

  const qty = Math.max(1, parseInt(form.quantity, 10) || 1);
  const total = form.price !== '' && Number.isFinite(Number(form.price)) ? Number(form.price) * qty : null;
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const cols = admin ? 8 : 7;

  if (!events.length) return <div className="card glass"><p style={{ color: 'var(--text-secondary)' }}>You are not on any event yet. Ask an admin to add you.</p></div>;

  return (
    <div className="card glass">
      <div className="toolbar">
        <EventPicker events={events} value={eventId} onChange={setEventId} />
      </div>
      <p className="muted" style={{ fontSize: '.88rem', marginBottom: '.9rem' }}>
        Creates the ticket (barcode starts with <b>DAN</b>), draws it as an image and sends it to the buyer on WhatsApp. One barcode admits the whole group in one scan.
      </p>

      <form className="wa-form" onSubmit={create}>
        <input className="input compact" placeholder="Buyer name *" value={form.attendeeName} required maxLength={120} onChange={set('attendeeName')} aria-label="Buyer name" autoComplete="off" />
        <input className="input compact" type="tel" inputMode="tel" placeholder="WhatsApp number * (98765 43210)" value={form.phone} required maxLength={20} onChange={set('phone')} aria-label="WhatsApp number" autoComplete="off" />
        <TypeSelect event={event} value={form.ticketType} onChange={(v) => setForm((f) => ({ ...f, ticketType: v }))} />
        <input className="input compact" type="number" min="1" max="500" step="1" placeholder="Persons" value={form.quantity} onChange={set('quantity')} aria-label="Number of persons" />
        <input className="input compact" type="number" min="0" step="0.01" placeholder="Price per person (₹)" value={form.price} onChange={set('price')} aria-label="Price per person" />
        <button className="btn" disabled={busy}>{busy ? 'Creating…' : <><Icon name="whatsapp" size={16} />Create ticket</>}</button>
        {total !== null && <span className="muted wa-total">Total {rupees(total)}</span>}
      </form>

      {note && <div className="alert alert-ok" role="status">{note}</div>}

      <div className="toolbar" style={{ marginTop: '1rem' }}>
        <input className="input compact" placeholder="Search name, phone or ticket ID…" aria-label="Search sent tickets" value={search} onChange={(e) => setSearch(e.target.value)} />
        <span className="muted">{data.total.toLocaleString()} {admin ? 'sent tickets' : 'of your tickets'}</span>
      </div>

      {state.error && <LoadError what="the tickets" message={state.error} onRetry={load} />}
      <div style={{ overflowX: 'auto' }} aria-busy={state.loading}>
        <table className="table cards">
          <thead><tr><th scope="col">Ticket ID</th><th scope="col">Buyer</th><th scope="col">Type</th><th scope="col">Persons</th><th scope="col">Amount</th><th scope="col">Status</th>{admin && <th scope="col">Issued by</th>}<th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {state.loading && !data.tickets.length && <SkeletonRows rows={4} cols={cols} />}
            {data.tickets.map((t) => (
              <tr key={t.id}>
                <td data-label="Ticket ID" style={{ fontFamily: 'monospace', fontWeight: 600 }}>{t.ticket_code}</td>
                <td data-label="Buyer">{t.attendee_name}<div className="muted" style={{ fontSize: '.8rem' }}>+{t.buyer_phone}</div></td>
                <td data-label="Type"><span className="badge">{t.ticket_type}</span></td>
                <td data-label="Persons">{peopleOf(event, t)}</td>
                <td data-label="Amount">{t.price != null ? rupees(t.price * peopleOf(event, t)) : '—'}</td>
                <td data-label="Status">
                  {t.status === 'void' ? <div className="void-note"><span className="badge badge-danger">Void</span>{t.void_reason && <span className="muted" title={t.void_reason}> {t.void_reason}</span>}</div>
                    : t.checked_in ? <span style={{ color: 'var(--success-color)' }}><Icon name="check" size={14} style={{ verticalAlign: '-2px' }} /> Entered</span>
                      : <span className="muted">{t.last_sent_at ? `Sent ${new Date(t.last_sent_at).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : 'Not sent yet'}</span>}
                </td>
                {admin && <td data-label="Issued by">{t.issued_by_name ? <>{t.issued_by_name}{t.issuer?.username && <div className="muted" style={{ fontSize: '.8rem' }}>@{t.issuer.username}</div>}</> : '—'}</td>}
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <button className="icon-btn" onClick={() => resend(t)} title="Open ticket / send again" aria-label={`Send ticket ${t.ticket_code} again`}><Icon name="whatsapp" /></button>
                  {admin && (t.status === 'void'
                    ? <button className="icon-btn" onClick={() => setStatus(t, 'active')} title="Restore ticket" aria-label="Restore ticket"><Icon name="undo" /></button>
                    : <button className="icon-btn danger" onClick={() => setStatus(t, 'void')} title="Void ticket" aria-label="Void ticket"><Icon name="ban" /></button>)}
                </td>
              </tr>
            ))}
            {!state.loading && !state.error && !data.tickets.length && <tr><td colSpan={cols} style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>{q ? 'No ticket matches that search.' : 'No WhatsApp tickets yet.'}</td></tr>}
          </tbody>
        </table>
      </div>
      {data.total > LIMIT && <Pager page={page} pages={Math.max(1, Math.ceil(data.total / LIMIT))} total={data.total} onPage={setPage} noun="tickets" />}

      {preview && (
        <Modal label="Ticket preview" onClose={() => setPreview(null)} className="wa-modal">
          <div className="modal-head">
            <h3 style={{ margin: 0 }}>Ticket {preview.ticket.ticket_code}</h3>
            <button className="icon-btn" onClick={() => setPreview(null)} aria-label="Close"><Icon name="x" /></button>
          </div>
          <img className="wa-preview" src={preview.url} alt={`Ticket for ${preview.ticket.attendee_name}`} />
          <p className="muted" style={{ fontSize: '.82rem', margin: '.6rem 0' }}>
            <b>Open chat</b> goes straight to +{preview.ticket.buyer_phone} with the message ready, you only press Send. The ticket travels as a link that WhatsApp shows as a picture preview.
            <b> Share the image</b> sends the picture itself but asks you to choose the contact.
          </p>
          <div className="wa-actions">
            <button className="btn" onClick={openBuyerChat} disabled={busy} data-autofocus><Icon name="whatsapp" size={16} />{busy ? 'Preparing…' : `Open chat with +${preview.ticket.buyer_phone}`}</button>
            <button className="btn btn-secondary" onClick={send}><Icon name="share" size={16} />Share the image</button>
            <button className="btn btn-secondary" onClick={() => saveBlob(preview.blob, ticketFileName(preview.ticket))}><Icon name="download" size={16} />Download</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
