import { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '../Icon';
import { LoadError, SkeletonRows } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { club } from '../../lib/club';
import { fmtMoney } from '../../lib/money';
import CardSheet from './CardSheet';
import ScanCardButton from './ScanCardButton';
import Modal from '../Modal';

const STATUS_FILTERS = [
  ['', 'Everyone'],
  ['active', 'Active'],
  ['closed', 'Settled'],
  ['blocked', 'Blocked'],
  ['lost', 'Lost'],
];

const PAGE = 100;

/**
 * The guest list: one row per card, with who holds it.
 *
 * The floor answers "what is happening at table 12". This answers the other question a club actually
 * gets asked - "where is Mr Vishwakarma, which card is his, and what is on it" - which the floor
 * plan cannot, because a name buried as the third card on a tile is a name nobody finds.
 *
 * It is deliberately a flat, searchable table rather than a prettier grouped view: the reason to
 * open it is almost always to find one person while they stand at the counter waiting.
 */
export default function GuestsPanel({ clubId, currency = 'INR', canWrite = false }) {
  const [data, setData] = useState(null);
  // The four tiles describe the whole club, whatever the list below is filtered to. They used to
  // be totalled over the filter, so "Settled" turned every tile to 0 and read as "no cards at all".
  const [clubTotals, setClubTotals] = useState(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [seatedOnly, setSeatedOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [openCardId, setOpenCardId] = useState(null);
  const toast = useToast();

  // Typing in the box must not fire a request per keystroke: a club with a season of cards behind it
  // is a real table scan on the server.
  const [term, setTerm] = useState('');
  const timer = useRef(0);
  useEffect(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { setTerm(query.trim()); setPage(0); }, 250);
    return () => clearTimeout(timer.current);
  }, [query]);

  const filtered = Boolean(term || status || seatedOnly);
  const load = useCallback(async (signal) => {
    try {
      const [list, whole] = await Promise.all([
        club.guests(clubId, {
          q: term || undefined,
          status: status || undefined,
          seated: seatedOnly ? true : undefined,
          limit: PAGE,
          offset: page * PAGE,
        }, { signal }),
        // Unfiltered, one row: only its totals are wanted.
        filtered ? club.guests(clubId, { limit: 1 }, { signal }) : null,
      ]);
      setData(list);
      setClubTotals((whole || list).totals);
      setError('');
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
    }
  }, [clubId, term, status, seatedOnly, page, filtered]);

  useEffect(() => {
    const ctrl = new AbortController();
    setData(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  // One form with both fields, rather than two prompt boxes one after the other. The old flow
  // asked for the name, waited, then asked for the phone - so a typo in the name could only be
  // fixed by cancelling out of the second box and starting again, and the person taking the
  // details could never see what they had already typed.
  const [editing, setEditing] = useState(null);

  /** Scanning a card in the guest list means "whose is this?". */
  const scanned = async (code) => {
    try {
      const { card } = await club.byCode(clubId, code);
      setEditing({
        id: card.id, cardCode: card.cardCode,
        guestName: card.guestName || '', guestPhone: card.guestPhone || '',
      });
      return true;
    } catch (e) { toast.error(e.message); return false; }
  };

  const saveGuest = async ({ id, guestName, guestPhone }) => {
    await club.updateCard(clubId, id, { guestName, guestPhone });
    toast.ok('Guest details saved');
    setEditing(null);
    load();
  };

  const clearFilters = () => { setQuery(''); setTerm(''); setStatus(''); setSeatedOnly(false); setPage(0); };
  const guests = data?.guests || [];
  const totals = clubTotals;
  const total = data?.total || 0;
  const pages = Math.ceil(total / PAGE);

  return (
    <>
      {error && <LoadError what="the guest list" message={error} onRetry={() => load()} />}

      {totals && (
        <div className="club-kpis">
          <Stat label="Cards" value={String(totals.cards)} sub={`${totals.seated} on a table`} />
          <Stat label="Standing" value={String(totals.standing)} sub="past the seats" tone={totals.standing > 0 ? 'warn' : ''} />
          <Stat label="On the cards" value={fmtMoney(totals.balanceMinor, currency)} sub="still to spend" />
          <Stat label="Served, unbilled" value={fmtMoney(totals.heldMinor, currency)} sub="held against open items" tone={totals.heldMinor > 0 ? 'warn' : ''} />
        </div>
      )}

      <div className="toolbar club-filters">
        <div className="input-group" style={{ maxWidth: 300 }}>
          <span className="input-addon"><Icon name="search" size={15} /></span>
          <input className="input" placeholder="Name, phone, card or table" value={query}
            onChange={(e) => setQuery(e.target.value)} aria-label="Find a guest" />
        </div>
        {canWrite && (
          <ScanCardButton onCode={scanned} label="Scan a card"
            title="Scan a card to put a name and number against it" />
        )}
      </div>

      {editing && (
        <GuestDetails guest={editing} onSave={saveGuest} onClose={() => setEditing(null)} />
      )}

      {/* One swipeable row on a phone rather than three wrapped ones - the same treatment the
          floor's filters get. See index.css. */}
      <div className="filter-chips" style={{ marginBottom: '.8rem' }}>
        <div className="chips" role="group" aria-label="Filter by card status">
          {STATUS_FILTERS.map(([id, name]) => (
            <button key={id || 'all'} type="button" className={`chip-btn ${status === id ? 'on' : ''}`}
              aria-pressed={status === id}
              onClick={() => {
                setStatus(id); setPage(0);
                // A settled card has left its table, so "Settled" and "At a table" can never both
                // match. Picking one drops the other rather than showing an empty list.
                if (id === 'closed') setSeatedOnly(false);
              }}>{name}</button>
          ))}
        </div>
        <button type="button" className={`chip-btn ${seatedOnly ? 'on' : ''}`} aria-pressed={seatedOnly}
          onClick={() => {
            setSeatedOnly((v) => !v); setPage(0);
            if (!seatedOnly && status === 'closed') setStatus('');
          }}>
          <Icon name="users" size={14} />At a table
        </button>
        {filtered && (
          <button type="button" className="chip-btn" onClick={clearFilters}>
            <Icon name="x" size={14} />Clear
          </button>
        )}
      </div>

      {filtered && data && (
        <p className="muted" style={{ fontSize: '.82rem', margin: '-.3rem 0 .6rem' }} aria-live="polite">
          {total === 1 ? '1 card matches' : `${total} cards match`}
          {data.totals && total > 0 && ` · ${fmtMoney(data.totals.balanceMinor, currency)} on them`}
        </p>
      )}

      <div className="card glass" style={{ padding: 0, overflowX: 'auto' }}>
        {/* `rows`: below 640px each row becomes a dense block (see index.css). A card each would be
            a 20,000px scroll on a club with a season of guests behind it. */}
        <table className="table rows t-guests">
          <thead>
            <tr>
              <th>Guest</th><th>Card</th><th>Table</th>
              <th className="num">On the card</th><th className="num">Spendable</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {!data ? <SkeletonRows rows={8} cols={6} /> : guests.length === 0 ? (
              <tr><td colSpan={6} className="empty">
                {filtered
                  ? <>No guest matches that. <button type="button" className="link-btn" onClick={clearFilters}>Show everyone</button></>
                  : 'No cards have been issued at this club yet.'}
              </td></tr>
            ) : guests.map((g) => (
              <tr key={g.id} className={g.status === 'active' ? '' : 'row-off'}>
                <td>
                  {g.guestName
                    ? <b>{g.guestName}</b>
                    : <span className="muted">no name taken</span>}
                  {g.guestPhone && <small className="muted"> · {g.guestPhone}</small>}
                  {g.status !== 'active' && <span className="chip chip-bad" style={{ marginLeft: '.4rem' }}>{g.status === 'closed' ? 'settled' : g.status}</span>}
                </td>
                <td>
                  <span className="chip"><Icon name="ticket" size={12} />{g.cardCode}</span>
                  {g.tier && <span className={`tier-chip tier-${g.tier} on`} style={{ marginLeft: '.3rem' }}>{g.tier === 'gold' ? 'Gold' : 'Silver'}</span>}
                </td>
                <td>
                  {g.tableLabel
                    ? <>{g.tableLabel}{g.standing && <span className="chip" style={{ marginLeft: '.4rem' }}>standing</span>}</>
                    : <span className="muted">not at a table</span>}
                </td>
                <td className="num">{fmtMoney(g.balanceMinor, currency)}</td>
                <td className="num">
                  <span className={g.availableMinor < 0 ? 'bad' : ''}>{fmtMoney(g.availableMinor, currency)}</span>
                  {g.heldMinor > 0 && <small className="muted"> · {fmtMoney(g.heldMinor, currency)} unbilled</small>}
                </td>
                <td className="row-actions">
                  <button className="btn btn-secondary compact" onClick={() => setOpenCardId(g.id)}>Open card</button>
                  {canWrite && (
                    <button className="icon-btn" onClick={() => setEditing({ id: g.id, cardCode: g.cardCode, guestName: g.guestName || '', guestPhone: g.guestPhone || '' })} title="Name and phone"
                      aria-label={`Edit the guest details on card ${g.cardCode}`}><Icon name="edit" size={15} /></button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {pages > 1 && (
        <div className="toolbar" style={{ justifyContent: 'space-between', marginTop: '.6rem' }}>
          <span className="muted" style={{ fontSize: '.82rem' }}>
            {page * PAGE + 1}–{Math.min(total, (page + 1) * PAGE)} of {total}
          </span>
          <span className="row-actions">
            <button className="btn btn-secondary compact" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>Back</button>
            <button className="btn btn-secondary compact" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
          </span>
        </div>
      )}

      <p className="muted" style={{ fontSize: '.8rem', marginTop: '.6rem' }}>
        Every card the club has issued, newest activity first, with whoever is still at a table at the
        top. The name and number are taken at the counter when the card is seated; correct them here if
        they were missed. A guest&apos;s own money, items and history are on their card — open it to see them.
      </p>

      {openCardId && (
        <CardSheet
          clubId={clubId} cardId={openCardId}
          can={{ topUp: false, order: false, bill: false, admin: false }}
          currency={currency} lowBalanceMinor={0} allowCustomItems={false}
          onClose={() => { setOpenCardId(null); load(); }}
          onChanged={() => load()}
        />
      )}
    </>
  );
}

function Stat({ label, value, sub, tone = '' }) {
  return (
    <div className={`card glass club-kpi ${tone}`}>
      <div className="label">{label}</div>
      <div className="stat">{value}</div>
      {sub && <div className="muted" style={{ fontSize: '.8rem' }}>{sub}</div>}
    </div>
  );
}

// Who holds this card. Name is required and phone is not - a guest list with a phone number and no
// name is of no use to anybody on the floor, and plenty of guests will not give a number at all.
//
// One form, both fields, the card code in plain sight: whoever is taking these details is standing
// in front of the person, and needs to be able to see and fix what they have typed before it is
// saved.
function GuestDetails({ guest, onSave, onClose }) {
  const [name, setName] = useState(guest.guestName || '');
  const [phone, setPhone] = useState(guest.guestPhone || '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e) => {
    e.preventDefault();
    if (!name.trim()) { setErr('A name, please — the rest is optional.'); return; }
    setBusy(true);
    setErr('');
    try {
      await onSave({ id: guest.id, guestName: name.trim(), guestPhone: phone.trim() });
    } catch (ex) { setErr(ex.message); setBusy(false); }
  };

  return (
    <Modal label="Guest details" onClose={onClose}>
      <form className="sheet-form guest-details" onSubmit={submit}>
        <h3 style={{ margin: '0 0 .15rem' }}>Who holds this card?</h3>
        <p className="muted" style={{ fontSize: '.84rem', margin: '0 0 .8rem' }}>
          Card <code>{guest.cardCode}</code>
        </p>

        <label htmlFor="gd-name">Name <span aria-hidden="true">*</span></label>
        <input id="gd-name" className="input" value={name} maxLength={80} autoFocus required
          autoComplete="name" onChange={(e) => setName(e.target.value)} placeholder="e.g. Rohit Sharma" />

        <label htmlFor="gd-phone">Phone <span className="muted">(optional)</span></label>
        <input id="gd-phone" className="input" value={phone} maxLength={30} inputMode="tel"
          autoComplete="tel" onChange={(e) => setPhone(e.target.value)} placeholder="e.g. 98765 00123" />
        <p className="muted" style={{ fontSize: '.78rem' }}>
          Only staff who need it ever see this, and it never leaves for the auction screen or the
          off-site copy.
        </p>

        {err && <p className="bid-error" role="alert">{err}</p>}

        <div className="sheet-actions">
          <button className="btn" type="submit" disabled={busy}>
            <Icon name="save" size={15} />{busy ? 'Saving…' : 'Save'}
          </button>
          <button className="btn btn-secondary" type="button" onClick={onClose} disabled={busy}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}
