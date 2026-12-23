import { useCallback, useEffect, useMemo, useState } from 'react';
import Modal from '../Modal';
import Icon from '../Icon';
import { SkeletonBlock } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { useRequestId } from '../../hooks/useRequestId';
import { club, equalSplit } from '../../lib/club';
import { fmtMoney, parseMoney } from '../../lib/money';
import { feedback } from '../../lib/feedback';
import ScanCardButton from './ScanCardButton';

/**
 * A table, as a group of people rather than a single tab.
 *
 * Every guest carries their own card: the money on it is theirs and their own balance gates their
 * own rounds. What is shared is SETTLING - the biller works on the table, sees every card on it, and
 * decides how much comes off each. That is the "Bill the table" view below.
 *
 * Cards past the table's seat count are marked standing. That is a statement of fact, not a refusal:
 * six people round a four-seat table is an ordinary Saturday.
 */
export default function TableSheet({ clubId, tableId, can, currency, lowBalanceMinor, onOpenCard, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [view, setView] = useState('cards');
  const toast = useToast();
  const dialog = useDialog();
  const [joining, setJoining] = useState(false);

  const load = useCallback(async (signal) => {
    try {
      const o = await club.overview(clubId, { signal });
      const t = (o.tables || []).find((x) => x.id === tableId);
      if (!t) { setError('That table is no longer on the floor.'); return null; }
      // The other tables with someone at them: the choices for "join another table".
      const others = (o.tables || []).filter((x) => x.id !== tableId && x.cardCount > 0);
      setData({ table: t, settings: o.settings, others });
      setError('');
      return t;
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
      return null;
    }
  }, [clubId, tableId]);

  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const table = data?.table;
  const cards = table?.cards || [];

  /** Something changed: re-read this table, and tell the floor behind us to reload too. */
  const changed = useCallback(async () => { await load(); onChanged?.(); }, [load, onChanged]);

  const seat = async (code, guest, force = false) => {
    try {
      const r = await club.assignCard(clubId, tableId, { cardCode: code, ...guest, ...(force ? { force: true } : {}) });
      toast.ok(r.reopened
        ? `Card ${code} reopened at ${table.label} — balance starts at zero`
        : `${r.card?.guestName || `Card ${code}`} is at ${table.label}${r.card?.standing ? ', standing' : ''}`
        + (r.issued?.loadedMinor > 0 ? ` · ${fmtMoney(r.issued.loadedMinor, currency)} loaded` : ''));
      feedback('success');
      await changed();
      return true;
    } catch (e) {
      const d = e.data || {};
      // A guest who changes tables: move the card, and its unbilled rounds go with it - a table bill
      // is drawn from the cards seated at the table, not from where each round was ordered.
      if (d.code === 'card_taken' && !force) {
        const who = d.card?.guestName || `Card ${code}`;
        const held = d.card?.heldMinor > 0 ? ` Its ${fmtMoney(d.card.heldMinor, currency)} of unbilled items moves with it.` : '';
        if (await dialog.confirm({
          title: `Move ${who} to ${table.label}?`,
          message: `This card is at table ${d.card?.tableLabel}.${held}`,
          confirmLabel: 'Move here',
        })) return seat(code, guest, true);
        return false;
      }
      if (d.code === 'silver_card' || d.code === 'card_not_listed') { feedback('invalid'); toast.error(e.message); return false; }
      if (d.code === 'card_inactive') {
        toast.error(d.status === 'lost' ? `Card ${code} is marked lost. An admin must mark it active again.`
          : d.status === 'blocked' ? `Card ${code} is blocked. An admin must unblock it.`
            : `Card ${code} cannot be used (${d.status}).`);
        return false;
      }
      toast.error(e.message);
      return false;
    }
  };

  // Join: move each card from the other table here. One at a time, so a refusal part-way (a card
  // blocked meanwhile) says which one, and the cards already moved stay moved.
  const joinFrom = async (other) => {
    const moving = other.cards || [];
    if (!await dialog.confirm({
      title: `Join ${other.label} to ${table.label}?`,
      message: `${moving.length} card${moving.length === 1 ? '' : 's'} move${moving.length === 1 ? 's' : ''} to ${table.label}`
        + `${other.openMinor > 0 ? `, with ${fmtMoney(other.openMinor, currency)} of unbilled items` : ''}. ${other.label} is left empty.`,
      confirmLabel: 'Join tables',
    })) return;
    setJoining(true);
    let moved = 0;
    try {
      for (const c of moving) {
        await club.assignCard(clubId, tableId, { cardCode: c.cardCode, force: true });
        moved += 1;
      }
      toast.ok(`${other.label} joined ${table.label} — ${moved} card${moved === 1 ? '' : 's'} moved`);
      feedback('success');
    } catch (e) {
      toast.error(`${moved} of ${moving.length} moved. ${e.message}`);
    } finally {
      setJoining(false);
      setView('cards');
      await changed();
    }
  };

  const title = table ? `Table ${table.label}` : 'Table';

  return (
    <Modal label={title} onClose={onClose} className="club-card-sheet">
      <div className="sheet-head">
        <h2>
          {table ? title : 'Loading…'}
          {table ? <small className="muted"> · {table.seats} seats</small> : null}
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
      </div>

      {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}

      {!table ? (!error && <SkeletonBlock lines={5} />) : view === 'join' ? (
        <div className="join-tables">
          <p className="muted" style={{ marginTop: 0 }}>
            A party that grew: pick the table joining {table.label}. Every card there moves here, with its
            unbilled items, and the two settle as one bill.
          </p>
          <ul className="join-list">
            {data.others.map((o) => (
              <li key={o.id}>
                <button type="button" className="btn btn-secondary btn-block" disabled={joining}
                  onClick={() => joinFrom(o)}>
                  <b>{o.label}</b>
                  <span className="muted">
                    {o.zone ? `${o.zone} · ` : ''}{o.cardCount} card{o.cardCount === 1 ? '' : 's'}
                    {o.openMinor > 0 ? ` · ${fmtMoney(o.openMinor, currency)} unbilled` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="btn btn-secondary" onClick={() => setView('cards')} disabled={joining}>Back</button>
        </div>
      ) : view === 'bill' ? (
        <BillTableView
          clubId={clubId} table={table} can={can} currency={currency}
          onBack={() => setView('cards')}
          onBilled={async () => { setView('cards'); await changed(); }}
        />
      ) : (
        <>
          <TableTotals table={table} currency={currency} />

          {table.standing > 0 && (
            <p className="muted" style={{ fontSize: '.82rem', margin: '0 0 .6rem' }}>
              {table.standing} of the {table.cardCount} cards here {table.standing === 1 ? 'is' : 'are'} past the
              table&apos;s {table.seats} seats, so {table.standing === 1 ? 'that guest is' : 'those guests are'} marked standing.
            </p>
          )}

          <CardList
            cards={cards} currency={currency} lowBalanceMinor={lowBalanceMinor}
            seats={table.seats} onOpenCard={onOpenCard}
            canSeat={can.seat} clubId={clubId} onChanged={changed}
          />

          <div className="sheet-actions">
            {can.seat && (
              <SeatCardButton onSeat={seat} tableLabel={table.label} settings={data.settings} currency={currency} />
            )}
            {can.bill && (
              <button type="button" className="btn" disabled={table.openMinor <= 0}
                onClick={() => setView('bill')}
                title={table.openMinor > 0 ? '' : 'Nothing is open at this table'}>
                <Icon name="file" size={16} />
                Bill the table{table.openMinor > 0 ? ` · ${fmtMoney(table.openMinor, currency)}` : ''}
              </button>
            )}
            {can.seat && data.others?.length > 0 && (
              <button type="button" className="btn btn-secondary" onClick={() => setView('join')}>
                <Icon name="users" size={16} />Join another table
              </button>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}

// ── The table at a glance ──────────────────────────────────────────────────
function TableTotals({ table, currency }) {
  return (
    <dl className="table-totals">
      <div>
        <dt>Cards here</dt>
        <dd>{table.cardCount}{table.standing > 0 && <small className="muted"> · {table.standing} standing</small>}</dd>
      </div>
      <div><dt>On the cards</dt><dd>{fmtMoney(table.balanceMinor, currency)}</dd></div>
      <div>
        <dt>Served, unbilled</dt>
        <dd className={table.openMinor > 0 ? 'warn' : ''}>{fmtMoney(table.openMinor, currency)}</dd>
      </div>
    </dl>
  );
}

// ── Who is at the table ────────────────────────────────────────────────────
function CardList({ cards, currency, lowBalanceMinor, seats, onOpenCard, canSeat, clubId, onChanged }) {
  const toast = useToast();
  const dialog = useDialog();

  if (!cards.length) {
    return <p className="muted">No cards at this table yet. Scan a guest&apos;s card to seat them.</p>;
  }

  const unseat = async (c) => {
    const who = c.guestName || c.cardCode;
    if (!await dialog.confirm({
      title: `Take ${who} off this table?`,
      message: c.openMinor > 0
        ? `${who} has ${fmtMoney(c.openMinor, currency)} of items still open. Bill those before they leave the table.`
        : 'Their card keeps its balance and stays open — it just comes off this table.',
      confirmLabel: 'Take off the table', danger: c.openMinor > 0,
    })) return;
    try {
      await club.unseatCard(clubId, c.id);
      toast.ok(`${who} is off table`);
      onChanged();
    } catch (e) {
      const d = e.data || {};
      toast.error(d.code === 'has_open_orders'
        ? `${who} still has ${fmtMoney(d.heldMinor, currency)} of unbilled items. Bill them first.`
        : e.message);
    }
  };

  // Seated first, then standing: the divider is the table's seat count, so a reader can see at a
  // glance how far over the table is running.
  const seated = cards.filter((c) => !c.standing);
  const standing = cards.filter((c) => c.standing);

  const row = (c) => (
    <li key={c.id} className="tc-row">
      <button type="button" className="tc-main" onClick={() => onOpenCard(c.id)}>
        <span className="tc-who">
          <b>{c.guestName || c.cardCode}</b>
          {c.guestName && <small className="muted"> · {c.cardCode}</small>}
          {c.cardStatus !== 'active' && <span className="chip chip-bad">{c.cardStatus}</span>}
        </span>
        <span className="tc-money">
          <b className={c.availableMinor < 0 ? 'bad' : lowBalanceMinor > 0 && c.availableMinor < lowBalanceMinor ? 'warn' : ''}>
            {fmtMoney(c.availableMinor, currency)}
          </b>
          <small className="muted">spendable</small>
        </span>
        {c.openMinor > 0 && <span className="tc-open">{fmtMoney(c.openMinor, currency)} unbilled</span>}
      </button>
      {canSeat && (
        <button type="button" className="icon-btn" onClick={() => unseat(c)}
          title="Take this card off the table" aria-label={`Take ${c.guestName || c.cardCode} off the table`}>
          <Icon name="x" size={15} />
        </button>
      )}
    </li>
  );

  return (
    <ul className="table-cards">
      {seated.map(row)}
      {standing.length > 0 && (
        <li className="tc-divider" aria-hidden="true">
          <span>Standing · past {seats} seats</span>
        </li>
      )}
      {standing.map(row)}
    </ul>
  );
}

// ── Seating a guest, with their details ────────────────────────────────────
// The counter has the card in hand and the guest in front of them: that is the only moment anybody
// actually knows whose card this is, so the name and number are taken here rather than chased later.
function SeatCardButton({ onSeat, tableLabel, settings, currency }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const submit = async (code) => {
    const ok = await onSeat(code, { guestName: name.trim(), guestPhone: phone.trim() });
    if (ok) { setName(''); setPhone(''); }
    return ok;
  };

  return (
    <ScanCardButton
      onCode={submit}
      label="Seat another card"
      className="btn btn-secondary"
      title={`Seat a card at ${tableLabel}`}
      extra={(
        <>
          <p className="seat-gold"><span className="tier-dot tier-gold" aria-hidden="true" /><span><b>Gold card</b> — every table card is Gold{settings?.goldLoadMinor != null ? `, loaded with ${fmtMoney(settings.goldLoadMinor, currency)} on a new tab` : ''}. Silver cards stay at the bar.</span></p>
          <label htmlFor="seat-guest-name">Guest name (optional)</label>
          <input id="seat-guest-name" className="input" value={name} maxLength={80} autoComplete="off"
            onChange={(e) => setName(e.target.value)} placeholder="Who is this card for?" />
          <label htmlFor="seat-guest-phone">Phone (optional)</label>
          <input id="seat-guest-phone" className="input" value={phone} maxLength={30} type="tel"
            autoComplete="off" onChange={(e) => setPhone(e.target.value)} placeholder="e.g. 98765 43210" />
          <p className="muted" style={{ fontSize: '.78rem', margin: '.2rem 0 .6rem' }}>
            Filled in now, these travel with the card all night — the guest list, the bill and the
            night&apos;s export all read them.
          </p>
        </>
      )}
    />
  );
}

// ── Billing the table ──────────────────────────────────────────────────────
/**
 * One bill for the whole table, split across the cards on it.
 *
 * It opens on an equal split, because that is what a group that came together usually wants, and
 * because it is one tap when it is right. Every amount is editable, and Confirm stays disabled until
 * the amounts add up to the table total — the server refuses a split that does not, so refusing it
 * here first saves the biller a round trip in front of a waiting guest.
 */
function BillTableView({ clubId, table, can, currency, onBack, onBilled }) {
  // Memoised because the split below is derived from it: a fresh `|| []` on every render would
  // recompute the parsed amounts on every keystroke.
  const cards = useMemo(() => table.cards || [], [table.cards]);
  const total = table.openMinor || 0;
  const toast = useToast();
  const dialog = useDialog();
  const req = useRequestId();

  // Text, not numbers: a half-typed "12." must survive a keystroke. Parsed on submit.
  const [amounts, setAmounts] = useState(() => {
    const split = equalSplit(total, cards.length);
    return Object.fromEntries(cards.map((c, i) => [c.id, (split[i] / 100).toFixed(2)]));
  });
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const parsed = useMemo(
    () => cards.map((c) => ({ card: c, minor: parseMoney(amounts[c.id]) })),
    [cards, amounts],
  );
  // A box that is empty, negative or not a number at all blocks the bill outright, rather than
  // being read as zero - "I left it blank" and "I meant nothing off this card" are different things.
  const anyBad = parsed.some((p) => p.minor === null || p.minor < 0);
  const allocated = parsed.reduce((sum, p) => sum + (p.minor || 0), 0);
  const left = total - allocated;

  const set = (cardId, value) => {
    setAmounts((a) => ({ ...a, [cardId]: value }));
    req.reset();   // a different split is a different intent, and deserves its own id
  };

  const reEqual = () => {
    const split = equalSplit(total, cards.length);
    setAmounts(Object.fromEntries(cards.map((c, i) => [c.id, (split[i] / 100).toFixed(2)])));
    req.reset();
  };

  /** Put the whole bill on one card: the common "I'll get this" at the end of the night. */
  const allOn = (cardId) => {
    setAmounts(Object.fromEntries(cards.map((c) => [c.id, c.id === cardId ? (total / 100).toFixed(2) : '0.00'])));
    req.reset();
  };

  const submit = async (force = false) => {
    if (busy || left !== 0 || anyBad) return;
    setBusy(true);
    try {
      const allocations = parsed.filter((p) => p.minor !== 0).map((p) => ({ cardId: p.card.id, amountMinor: p.minor }));
      const r = await club.billTable(clubId, table.id, {
        allocations, note: note.trim() || undefined, force: force || undefined, requestId: req.current(),
      });
      req.done();
      toast.ok(`${fmtMoney(r.amountMinor, currency)} billed across ${allocations.length} card${allocations.length === 1 ? '' : 's'}`);
      feedback('success');
      await onBilled();
    } catch (e) {
      const d = e.data || {};
      // A card short of its share is the biller's decision to escalate, not an error to swallow:
      // say which guest is short, and offer the override only to someone who may give it.
      if (d.code === 'insufficient') {
        const who = (d.shortfalls || []).map((x) => `${x.guestName || x.cardCode} (short ${fmtMoney(x.shortfallMinor, currency)})`).join(', ');
        if (can.admin && (d.overdraftLimitMinor || 0) > 0) {
          const ok = await dialog.confirm({
            title: 'Bill past a card\'s balance?',
            message: `${who}. Billing anyway takes the card over its balance and alerts the admins.`,
            confirmLabel: 'Bill it anyway', danger: true,
          });
          if (ok) { setBusy(false); return submit(true); }
        } else {
          toast.error(`${who}. Move that amount to another card, or ask the till to top it up.`);
        }
      } else if (d.code === 'mismatch') {
        toast.error(`The split is ${fmtMoney(Math.abs(d.differenceMinor), currency)} ${d.differenceMinor > 0 ? 'short of' : 'over'} the table total. Someone may have ordered since this screen opened — go back and reopen the table.`);
      } else if (d.code === 'not_on_table') {
        toast.error('A card has come off this table since this screen opened. Go back and reopen the table.');
      } else {
        toast.error(e.message);
      }
    } finally {
      setBusy(false);
    }
  };

  if (!cards.length || total <= 0) {
    return (
      <>
        <p className="muted">There is nothing open at this table to bill.</p>
        <div className="sheet-actions"><button type="button" className="btn btn-secondary" onClick={onBack}>Back</button></div>
      </>
    );
  }

  return (
    <>
      <div className="bt-total">
        <div>
          <div className="label">To settle at {table.label}</div>
          <div className="cb-amount">{fmtMoney(total, currency)}</div>
        </div>
        <button type="button" className="link-btn" onClick={reEqual}>
          <Icon name="repeat" size={14} />Split equally
        </button>
      </div>

      <ul className="bt-rows">
        {cards.map((c) => {
          const minor = parseMoney(amounts[c.id]) ?? 0;
          const short = minor > c.balanceMinor;
          return (
            <li key={c.id} className="bt-row">
              <div className="bt-who">
                <b>{c.guestName || c.cardCode}</b>
                {c.standing && <span className="chip">standing</span>}
                <small className="muted">
                  {fmtMoney(c.balanceMinor, currency)} on the card
                  {c.openMinor > 0 && ` · ordered ${fmtMoney(c.openMinor, currency)}`}
                </small>
              </div>
              <div className="bt-amount">
                <label className="sr-only" htmlFor={`bt-${c.id}`}>Amount off {c.guestName || c.cardCode}</label>
                <input id={`bt-${c.id}`} className={`input ${short ? 'is-bad' : ''}`} inputMode="decimal"
                  value={amounts[c.id] ?? ''} onChange={(e) => set(c.id, e.target.value)}
                  aria-invalid={short || undefined} />
                <button type="button" className="link-btn" onClick={() => allOn(c.id)}
                  title={`Put the whole bill on ${c.guestName || c.cardCode}`}>all of it</button>
              </div>
              {short && (
                <p className="bt-short">
                  Short by {fmtMoney(minor - c.balanceMinor, currency)} — this card does not hold that much.
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <div className={`bt-left ${left === 0 ? 'is-ok' : 'is-bad'}`} role="status">
        {left === 0
          ? <><Icon name="check" size={15} />The split adds up</>
          : <><Icon name="alert" size={15} />{fmtMoney(Math.abs(left), currency)} {left > 0 ? 'still to allocate' : 'over the table total'}</>}
      </div>

      <div className="sheet-form">
        <label htmlFor="bt-note">Note (optional)</label>
        <input id="bt-note" className="input" value={note} maxLength={200}
          onChange={(e) => setNote(e.target.value)} placeholder="e.g. paid by card, 10% off agreed with manager" />
      </div>

      <div className="sheet-actions">
        <button type="button" className="btn btn-secondary" onClick={onBack} disabled={busy}>Back</button>
        <button type="button" className="btn" onClick={() => submit(false)} disabled={busy || left !== 0 || anyBad}>
          <Icon name="file" size={16} />
          {busy ? 'Billing…' : `Bill ${fmtMoney(total, currency)}`}
        </button>
      </div>
    </>
  );
}
