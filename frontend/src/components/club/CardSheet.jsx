import { useCallback, useEffect, useState } from 'react';
import Modal from '../Modal';
import Icon from '../Icon';
import { SkeletonBlock } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { api } from '../../lib/api';
import { useDialog } from '../../hooks/useDialog';
import { club, tierName } from '../../lib/club';
import UpgradeGold from './UpgradeGold';
import { useRequestId } from '../../hooks/useRequestId';
import { fmtMoney, fmtDelta, parseMoney, QUICK_TOPUP } from '../../lib/money';
import { feedback } from '../../lib/feedback';
import OrderComposer from './OrderComposer';

const TABS = [
  ['items', 'Items', 'ticket'],
  ['topup', 'Top up', 'plus'],
  ['bill', 'Bill', 'file'],
  ['history', 'History', 'history'],
];

/**
 * One card: what is on it, what has been served against it, and the three things the floor does to
 * it. Which tabs appear depends on the person's role, so a waiter is never shown a Bill button they
 * cannot press and a biller is never shown a till they cannot open.
 */
export default function CardSheet({ clubId, cardId, can, currency, lowBalanceMinor, allowCustomItems, settings, onClose, onChanged }) {
  const [card, setCard] = useState(null);
  const [error, setError] = useState('');
  const toast = useToast();

  // Items and History are readable by anyone with a job on the floor; the two tabs that move money
  // appear only for the roles that may use them.
  const allowed = { items: true, history: true, topup: can.topUp, bill: can.bill };
  const tabs = TABS.filter(([id]) => allowed[id]);
  const [tab, setTab] = useState(() => (can.order ? 'items' : can.bill ? 'bill' : can.topUp ? 'topup' : 'items'));

  const refresh = useCallback(async (signal) => {
    try {
      const { card: c } = await club.byId(clubId, cardId, { signal });
      setCard(c);
      setError('');
      return c;
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
      return null;
    }
  }, [clubId, cardId]);

  useEffect(() => {
    const ctrl = new AbortController();
    refresh(ctrl.signal);
    return () => ctrl.abort();
  }, [refresh]);

  /** Apply a server result that carries the new card state, and tell the floor behind us to reload. */
  const applied = (r, message) => {
    if (r?.card) setCard(r.card);
    if (message) toast.ok(message);
    feedback('success');
    onChanged?.();
  };

  if (error && !card) {
    return (
      <Modal label="Card" onClose={onClose} className="club-card-sheet">
        <div className="sheet-head"><h2>Card</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button></div>
        <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>
      </Modal>
    );
  }

  return (
    <Modal label={card ? `Table ${card.tableLabel || card.cardCode}` : 'Card'} onClose={onClose} className="club-card-sheet">
      <div className="sheet-head">
        <h2>
          {card ? (card.tableLabel ? `Table ${card.tableLabel}` : 'Card') : 'Loading…'}
          {card?.seats ? <small className="muted"> · {card.seats} seats</small> : null}
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
      </div>

      {!card ? <SkeletonBlock lines={5} /> : (
        <>
          <Balances card={card} currency={currency} lowBalanceMinor={lowBalanceMinor} can={can} clubId={clubId} onChanged={refresh} />
          {/* Only the till takes the money for an upgrade, so only the till sees the button. */}
          {can.topUp && (
            <UpgradeGold clubId={clubId} card={card} settings={settings} currency={currency} compact
              onUpgraded={(c) => applied({ card: c })} />
          )}

          <div className="tabs compact" role="tablist" aria-label="What to do with this card">
            {tabs.map(([id, name, icon]) => (
              <button key={id} role="tab" aria-selected={tab === id} className={`tab ${tab === id ? 'active' : ''}`}
                onClick={() => setTab(id)}>
                <Icon name={icon} size={14} />{name}
                {id === 'items' && card.openOrders.length > 0 && <span className="nav-badge">{card.openOrders.length}</span>}
              </button>
            ))}
          </div>

          <div className="club-tab-body">
            {tab === 'items' && (
              <ItemsTab clubId={clubId} card={card} can={can} currency={currency}
                allowCustomItems={allowCustomItems} onApplied={applied} onRefresh={refresh} />
            )}
            {tab === 'topup' && can.topUp && (
              <TopUpTab clubId={clubId} card={card} currency={currency} onApplied={applied} />
            )}
            {tab === 'bill' && can.bill && (
              <BillTab clubId={clubId} card={card} can={can} currency={currency} onApplied={applied} />
            )}
            {tab === 'history' && <HistoryTab clubId={clubId} card={card} can={can} currency={currency} onApplied={applied} />}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── The four numbers ───────────────────────────────────────────────────────
// "Spendable" is the one the floor acts on: it is the balance minus everything a waiter has already
// promised. A guest can see money on the card and still not be able to order another round.
function Balances({ card, currency, lowBalanceMinor, can, clubId, onChanged }) {
  const toast = useToast();
  const dialog = useDialog();
  const tone = card.availableMinor < 0 ? 'bad' : lowBalanceMinor > 0 && card.availableMinor < lowBalanceMinor ? 'warn' : 'ok';
  return (
    <>
      <div className="club-ident">
        <span className="chip"><Icon name="ticket" size={13} />{card.cardCode}</span>
        {card.tier && <span className={`tier-chip tier-${card.tier} on`}>{tierName(card.tier)}</span>}
        {/* No table: a bar card, for the standing audience. */}
        {!card.tableId && card.status === 'active' && <span className="chip">Bar card</span>}
        {card.guestName && <span className="chip">{card.guestName}</span>}
        {can.seat && (
          <button
            type="button"
            className="chip"
            style={{ cursor: 'pointer' }}
            onClick={async () => {
              const name = await dialog.prompt('Guest name for this card', { defaultValue: card.guestName || '' });
              if (name === null) return;
              try {
                await api(`/api/clubs/${clubId}/cards/${card.id}`, {
                  method: 'PATCH',
                  body: { guestName: name.trim() },
                });
                toast.success('Guest name updated');
                onChanged?.();
              } catch (e) {
                toast.error(e.message);
              }
            }}
          >
            {card.guestName ? 'Edit guest' : '+ Add guest name'}
          </button>
        )}
        {/* Taken at the counter with the card in hand. Shown here because the question it answers -
            "whose card is this?" - is asked of this screen more than any other. */}
        {card.guestPhone && <span className="chip">{card.guestPhone}</span>}
        {/* Which of the table's cards this is. A table holds one per guest, so "2 of 4" is how the
            floor tells them apart, and standing means the table has more people than seats. */}
        {card.tableCards > 1 && (
          <span className={`chip${card.standing ? ' chip-standing' : ''}`}>
            {card.standing ? 'standing' : `card ${card.seatNo} of ${card.tableCards}`}
          </span>
        )}
        {card.status !== 'active' && <span className="chip chip-bad">{card.status}</span>}
      </div>

      <div className={`club-balance is-${tone}`}>
        <div className="cb-main">
          <div className="label">Spendable now</div>
          <div className="cb-amount">{fmtMoney(card.availableMinor, currency)}</div>
        </div>
        <dl className="cb-side">
          <div><dt>On the card</dt><dd>{fmtMoney(card.balanceMinor, currency)}</dd></div>
          <div><dt>Served, unbilled</dt><dd className={card.heldMinor > 0 ? 'warn' : ''}>{fmtMoney(card.heldMinor, currency)}</dd></div>
          <div><dt>Billed so far</dt><dd>{fmtMoney(card.billedMinor, currency)}</dd></div>
          <div><dt>Topped up</dt><dd>{fmtMoney(card.loadedMinor, currency)}</dd></div>
        </dl>
      </div>

      {card.availableMinor < 0 && (
        <div className="alert alert-error" role="alert">
          <Icon name="alert" size={16} />
          Items worth more than this card holds have been served. It is short by {fmtMoney(-card.availableMinor, currency)} — top the card up or cancel items.
        </div>
      )}
      {card.availableMinor >= 0 && lowBalanceMinor > 0 && card.availableMinor < lowBalanceMinor && (
        <div className="alert alert-warn" role="status">
          <Icon name="alert" size={16} />
          Only {fmtMoney(card.availableMinor, currency)} left to spend. Ask the guest to top up before the next round.
        </div>
      )}
    </>
  );
}

// ── Items: what is open, plus adding more ──────────────────────────────────
function ItemsTab({ clubId, card, can, currency, allowCustomItems, onApplied, onRefresh }) {
  const toast = useToast();
  const dialog = useDialog();
  const [adding, setAdding] = useState(false);

  const voidOrder = async (o) => {
    const reason = await dialog.prompt({
      title: 'Cancel these items?',
      message: `${fmtMoney(o.totalMinor, currency)} goes back to the card's spendable balance. This stays in the log.`,
      label: 'Why?', placeholder: 'e.g. wrong table, guest cancelled', required: true, maxLength: 200,
      confirmLabel: 'Cancel items', danger: true,
    });
    if (reason === null) return;
    try {
      onApplied(await club.voidOrder(clubId, o.id, reason), 'Items cancelled');
    } catch (e) {
      feedback('invalid');
      toast.error(e.message);
    }
  };

  return (
    <>
      {can.order && (adding ? (
        <OrderComposer
          clubId={clubId} card={card} currency={currency} canForce={can.admin}
          allowCustomItems={allowCustomItems}
          onCancel={() => setAdding(false)}
          onDone={(r) => { setAdding(false); onApplied(r, `${fmtMoney(r.totalMinor, currency)} assigned to this card`); }}
        />
      ) : (
        <button type="button" className="btn btn-block" onClick={() => setAdding(true)} disabled={card.status !== 'active'}>
          <Icon name="plus" size={16} />Assign items to this card
        </button>
      ))}

      <h3 className="club-sub">Served, not yet billed</h3>
      {card.openOrders.length === 0 ? (
        <p className="muted">Nothing outstanding on this card.</p>
      ) : (
        <ul className="order-list">
          {card.openOrders.map((o) => (
            <li key={o.id} className={`order-row ${o.overLimit ? 'is-over' : ''}`}>
              <div className="or-main">
                <div className="or-top">
                  <b>{fmtMoney(o.totalMinor, currency)}</b>
                  <span className="muted">{o.createdByName} · {new Date(o.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                  {o.overLimit && <span className="badge badge-warn">past balance</span>}
                </div>
                <div className="or-items">
                  {o.items.map((i, n) => (
                    <span key={n}>{i.qty} × {i.name}{n < o.items.length - 1 ? ', ' : ''}</span>
                  ))}
                </div>
                {o.note && <div className="muted or-note">{o.note}</div>}
              </div>
              {(can.order || can.admin) && (
                <button type="button" className="icon-btn danger" onClick={() => voidOrder(o)}
                  title="Cancel these items" aria-label={`Cancel items worth ${fmtMoney(o.totalMinor, currency)}`}>
                  <Icon name="undo" size={16} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="link-btn" onClick={() => onRefresh()}><Icon name="refresh" size={13} />Refresh</button>
    </>
  );
}

// ── Top up: till / admin ───────────────────────────────────────────────────
const METHODS = [['cash', 'Cash'], ['card', 'Card'], ['upi', 'UPI'], ['comp', 'Comp'], ['other', 'Other']];

function TopUpTab({ clubId, card, currency, onApplied }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [method, setMethod] = useState('cash');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const amount = parseMoney(text);
  const req = useRequestId();

  // A different amount is a different intent and deserves its own id.
  const changeAmount = (v) => { setText(v); req.reset(); };

  const submit = async (e) => {
    e.preventDefault();
    if (!amount || amount <= 0 || busy) return;
    setBusy(true);
    try {
      // The SAME id on a re-tap after a lost reply, so the money cannot land twice.
      const r = await club.topUp(clubId, {
        cardId: card.id, amountMinor: amount, method, note: note.trim() || undefined, requestId: req.current(),
      });
      req.done();
      setText(''); setNote('');
      onApplied(r, `${fmtMoney(amount, currency)} added to this card`);
    } catch (err) {
      feedback('invalid');
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="sheet-form" onSubmit={submit}>
      <label htmlFor="club-topup">Amount to add</label>
      <input id="club-topup" className="input input-lg" value={text} onChange={(e) => changeAmount(e.target.value)}
        inputMode="decimal" autoComplete="off" placeholder="0.00" aria-describedby="club-topup-help" />
      <div className="chips" style={{ marginTop: '.4rem' }}>
        {QUICK_TOPUP.map((m) => (
          <button key={m} type="button" className="chip-btn" onClick={() => changeAmount(String(m / 100))}>
            +{fmtMoney(m, currency)}
          </button>
        ))}
      </div>
      <p id="club-topup-help" className="muted" style={{ fontSize: '.8rem' }}>
        {amount === null && text.trim() ? 'That is not an amount I can read.'
          : amount ? `New spendable balance: ${fmtMoney(card.availableMinor + amount, currency)}`
            : 'Only the till or an admin can put money on a card.'}
      </p>

      <label htmlFor="club-method">Taken as</label>
      <div className="chips" id="club-method" role="group" aria-label="Payment method">
        {METHODS.map(([v, l]) => (
          <button key={v} type="button" className={`chip-btn ${method === v ? 'on' : ''}`} onClick={() => setMethod(v)}>{l}</button>
        ))}
      </div>

      <label htmlFor="club-topup-note">Note (optional)</label>
      <input id="club-topup-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Receipt number, who paid…" />

      <div className="sheet-actions">
        <button type="submit" className="btn btn-lg btn-block" disabled={!amount || amount <= 0 || busy || card.status !== 'active'}>
          {busy ? 'Adding…' : `Add ${amount ? fmtMoney(amount, currency) : 'money'}`}
        </button>
      </div>
    </form>
  );
}

// ── Bill: biller / admin ───────────────────────────────────────────────────
function BillTab({ clubId, card, can, currency, onApplied }) {
  const toast = useToast();
  const dialog = useDialog();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(null);   // null = everything open
  const req = useRequestId();

  const open = card.openOrders;
  const ids = picked ?? open.map((o) => o.id);
  const total = open.filter((o) => ids.includes(o.id)).reduce((s, o) => s + o.totalMinor, 0);
  const short = total - card.balanceMinor;

  // Changing which orders are being settled is a different intent.
  const toggle = (id) => { req.reset(); setPicked((p) => {
    const cur = p ?? open.map((o) => o.id);
    return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  }); };

  const submit = async (force = false) => {
    if (!ids.length || busy) return;
    setBusy(true);
    try {
      const r = await club.bill(clubId, {
        cardId: card.id,
        orderIds: picked ? ids : undefined,
        note: note.trim() || undefined,
        force: force || undefined,
        // Held across both the re-tap and the forced re-send below.
        requestId: req.current(),
      });
      req.done();
      setNote(''); setPicked(null);
      onApplied(r, `${fmtMoney(r.amountMinor, currency)} billed`);
    } catch (e) {
      feedback('invalid');
      // The card cannot cover it. An admin may push it through; anyone else needs a top-up first.
      if (e.data?.code === 'insufficient') {
        const canForce = can.admin && e.data.overdraftLimitMinor >= e.data.shortfallMinor;
        const ok = canForce && await dialog.confirm({
          title: 'Bill past the balance?',
          message: `This card is short by ${fmtMoney(e.data.shortfallMinor, currency)}. Billing anyway leaves the card overdrawn and raises an alert for the admins.`,
          confirmLabel: 'Bill anyway', cancelLabel: 'Not now', danger: true,
        });
        if (ok) { setBusy(false); return submit(true); }
        toast.error(`Card is short by ${fmtMoney(e.data.shortfallMinor, currency)}. Ask the till to top it up.`);
      } else {
        toast.error(e.message);
      }
    } finally {
      setBusy(false);
    }
  };

  if (!open.length) return <p className="muted">Nothing to bill — no items are outstanding on this card.</p>;

  return (
    <>
      <ul className="order-list pick">
        {open.map((o) => (
          <li key={o.id} className="order-row">
            <label className="or-pick">
              <input type="checkbox" checked={ids.includes(o.id)} onChange={() => toggle(o.id)} />
              <div className="or-main">
                <div className="or-top"><b>{fmtMoney(o.totalMinor, currency)}</b><span className="muted">{o.createdByName}</span></div>
                <div className="or-items">{o.items.map((i, n) => <span key={n}>{i.qty} × {i.name}{n < o.items.length - 1 ? ', ' : ''}</span>)}</div>
              </div>
            </label>
          </li>
        ))}
      </ul>

      <div className="bill-total">
        <span>To bill</span><b>{fmtMoney(total, currency)}</b>
      </div>
      <div className="bill-total muted">
        <span>On the card</span><b>{fmtMoney(card.balanceMinor, currency)}</b>
      </div>
      {short > 0 && (
        <div className="alert alert-error" role="alert">
          <Icon name="alert" size={16} />Short by {fmtMoney(short, currency)} — the card needs a top-up before this can be settled.
        </div>
      )}

      <div className="sheet-form">
        <label htmlFor="club-bill-note">Note (optional)</label>
        <input id="club-bill-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Discount, split, reference…" />
      </div>

      <div className="sheet-actions">
        <button type="button" className="btn btn-lg btn-block" onClick={() => submit(false)} disabled={!ids.length || busy}>
          {busy ? 'Billing…' : `Bill ${fmtMoney(total, currency)}`}
        </button>
      </div>
      <p className="muted" style={{ fontSize: '.78rem' }}>
        Billing takes the money off the card and releases the hold on these items. It cannot be undone — an admin can correct a balance in History.
      </p>
    </>
  );
}

// ── History: the ledger, and the admin-only corrections ────────────────────
const KIND_LABELS = { topup: 'Top-up', bill: 'Bill', refund: 'Closed (unused)', adjust: 'Correction' };

function HistoryTab({ clubId, card, can, currency, onApplied }) {
  const toast = useToast();
  const dialog = useDialog();
  const [h, setH] = useState(null);
  const [error, setError] = useState('');
  // Both actions here move money, so each needs its own in-flight guard and its own stable id.
  // Without the guard a second confirmation while the first is still in flight applies twice.
  const [busy, setBusy] = useState('');
  const adjustReq = useRequestId();
  const closeReq = useRequestId();

  const load = useCallback(async (signal) => {
    try {
      setH(await club.history(clubId, card.id, { signal }));
      setError('');
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
    }
  }, [clubId, card.id]);

  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const adjust = async () => {
    if (busy) return;
    const amountText = await dialog.prompt({
      title: 'Correct this balance',
      message: 'A positive amount adds to the card, a negative one takes money off. Both are recorded against your name.',
      label: 'Amount', placeholder: 'e.g. 500 or -250', required: true,
    });
    if (amountText === null) return;
    const amountMinor = parseMoney(amountText);
    if (!amountMinor) { toast.error('That is not an amount I can read.'); return; }
    const note = await dialog.prompt({
      title: 'Why?', message: 'This reason is kept in the log for the accounts.',
      label: 'Reason', required: true, maxLength: 200, confirmLabel: 'Apply correction', danger: true,
    });
    if (note === null) return;
    // A correction typed again after a failure is a fresh intent (a different amount or reason),
    // so the id is minted per confirmed pair rather than held across prompts.
    adjustReq.reset();
    setBusy('adjust');
    try {
      const r = await club.adjust(clubId, { cardId: card.id, amountMinor, note, requestId: adjustReq.current() });
      adjustReq.done();
      onApplied(r, 'Balance corrected');
      load();
    } catch (e) { toast.error(e.message); } finally { setBusy(''); }
  };

  const close = async () => {
    if (busy) return;
    if (!await dialog.confirm({
      title: 'Close this card?',
      message: card.balanceMinor > 0
        ? `The card comes off table ${card.tableLabel || ''} and its ${fmtMoney(card.balanceMinor, currency)} unused balance is cleared. The card can then be scanned onto a table again for the next guest.`
        : `The card comes off table ${card.tableLabel || ''} and can be scanned onto a table again for the next guest.`,
      confirmLabel: 'Close the card', danger: true,
    })) return;
    setBusy('close');
    try {
      const r = await club.close(clubId, { cardId: card.id, requestId: closeReq.current() });
      closeReq.done();
      onApplied(r, 'Card closed');
      load();
    } catch (e) {
      toast.error(e.data?.code === 'has_open_orders' ? 'Bill the open items first.'
        : e.data?.code === 'overdrawn' ? 'This card is overdrawn. Record a correction for the shortfall first.'
          : e.message);
    } finally { setBusy(''); }
  };

  return (
    <>
      {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}
      {!h && !error && <SkeletonBlock lines={4} />}

      {h && (
        <>
          <h3 className="club-sub">Money</h3>
          {h.ledger.length === 0 ? <p className="muted">Nothing has moved on this card yet.</p> : (
            <ul className="ledger-list">
              {h.ledger.map((l) => (
                <li key={l.id}>
                  <span className={`led-amount ${l.amountMinor > 0 ? 'in' : 'out'}`}>{fmtDelta(l.amountMinor, currency)}</span>
                  <span className="led-main">
                    <b>{KIND_LABELS[l.kind] || l.kind}{l.method ? ` · ${l.method}` : ''}</b>
                    <small className="muted">{l.actorName} · {new Date(l.createdAt).toLocaleString()}</small>
                    {l.note && <small className="muted">{l.note}</small>}
                  </span>
                  <span className="led-after muted">{fmtMoney(l.balanceAfterMinor, currency)}</span>
                </li>
              ))}
            </ul>
          )}

          <h3 className="club-sub">Orders</h3>
          {h.orders.length === 0 ? <p className="muted">No items have been assigned to this card.</p> : (
            <ul className="order-list">
              {h.orders.map((o) => (
                <li key={o.id} className={`order-row is-${o.status}`}>
                  <div className="or-main">
                    <div className="or-top">
                      <b>{fmtMoney(o.totalMinor, currency)}</b>
                      <span className={`badge ${o.status === 'void' ? 'badge-danger' : o.status === 'open' ? 'badge-warn' : ''}`}>{o.status}</span>
                      <span className="muted">{o.createdByName} · {new Date(o.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    </div>
                    <div className="or-items">{o.items.map((i, n) => <span key={n}>{i.qty} × {i.name}{n < o.items.length - 1 ? ', ' : ''}</span>)}</div>
                    {o.voidReason && <div className="muted or-note">Cancelled by {o.voidedByName}: {o.voidReason}</div>}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {can.admin && (
            <div className="sheet-actions stack">
              <button type="button" className="btn btn-secondary" onClick={adjust} disabled={!!busy}>
                <Icon name="edit" size={15} />{busy === 'adjust' ? 'Applying…' : 'Correct the balance'}
              </button>
              <button type="button" className="btn btn-secondary danger-btn" onClick={close} disabled={!!busy || card.heldMinor > 0}>
                <Icon name="ban" size={15} />
                {busy === 'close' ? 'Closing…' : `Close card${card.heldMinor > 0 ? ' (bill first)' : ''}`}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
