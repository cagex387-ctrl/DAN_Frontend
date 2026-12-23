import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from '../Icon';
import { LoadError, SkeletonBlock, SkeletonRows } from '../LoadState';
import ScanCardButton from './ScanCardButton';
import AuctionFigures from './AuctionFigures';
import TableQrSheet from './TableQrSheet';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { club, STANDARD_SEATS, MAX_SEATS, validSeats, seatSizes, LOUNGES, loungesOf } from '../../lib/club';
import { FloorLayoutModal, NewTableModal } from './FloorLayout';
import { fmtMoney, parseMoney } from '../../lib/money';
import { saveBlob, safeName } from '../../lib/download';
import { fmtDate } from '../../lib/night';
import { useTheme, usePalette, setTheme, setPalette } from '../../lib/theme';

const SEATS_LABEL = `Seats (2 or 4 as standard, or any party size up to ${MAX_SEATS})`;
const SEATS_ERROR = `Seats must be a whole number from 1 to ${MAX_SEATS}.`;

// ── Tables & cards ─────────────────────────────────────────────────────────
export function TablesSection({ clubId, clubName, canWrite = true }) {
  const toast = useToast();
  const dialog = useDialog();
  const [tables, setTables] = useState(null);
  const [error, setError] = useState('');
  const [seatFilter, setSeatFilter] = useState(0);
  const [lounge, setLounge] = useState('');
  const [query, setQuery] = useState('');
  const [qr, setQr] = useState(false);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);

  const load = useCallback(async (signal) => {
    try {
      setTables((await club.tables(clubId, { signal })).tables);
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setTables(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const assign = async (table, code, guest = {}) => {
    try {
      const r = await club.assignCard(clubId, table.id, { cardCode: code, ...guest });
      // A card coming back from a finished tab starts the next guest at zero; say so, because the
      // admin is handing over plastic that someone else was using an hour ago.
      toast.ok(r.reopened
        ? `Card ${code} reopened on table ${table.label} - balance starts at zero`
        : `${r.card?.guestName || `Card ${code}`} is on table ${table.label}${r.card?.standing ? ', standing' : ''}`);
      load();
      return true;
    } catch (e) {
      const d = e.data || {};
      // A card sitting at another table is a normal mix-up on a busy floor rather than an error:
      // offer the move instead of making them go and undo it first. (A table holding cards already
      // is no longer a conflict at all - that is the point of a card per guest.)
      if (d.code === 'card_taken') {
        const ok = await dialog.confirm({
          title: 'Move this card?',
          message: `Card ${code} is at table ${d.card?.tableLabel}${d.card?.guestName ? ` with ${d.card.guestName}` : ''}. Moving it to ${table.label} takes it off that table.`,
          confirmLabel: 'Move it', danger: true,
        });
        if (!ok) return false;
        try {
          await club.assignCard(clubId, table.id, { cardCode: code, ...guest, force: true });
          toast.ok(`Card ${code} is on table ${table.label}`);
          load();
          return true;
        } catch (e2) { toast.error(e2.message); return false; }
      }
      // card_inactive used to fall through to a bare "This card is not active" with nothing to do
      // about it. Blocked and lost are deliberate states, so name them and say who can undo it.
      if (d.code === 'card_inactive') {
        toast.error(d.status === 'lost' ? `Card ${code} is marked lost. Mark it active again before reusing it.`
          : d.status === 'blocked' ? `Card ${code} is blocked. Unblock it before reusing it.`
            : `Card ${code} cannot be used (${d.status}).`);
        return false;
      }
      if (d.code === 'table_inactive') {
        toast.error(`Table ${table.label} is out of service. Put it back in service first.`);
        return false;
      }
      toast.error(e.message);
      return false;
    }
  };

  /** Move a table to the other lounge. Its guests and tab move with it - nothing else changes. */
  const setZone = async (t, zone) => {
    try {
      await club.updateTable(clubId, t.id, { zone });
      toast.ok(zone ? `Table ${t.label} is in ${zone}` : `Table ${t.label} has no lounge`);
      load();
    } catch (e) { toast.error(e.message); }
  };

  const remove = async (t) => {
    if (!await dialog.confirm({
      title: `Delete table ${t.label}?`,
      message: 'Its card comes off the table. Bills and logs already recorded are kept.',
      confirmLabel: 'Delete', danger: true,
    })) return;
    try { await club.deleteTable(clubId, t.id); toast.ok(`Table ${t.label} deleted`); load(); }
    catch (e) { toast.error(e.message); }
  };

  const toggleActive = async (t) => {
    try {
      await club.updateTable(clubId, t.id, { active: !t.active });
      toast.ok(t.active ? `Table ${t.label} taken out of service` : `Table ${t.label} back in service`);
      load();
    } catch (e) { toast.error(e.message); }
  };

  const editSeats = async (t) => {
    const got = await dialog.prompt({ title: `Seats at ${t.label}`, label: SEATS_LABEL, inputType: 'number', defaultValue: String(t.seats), required: true });
    if (got === null) return;
    const seats = parseInt(got, 10);
    if (!validSeats(seats)) { toast.error(SEATS_ERROR); return; }
    try { await club.updateTable(clubId, t.id, { seats }); load(); }
    catch (e) { toast.error(e.message); }
  };

  // Search as well as the seat chips. On a phone five tables fill the screen, so finding V3 among
  // fifty by scrolling is ten screens of work; the floor has had this box all along.
  const q = query.trim().toLowerCase();
  const shown = (tables || []).filter((t) => (!seatFilter || t.seats === seatFilter)
    && (!lounge || (lounge === '-' ? !t.zone : t.zone === lounge)) && (!q
    || t.label.toLowerCase().includes(q)
    || (t.zone || '').toLowerCase().includes(q)
    || (t.cards || []).some((c) => (c.cardCode || '').toLowerCase().includes(q)
      || (c.guestName || '').toLowerCase().includes(q))));
  const bySize = useMemo(() => {
    const m = new Map(STANDARD_SEATS.map((s) => [s, 0]));
    for (const t of tables || []) m.set(t.seats, (m.get(t.seats) || 0) + 1);
    return m;
  }, [tables]);

  return (
    <>
      {error && <LoadError what="the tables" message={error} onRetry={() => load()} />}

      <div className="toolbar">
        {canWrite && <button className="btn" onClick={() => setNewOpen(true)}><Icon name="plus" size={15} />Add a table</button>}
        {canWrite && <button className="btn btn-secondary" onClick={() => setLayoutOpen(true)}><Icon name="repeat" size={15} />Floor layout</button>}
        {/* Behind a button, not open by default: it fetches the bidding tokens and draws a QR for
            every table, which is work nobody wants done on the way to editing a seat count. */}
        {canWrite && <button className="btn btn-secondary" onClick={() => setQr((v) => !v)} aria-expanded={qr}><Icon name="printer" size={15} />{qr ? 'Hide the QR sheet' : 'Table QR codes'}</button>}
        <span className="muted" style={{ fontSize: '.82rem' }}>
          {tables ? `${tables.length} tables · ${[...bySize.keys()].sort((a, b) => a - b).map((s) => `${bySize.get(s) || 0}×${s}`).join('  ')}` : ''}
        </span>
      </div>

      {qr && <TableQrSheet clubId={clubId} clubName={clubName} onClose={() => setQr(false)} />}
      {layoutOpen && tables && (
        <FloorLayoutModal clubId={clubId} tables={tables} onClose={() => setLayoutOpen(false)}
          onDone={() => { setLayoutOpen(false); load(); }} />
      )}
      {newOpen && tables && (
        <NewTableModal clubId={clubId} tables={tables} onClose={() => setNewOpen(false)}
          onDone={() => { setNewOpen(false); load(); }} />
      )}

      <div className="toolbar club-filters">
        <div className="input-group" style={{ maxWidth: 260 }}>
          <span className="input-addon"><Icon name="search" size={15} /></span>
          <input className="input" placeholder="Table, zone or card" value={query}
            onChange={(e) => setQuery(e.target.value)} aria-label="Find a table" />
        </div>
      </div>

      {/* `filter-chips` gives these one swipeable row on a phone instead of two wrapped ones - the
          same treatment the floor's filters get. See index.css. */}
      <div className="filter-chips" style={{ marginBottom: '.5rem' }}>
        <div className="chips" role="group" aria-label="Filter by lounge">
          <button type="button" className={`chip-btn ${lounge === '' ? 'on' : ''}`} onClick={() => setLounge('')}>Every lounge</button>
          {loungesOf(tables).map((z) => (
            <button key={z} type="button" className={`chip-btn ${lounge === z ? 'on' : ''}`} onClick={() => setLounge(z)}>
              {z} · {(tables || []).filter((t) => t.zone === z).length}
            </button>
          ))}
          {(tables || []).some((t) => !t.zone) && (
            <button type="button" className={`chip-btn ${lounge === '-' ? 'on' : ''}`} onClick={() => setLounge('-')}>
              No lounge · {(tables || []).filter((t) => !t.zone).length}
            </button>
          )}
        </div>
      </div>
      <div className="filter-chips" style={{ marginBottom: '.8rem' }}>
        <div className="chips" role="group" aria-label="Filter by seats">
          <button type="button" className={`chip-btn ${seatFilter === 0 ? 'on' : ''}`} onClick={() => setSeatFilter(0)}>All sizes</button>
          {seatSizes(tables).map((s) => (
            <button key={s} type="button" className={`chip-btn ${seatFilter === s ? 'on' : ''}`} onClick={() => setSeatFilter(s)}>{s}-seat</button>
          ))}
        </div>
      </div>

      <div className="card glass" style={{ padding: 0, overflowX: 'auto' }}>
        {/* `rows`: below 640px each row becomes a dense two-line block (see index.css). The
            generic `cards` restack is wrong here - 50 tables at a card each is a 15,000px scroll. */}
        <table className="table rows t-tables">
          <thead><tr><th>Table</th><th>Seats</th><th>Cards on it</th><th aria-label="Actions" /></tr></thead>
          <tbody>
            {!tables ? <SkeletonRows rows={6} cols={4} /> : shown.length === 0 ? (
              <tr><td colSpan={4} className="empty">{(tables || []).length
                ? 'No table matches that.'
                : 'No tables yet. “Floor layout” creates them in one go.'}</td></tr>
            ) : shown.map((t) => (
              <tr key={t.id} className={t.active ? '' : 'row-off'}>
                <td>
                  <b>{t.label}</b>
                  {canWrite ? (
                    <select className="input compact lounge-pick" value={t.zone || ''} aria-label={`Lounge for table ${t.label}`}
                      onChange={(e) => setZone(t, e.target.value || null)}>
                      {!t.zone && <option value="">No lounge</option>}
                      {[...new Set([...LOUNGES.map((l) => l.zone), ...(t.zone ? [t.zone] : [])])].map((z) => <option key={z} value={z}>{z}</option>)}
                    </select>
                  ) : t.zone && <small className="muted"> · {t.zone}</small>}
                  {!t.active && <span className="chip" style={{ marginLeft: '.4rem' }}>out of service</span>}
                </td>
                <td>{t.cardCount ? `${t.cardCount} / ${t.seats}` : t.seats}</td>
                {/* "no cards" rather than "none": on a phone the column header is hidden, so the
                    cell has to name what is missing. It reads correctly under the header too. */}
                <td>
                  {t.cardCount ? (
                    <span className="cards-cell">
                      {t.cards.map((c) => (
                        <span key={c.id} className={`chip${c.standing ? ' chip-standing' : ''}`}
                          title={c.standing ? `${c.guestName || c.cardCode} is standing` : c.guestName || c.cardCode}>
                          <Icon name="ticket" size={12} />
                          {c.guestName || c.cardCode}
                          {c.status !== 'active' && ` (${c.status})`}
                        </span>
                      ))}
                    </span>
                  ) : <span className="muted">no cards</span>}
                </td>
                <td className="row-actions">
                  {canWrite && (
                    <>
                      <SeatAtTable table={t} onSeat={assign} />
                      <button className="icon-btn" onClick={() => editSeats(t)} title="Change the seats" aria-label={`Change seats at ${t.label}`}><Icon name="edit" size={15} /></button>
                      <button className="icon-btn" onClick={() => toggleActive(t)}
                        title={t.active ? 'Take out of service' : 'Put back in service'}
                        aria-label={t.active ? `Take table ${t.label} out of service` : `Put table ${t.label} back in service`}>
                        <Icon name={t.active ? 'ban' : 'check'} size={15} />
                      </button>
                      <button className="icon-btn danger" onClick={() => remove(t)} title="Delete this table" aria-label={`Delete table ${t.label}`}><Icon name="trash" size={15} /></button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted" style={{ fontSize: '.8rem', marginTop: '.6rem' }}>
        Every guest carries their own card, and a table holds as many as there are people on it — more than
        its seats is fine, and those cards are marked standing. Scan the physical card to register its QR
        code; that same number is what the till, waiters and billers scan all night. Take the guest&apos;s name
        and number while the card is in your hand. Closing a tab frees the card: scan it onto a table again
        and it starts the next guest at zero. A table out of service is hidden from the floor and takes nobody.
      </p>
    </>
  );
}

/**
 * Seat a card at a table, taking the guest's details with it.
 *
 * The name and number are asked for here rather than afterwards because this is the only moment
 * anyone actually knows them: the card is in your hand and the guest is in front of you. Both stay
 * optional - a queue at the door is not the time to insist.
 */
function SeatAtTable({ table, onSeat }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const submit = async (code) => {
    const ok = await onSeat(table, code, { guestName: name.trim(), guestPhone: phone.trim() });
    if (ok) { setName(''); setPhone(''); }
    return ok;
  };

  return (
    <ScanCardButton
      onCode={submit} label="Seat a card" className="btn btn-secondary compact"
      title={`Seat a card at ${table.label}`}
      extra={(
        <>
          <p className="seat-gold"><span className="tier-dot tier-gold" aria-hidden="true" /><span><b>Gold card</b> — every table card is Gold. Silver cards stay at the bar.</span></p>
          <label htmlFor={`seat-name-${table.id}`}>Guest name (optional)</label>
          <input id={`seat-name-${table.id}`} className="input" value={name} maxLength={80} autoComplete="off"
            onChange={(e) => setName(e.target.value)} placeholder="Who is this card for?" />
          <label htmlFor={`seat-phone-${table.id}`}>Phone (optional)</label>
          <input id={`seat-phone-${table.id}`} className="input" value={phone} maxLength={30} type="tel"
            autoComplete="off" onChange={(e) => setPhone(e.target.value)} placeholder="e.g. 98765 43210" />
        </>
      )}
    />
  );
}

// ── Menu ───────────────────────────────────────────────────────────────────
export function MenuSection({ clubId, canWrite = true }) {
  const toast = useToast();
  const dialog = useDialog();
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ name: '', category: '', price: '' });
  // A menu is written once and then read every night, so the list comes first and the form is
  // folded away until it is wanted - otherwise adding one item costs every later visit a screenful
  // of scrolling before the first item appears.
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState('');
  const nameRef = useRef(null);

  const load = useCallback(async (signal) => {
    try {
      setItems((await club.menu(clubId, { all: true, signal })).items);
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setItems(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  // Opening the form should put the cursor in it; otherwise the button is one tap and the first
  // field is a second, on the screen where that costs most.
  useEffect(() => { if (adding) nameRef.current?.focus(); }, [adding]);

  const add = async (e) => {
    e.preventDefault();
    const priceMinor = parseMoney(form.price);
    if (!form.name.trim()) { toast.error('The item needs a name.'); return; }
    if (priceMinor === null || priceMinor < 0) { toast.error('That is not a price I can read.'); return; }
    try {
      await club.createMenuItem(clubId, { name: form.name.trim(), category: form.category.trim() || undefined, priceMinor });
      // The form stays open and the category is kept: a menu is entered a category at a time,
      // and closing after each item would make twelve spirits twelve round trips.
      setForm({ name: '', category: form.category, price: '' });
      load();
      nameRef.current?.focus();
    } catch (err) { toast.error(err.message); }
  };

  const reprice = async (i) => {
    const got = await dialog.prompt({
      title: `New price for ${i.name}`,
      message: 'Orders already taken keep the price the guest was quoted.',
      label: 'Price', defaultValue: String(i.priceMinor / 100), required: true,
    });
    if (got === null) return;
    const priceMinor = parseMoney(got);
    if (priceMinor === null || priceMinor < 0) { toast.error('That is not a price I can read.'); return; }
    try { await club.updateMenuItem(clubId, i.id, { priceMinor }); load(); }
    catch (e) { toast.error(e.message); }
  };

  const toggle = async (i) => {
    try { await club.updateMenuItem(clubId, i.id, { active: !i.active }); load(); }
    catch (e) { toast.error(e.message); }
  };

  const remove = async (i) => {
    if (!await dialog.confirm({ title: `Delete ${i.name}?`, message: 'Only possible while nothing has been ordered from it. Otherwise turn it off instead.', confirmLabel: 'Delete', danger: true })) return;
    try { await club.deleteMenuItem(clubId, i.id); load(); }
    catch (e) { toast.error(e.message); }
  };

  // Name and category both, so "beer" finds the category and "kingfisher" finds the item - the two
  // ways someone actually looks for a line they want to reprice.
  const q = query.trim().toLowerCase();
  const shown = (items || []).filter((i) => !q
    || i.name.toLowerCase().includes(q)
    || (i.category || '').toLowerCase().includes(q));

  return (
    <>
      {error && <LoadError what="the menu" message={error} onRetry={() => load()} />}

      <div className="toolbar">
        {canWrite && (
          <button className="btn" type="button" aria-expanded={adding} aria-controls="club-menu-add"
            onClick={() => setAdding((v) => !v)}>
            <Icon name={adding ? 'x' : 'plus'} size={15} />{adding ? 'Done adding' : 'Add an item'}
          </button>
        )}
        <span className="muted" style={{ fontSize: '.82rem' }}>
          {!items ? '' : q
            ? `${shown.length} of ${items.length} item${items.length === 1 ? '' : 's'}`
            : `${items.length} item${items.length === 1 ? '' : 's'} on the menu`}
        </span>
      </div>

      <div className="toolbar club-filters">
        <div className="input-group" style={{ maxWidth: 260 }}>
          <span className="input-addon"><Icon name="search" size={15} /></span>
          <input className="input" placeholder="Item or category" value={query}
            onChange={(e) => setQuery(e.target.value)} aria-label="Find an item" />
        </div>
      </div>

      {adding && canWrite && (
      <form id="club-menu-add" className="card glass menu-form" onSubmit={add}>
        <div className="grid-3">
          <label>Item<input ref={nameRef} className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={120} placeholder="e.g. Old Monk 60ml" /></label>
          <label>Category<input className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} maxLength={40} placeholder="e.g. Spirits" /></label>
          <label>Price<input className="input" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} inputMode="decimal" placeholder="0.00" /></label>
        </div>
        <button className="btn" type="submit"><Icon name="plus" size={15} />Add to the menu</button>
      </form>
      )}

      <div className="card glass" style={{ padding: 0, overflowX: 'auto', marginTop: '1rem' }}>
        <table className="table rows t-menu">
          <thead><tr><th>Item</th><th>Category</th><th>Price</th><th>On the menu</th><th aria-label="Actions" /></tr></thead>
          <tbody>
            {!items ? <SkeletonRows rows={5} cols={5} /> : shown.length === 0 ? (
              <tr><td colSpan={5} className="empty">{items.length
                ? 'No item matches that.'
                : 'Nothing on the menu yet. Waiters can still add off-menu lines if that is allowed in Settings.'}</td></tr>
            ) : shown.map((i) => (
              <tr key={i.id} className={i.active ? '' : 'row-off'}>
                <td><b>{i.name}</b></td>
                <td>{i.category || <span className="muted">—</span>}</td>
                <td>{fmtMoney(i.priceMinor)}</td>
                <td>{i.active ? <span className="chip chip-ok">yes</span> : <span className="chip">off</span>}</td>
                <td className="row-actions">
                  {canWrite && (
                    <>
                      <button className="icon-btn" onClick={() => reprice(i)} title="Change the price" aria-label={`Change the price of ${i.name}`}><Icon name="edit" size={15} /></button>
                      <button className="icon-btn" onClick={() => toggle(i)} title={i.active ? 'Take it off the menu' : 'Put it back on'} aria-label={i.active ? `Take ${i.name} off the menu` : `Put ${i.name} back on the menu`}>
                        <Icon name={i.active ? 'eyeOff' : 'eye'} size={15} />
                      </button>
                      <button className="icon-btn danger" onClick={() => remove(i)} title="Delete" aria-label={`Delete ${i.name}`}><Icon name="trash" size={15} /></button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ── Settings ───────────────────────────────────────────────────────────────
export function SettingsSection({ clubId, canWrite = true }) {
  const toast = useToast();
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const ctrl = new AbortController();
    setS(null);
    club.settings(clubId, { signal: ctrl.signal })
      .then((d) => setS({
        ...d.settings,
        lowBalance: String(d.settings.lowBalanceMinor / 100),
        overdraftLimit: String(d.settings.overdraftLimitMinor / 100),
        maxBalance: String((d.settings.maxBalanceMinor ?? 0) / 100),
        silverLoad: String((d.settings.silverLoadMinor ?? 100000) / 100),
        goldLoad: String((d.settings.goldLoadMinor ?? 150000) / 100),
      }))
      .catch((e) => { if (!ctrl.signal.aborted) setError(e.message); });
    return () => ctrl.abort();
  }, [clubId]);

  const save = async (e) => {
    e.preventDefault();
    const low = parseMoney(s.lowBalance);
    const over = parseMoney(s.overdraftLimit);
    const cap = parseMoney(s.maxBalance);
    if (low === null || low < 0) { toast.error('The low-balance warning is not an amount I can read.'); return; }
    if (over === null || over < 0) { toast.error('The overdraft limit is not an amount I can read.'); return; }
    if (cap === null || cap < 0) { toast.error('The maximum balance is not an amount I can read.'); return; }
    const silver = parseMoney(s.silverLoad);
    const gold = parseMoney(s.goldLoad);
    if (silver === null || silver < 0 || gold === null || gold < 0) { toast.error('The Silver and Gold amounts must be amounts I can read.'); return; }
    setBusy(true);
    try {
      const d = await club.saveSettings(clubId, {
        currency: s.currency, lowBalanceMinor: low, overdraftLimitMinor: over,
        allowCustomItems: s.allowCustomItems, maxBalanceMinor: cap,
        silverLoadMinor: silver, goldLoadMinor: gold,
      });
      setS({
        ...d.settings,
        lowBalance: String(d.settings.lowBalanceMinor / 100),
        overdraftLimit: String(d.settings.overdraftLimitMinor / 100),
        maxBalance: String((d.settings.maxBalanceMinor ?? 0) / 100),
        silverLoad: String((d.settings.silverLoadMinor ?? 100000) / 100),
        goldLoad: String((d.settings.goldLoadMinor ?? 150000) / 100),
      });
      toast.ok('Settings saved');
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  // The look picker is rendered whatever the money rules did. It is the one thing on this page that
  // needs no server, and a club whose settings call is failing is exactly when somebody is squinting
  // at an unreadable screen wanting to switch to the high-contrast theme.
  if (error) return <><LoadError what="the settings" message={error} /><LookSection /></>;
  if (!s) return <><div className="card glass"><SkeletonBlock lines={4} /></div><LookSection /></>;

  return (
    <>
    <form className="card glass sheet-form" onSubmit={save} style={{ maxWidth: 560 }}>
      {/* One disabled fieldset rather than a `disabled` on each box: a viewer should be able to read
          every rule and every explanation, and should not be able to type into a form that has no
          Save. `fs-plain` keeps the browser's default fieldset border and padding off. */}
      <fieldset className="fs-plain" disabled={!canWrite}>
      <label htmlFor="cs-currency">Currency</label>
      <input id="cs-currency" className="input" value={s.currency} onChange={(e) => setS({ ...s, currency: e.target.value })} maxLength={8} style={{ maxWidth: 140 }} />

      <div className="tier-amounts">
        <div>
          <label htmlFor="cs-silver"><span className="tier-dot tier-silver" aria-hidden="true" />Silver card comes loaded with</label>
          <input id="cs-silver" className="input" value={s.silverLoad} onChange={(e) => setS({ ...s, silverLoad: e.target.value })} inputMode="decimal" />
        </div>
        <div>
          <label htmlFor="cs-gold"><span className="tier-dot tier-gold" aria-hidden="true" />Gold card comes loaded with</label>
          <input id="cs-gold" className="input" value={s.goldLoad} onChange={(e) => setS({ ...s, goldLoad: e.target.value })} inputMode="decimal" />
        </div>
      </div>
      <p className="muted" style={{ fontSize: '.8rem' }}>
        Put on the card as it is issued, as a top-up the statement shows. Change it any time: it applies to
        cards issued from then on. A card already holding money is never loaded again. 0 issues the card empty.
      </p>

      <label htmlFor="cs-low">Warn when a card can spend less than</label>
      <input id="cs-low" className="input" value={s.lowBalance} onChange={(e) => setS({ ...s, lowBalance: e.target.value })} inputMode="decimal" style={{ maxWidth: 180 }} />
      <p className="muted" style={{ fontSize: '.8rem' }}>
        The waiter sees it on the card, and the admins get a notification. 0 turns the warning off.
      </p>

      <label htmlFor="cs-over">Allow an admin to go past a balance by</label>
      <input id="cs-over" className="input" value={s.overdraftLimit} onChange={(e) => setS({ ...s, overdraftLimit: e.target.value })} inputMode="decimal" style={{ maxWidth: 180 }} />
      <p className="muted" style={{ fontSize: '.8rem' }}>
        0 means an order or bill is refused outright once the card runs out. Anything above 0 lets an
        admin — never a waiter or biller on their own — push one through up to that much. It is logged and alerted either way.
      </p>

      <label htmlFor="cs-cap">Most a card may hold</label>
      <input id="cs-cap" className="input" value={s.maxBalance} onChange={(e) => setS({ ...s, maxBalance: e.target.value })} inputMode="decimal" style={{ maxWidth: 180 }} />
      <p className="muted" style={{ fontSize: '.8rem' }}>
        A top-up that would take a card past this is refused, and the till is told how much it can still
        take. 0 means no limit. This is here to catch a zero too many at the till, not to cap big spenders.
      </p>

      <label className={`role-pick ${s.allowCustomItems ? 'on' : ''}`} style={{ marginTop: '.4rem' }}>
        <input type="checkbox" checked={s.allowCustomItems} onChange={(e) => setS({ ...s, allowCustomItems: e.target.checked })} />
        Waiters may add items that are not on the menu
      </label>
      <p className="muted" style={{ fontSize: '.8rem' }}>
        Handy for specials, but the waiter types the price. Turn it off to make the menu the only source of prices.
      </p>

      </fieldset>

      <div className="sheet-actions">
        {canWrite
          ? <button className="btn" type="submit" disabled={busy}><Icon name="save" size={15} />{busy ? 'Saving…' : 'Save settings'}</button>
          : <p className="muted" style={{ fontSize: '.82rem', margin: 0 }}>These are the club&apos;s money rules as they stand. Only a club admin can change them.</p>}
      </div>
    </form>
    <MirrorStatus clubId={clubId} />
    <LookSection />
    </>
  );
}

// ── How it looks ───────────────────────────────────────────────────────────
// Two independent choices: the colour family, and light or dark within it.
//
// This is a preference of the *device*, not of the club and not of the account, and it is on purpose
// not behind `canWrite`: it changes nothing on the server, and the person who needs it is whoever is
// setting up the projector or the till tablet. So the big screen can run the club palette all night
// while the office laptop stays on the old cyan, and neither has to agree with the other.
const PALETTES = [
  ['default', 'Day & Night', ['#02f2fd', '#02aefa', '#0b1722'], 'The original cyan, as the events side has always been'],
  ['club', 'Club', ['#d9bb5c', '#3a0a12', '#2a0509'], 'The venue colours: gold on deep maroon'],
];

function LookSection() {
  const theme = useTheme();
  const palette = usePalette();
  return (
    <div className="card glass" style={{ maxWidth: 560, marginTop: '.8rem' }}>
      <h3 style={{ margin: '0 0 .25rem', fontSize: '.98rem' }}>How it looks</h3>
      <p className="muted" style={{ fontSize: '.8rem', margin: '0 0 .6rem' }}>
        Saved on this device only, and it takes effect as you pick it — there is nothing to save.
      </p>

      <div className="look-row" role="radiogroup" aria-label="Colour palette">
        {PALETTES.map(([id, label, swatch, hint]) => (
          <label key={id} className={`look-pick ${palette === id ? 'on' : ''}`} title={hint}>
            <input type="radio" name="dan-palette" value={id} checked={palette === id} onChange={() => setPalette(id)} />
            <span className="look-swatch" aria-hidden="true">
              {swatch.map((c) => <i key={c} style={{ background: c }} />)}
            </span>
            {label}
          </label>
        ))}
      </div>

      <div className="look-row" role="radiogroup" aria-label="Light or dark">
        {[['dark', 'Dark'], ['light', 'Light']].map(([id, label]) => (
          <label key={id} className={`look-pick ${theme === id ? 'on' : ''}`}>
            <input type="radio" name="dan-theme" value={id} checked={theme === id} onChange={() => setTheme(id)} />
            <Icon name={id === 'light' ? 'sun' : 'moon'} size={15} />
            {label}
          </label>
        ))}
      </div>

      <p className="muted" style={{ fontSize: '.78rem', margin: '.4rem 0 0' }}>
        Club pages start in maroon &amp; gold; the events side keeps its own colours whatever is picked
        here. Light is the high-contrast one, for a tablet out in the sun. The audience screen follows
        the machine it is opened on, so set the projector there. The guest bidding page is always on
        the club palette — nobody is going to hand a guest a settings screen.
      </p>
    </div>
  );
}

// ── The off-site copy ──────────────────────────────────────────────────────
// A mirror whose health nobody can see is a mirror that silently stopped three weeks ago, and is
// discovered on the one night it was needed. So it is shown next to the money rules, in plain words:
// is it on, is it keeping up, and when did a row last reach the sheet.
function MirrorStatus({ clubId }) {
  const [m, setM] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const ctrl = new AbortController();
    const load = () => club.mirror(clubId, { signal: ctrl.signal })
      .then((d) => setM(d.mirror))
      .catch((e) => { if (!ctrl.signal.aborted) setError(e.message); });
    load();
    // Slow on purpose. This is a health light, not the floor: a backlog that matters is one that
    // lasts minutes, and polling it hard would cost more than the thing it is watching.
    const t = setInterval(load, 30_000);
    return () => { ctrl.abort(); clearInterval(t); };
  }, [clubId]);

  if (error || !m) return null;   // never let a status light break the settings page

  const behind = (m.pending || 0) > 0;
  const broken = (m.failing || 0) > 0 || !!m.configError;
  return (
    <div className="card glass mirror-status" style={{ maxWidth: 560, marginTop: '.8rem' }}>
      <h3 style={{ margin: '0 0 .3rem', fontSize: '.98rem' }}>
        Off-site copy
        {' '}
        <span className={`chip ${broken ? 'chip-bad' : m.enabled ? 'chip-ok' : ''}`} style={{ fontWeight: 500 }}>
          {m.configError ? 'misconfigured' : m.enabled ? (broken ? 'failing' : 'on') : 'off'}
        </span>
      </h3>
      {!m.enabled && !m.configError && (
        <p className="muted" style={{ fontSize: '.82rem' }}>
          Every movement of money is being recorded for the mirror, but nothing is being sent yet.
          Switching it on later ships the whole backlog, so nothing is lost by leaving it off.
          {(m.pending || 0) > 0 && <> <strong>{m.pending}</strong> line{m.pending === 1 ? '' : 's'} waiting.</>}
        </p>
      )}
      {m.configError && (
        <p className="muted" style={{ fontSize: '.82rem' }}>
          The Google credentials are set but unusable: {m.configError}
        </p>
      )}
      {m.enabled && (
        <>
          <p className="muted" style={{ fontSize: '.82rem', marginBottom: '.3rem' }}>
            {broken
              ? <>Lines are not reaching the sheet. {m.lastError ? <>Google said: <em>{m.lastError}</em>. </> : null}
                The usual cause is the sheet no longer being shared with <code>{m.serviceAccountEmail}</code> as an editor.</>
              : behind
                ? <>Catching up — <strong>{m.pending}</strong> line{m.pending === 1 ? '' : 's'} still to send.</>
                : <>Every line has reached the sheet.</>}
          </p>
          <p className="muted" style={{ fontSize: '.78rem', margin: 0 }}>
            {m.sent ? <>{m.sent} mirrored. </> : null}
            {m.lastSentAt ? <>Last at {new Date(m.lastSentAt).toLocaleString()}.</> : null}
          </p>
          {/* Its own tappable row rather than a word at the end of a sentence: a 16px-tall link in a
              paragraph is a miss on a phone, and this is the one thing on the panel anybody presses. */}
          {m.sheetUrl && (
            <a className="btn btn-secondary" href={m.sheetUrl} target="_blank" rel="noreferrer" style={{ marginTop: '.5rem' }}>
              <Icon name="share" size={14} />Open the sheet
            </a>
          )}
        </>
      )}
      <p className="muted" style={{ fontSize: '.78rem', marginTop: '.5rem', marginBottom: 0 }}>
        This is a readable record of the night, not a backup — a balance cannot be restored from a
        spreadsheet. Guests&apos; phone numbers are never written to it.
      </p>
    </div>
  );
}

// ── Report ─────────────────────────────────────────────────────────────────
// All nights by default, or one night, now that a club has nights. The z-report for a single night
// lives in the Nights tab; this is the same figures across whatever range is picked.
export function ReportSection({ clubId, clubName }) {
  const toast = useToast();
  const [r, setR] = useState(null);
  const [error, setError] = useState('');
  const [sessions, setSessions] = useState([]);
  const [night, setNight] = useState('');          // '' = every night

  const load = useCallback(async (signal) => {
    try {
      setR((await club.report(clubId, { sessionId: night || undefined }, { signal })).report);
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId, night]);

  useEffect(() => {
    const ctrl = new AbortController();
    setR(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  // The night list is only for the picker, so a failure here must not take the report down with it.
  useEffect(() => {
    const ctrl = new AbortController();
    setNight('');
    club.sessions(clubId, { signal: ctrl.signal })
      .then(({ sessions: rows }) => setSessions(rows))
      .catch(() => setSessions([]));
    return () => ctrl.abort();
  }, [clubId]);

  const picked = sessions.find((s) => s.id === night);
  const dl = async (what, fn) => {
    try { saveBlob(await fn(), `club-${what}-${safeName(clubName || 'club')}-${picked?.businessDate || 'all-nights'}.csv`); }
    catch (e) { toast.error(e.message); }
  };

  if (error) return <LoadError what="the report" message={error} onRetry={() => load()} />;
  if (!r) return <div className="card glass"><SkeletonBlock lines={4} /></div>;

  return (
    <>
      <div className="toolbar">
        {sessions.length > 0 && (
          <select className="input" value={night} onChange={(e) => setNight(e.target.value)}
            aria-label="Which night" style={{ maxWidth: 240 }}>
            <option value="">Every night</option>
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {fmtDate(s.businessDate)}{s.seq > 1 ? ` · ${s.seq}` : ''}{s.status === 'open' ? ' (open)' : ''}
              </option>
            ))}
          </select>
        )}
        <button className="btn btn-secondary" onClick={() => dl('ledger', () => club.exportLedger(clubId, night || undefined))}><Icon name="download" size={15} />Ledger CSV</button>
        <button className="btn btn-secondary" onClick={() => dl('bills', () => club.exportBills(clubId, night || undefined))}><Icon name="download" size={15} />Bills CSV</button>
        <button className="btn btn-secondary" onClick={() => load()}><Icon name="refresh" size={15} />Refresh</button>
      </div>

      <p className="muted" style={{ fontSize: '.82rem', marginBottom: '.9rem' }}>
        {picked
          ? <>The night of <b>{fmtDate(picked.businessDate)}</b>{picked.status === 'open' ? ', still running' : ''}. The CSVs below cover that night only.</>
          : <>Every night since this club was created. Pick a night above to narrow it, or use the <b>Nights</b> tab for a night&apos;s z-report.</>}
        {' '}Served-but-unbilled and open cards are the floor as it is right now, whichever night is chosen — a
        lien belongs to whichever tab is still open.
      </p>
      <div className="stat-grid" style={{ marginBottom: '1.25rem' }}>
        <div className="card glass"><div className="label">Loaded onto cards</div><div className="stat">{fmtMoney(r.loadedMinor)}</div></div>
        <div className="card glass"><div className="label">Billed</div><div className="stat">{fmtMoney(r.billedMinor)}</div><div className="muted">{r.bills} bills</div></div>
        <div className="card glass"><div className="label">Unused on closing</div><div className="stat">{fmtMoney(r.refundedMinor)}</div></div>
        <div className="card glass"><div className="label">Served, still unbilled</div><div className="stat">{fmtMoney(r.heldMinor)}</div><div className="muted">{r.openOrders} open orders</div></div>
        <div className="card glass"><div className="label">Cancelled orders</div><div className="stat">{r.voidOrders}</div></div>
        <div className="card glass"><div className="label">Pushed past a balance</div><div className="stat">{r.overLimitOrders}</div></div>
      </div>

      <AuctionFigures clubId={clubId} sessionId={night || undefined} />

      <div className="grid-2">
        <Breakdown title="By waiter" rows={r.byWaiter} name={(x) => x.name} extra={(x) => `${x.orders} orders`} />
        <Breakdown title="By biller" rows={r.byBiller} name={(x) => x.name} extra={(x) => `${x.bills} bills`} />
        <Breakdown title="Top-ups by method" rows={r.byTopupMethod} name={(x) => x.method} extra={(x) => `${x.count}×`} />
        <Breakdown title="Most ordered" rows={r.topItems} name={(x) => x.name} extra={(x) => `${x.qty} served`} />
      </div>
    </>
  );
}

function Breakdown({ title, rows, name, extra }) {
  return (
    <div className="card glass">
      <h3 className="card-title">{title}</h3>
      {!rows?.length ? <p className="muted">Nothing yet.</p> : (
        <ul className="breakdown">
          {rows.map((x, i) => (
            <li key={i}>
              <span>{name(x)}</span>
              <small className="muted">{extra(x)}</small>
              <b>{fmtMoney(x.amountMinor)}</b>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
