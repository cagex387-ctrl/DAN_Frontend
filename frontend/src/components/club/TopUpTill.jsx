import { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '../Icon';
import { SkeletonBlock, LoadError } from '../LoadState';
import ScanCardButton from './ScanCardButton';
import TierPick from './TierPick';
import UpgradeGold from './UpgradeGold';
import { useToast } from '../../contexts/toastContext';
import { club, tierName } from '../../lib/club';
import { useRequestId } from '../../hooks/useRequestId';
import { useCardLookup } from '../../hooks/useCardLookup';
import { fmtMoney, parseMoney, QUICK_TOPUP } from '../../lib/money';
import { feedback } from '../../lib/feedback';

const METHODS = [['cash', 'Cash'], ['card', 'Card'], ['upi', 'UPI'], ['comp', 'Comp'], ['other', 'Other']];

/**
 * The till, for someone whose only job at the club is putting money on cards.
 *
 * The till does not need the floor plan: whoever is on it stands at a counter, takes a card, takes
 * the money and hands the card back. So this screen is the single action - scan, type the amount,
 * confirm - with their own running total underneath so they can reconcile their cash at the end
 * of the night without asking anyone for a report.
 *
 * Anyone who can also serve or bill gets the floor instead, because they need to see the tables.
 */
export default function TopUpTill({ clubId, currency }) {
  const [card, setCard] = useState(null);     // the card being topped up right now
  const [feed, setFeed] = useState(null);     // { topups, totalMinor, count }
  const [error, setError] = useState('');

  const loadFeed = useCallback(async (signal) => {
    try {
      setFeed(await club.topups(clubId, { mine: true, limit: 15 }, { signal }));
      setError('');
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
    }
  }, [clubId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setFeed(null);
    setCard(null);
    loadFeed(ctrl.signal);
    return () => ctrl.abort();
  }, [loadFeed]);

  // The till is where money goes on, so it is also where a new bar card gets registered.
  // A new card is issued Silver or Gold; the choice stays put for the queue behind it.
  const [tier, setTierState] = useState(() => { try { return localStorage.getItem('dan_till_tier') === 'gold' ? 'gold' : 'silver'; } catch { return 'silver'; } });
  const setTier = (t) => { setTierState(t); try { localStorage.setItem('dan_till_tier', t); } catch { /* blocked */ } };
  const [settings, setSettings] = useState(null);
  useEffect(() => { club.overview(clubId).then((o) => setSettings(o.settings), () => setSettings(null)); }, [clubId]);
  const lookup = useCardLookup(clubId, { canRegister: true, tier });
  const onScan = useCallback(async (code) => {
    const c = await lookup(code);
    if (c) setCard(c);
    return !!c;
  }, [lookup]);

  return (
    <div className="till">
      {error && <LoadError what="your top-ups" message={error} onRetry={() => loadFeed()} />}
      <TopUpRequests clubId={clubId} />

      {card ? (
        <TopUpForm
          clubId={clubId} card={card} currency={currency} settings={settings}
          onUpgraded={(c) => { setCard((old) => ({ ...old, ...c })); loadFeed(); }}
          onDone={() => { setCard(null); loadFeed(); }}
          onCancel={() => setCard(null)}
        />
      ) : (
        <div className="card glass till-start">
          <Icon name="scan" size={40} />
          <h2>Scan a card</h2>
          <p className="muted">Table or bar card — scan it, then enter the amount the guest is paying. A new bar card is registered here.</p>
          <span className="label" style={{ alignSelf: 'stretch', textAlign: 'left' }}>New cards are issued as</span>
          <TierPick value={tier} onChange={setTier} settings={settings} currency={currency} />
          <ScanCardButton onCode={onScan} label="Scan a card" className="btn btn-lg btn-block" />
        </div>
      )}

      <div className="till-shift">
        {!feed ? <SkeletonBlock lines={2} /> : (
          <>
            <div className="card glass till-total">
              <div>
                <div className="label">You have loaded in total</div>
                <div className="stat">{fmtMoney(feed.totalMinor, currency)}</div>
              </div>
              <div className="muted">{feed.count} top-up{feed.count === 1 ? '' : 's'}</div>
            </div>

            <h3 className="club-sub">Your recent top-ups</h3>
            {feed.topups.length === 0 ? <p className="muted">Nothing yet tonight.</p> : (
              <ul className="ledger-list">
                {feed.topups.map((t) => (
                  <li key={t.id}>
                    <span className="led-amount in">{fmtMoney(t.amountMinor, currency)}</span>
                    <span className="led-main">
                      <b>{t.tableLabel ? `Table ${t.tableLabel}` : t.cardCode}{t.method ? ` · ${t.method}` : ''}</b>
                      <small className="muted">{t.cardCode} · {new Date(t.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>
                      {t.note && <small className="muted">{t.note}</small>}
                    </span>
                    <span className="led-after muted">{fmtMoney(t.balanceAfterMinor, currency)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** Scan done, now the amount. One screen, one number, one button. */
function TopUpForm({ clubId, card, currency, settings, onUpgraded, onDone, onCancel }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [method, setMethod] = useState('cash');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const amountRef = useRef(null);
  const amount = parseMoney(text);
  const req = useRequestId();

  // The card is already in hand, so the amount is what they came here to type.
  useEffect(() => { amountRef.current?.focus(); }, []);

  const submit = async (e) => {
    e.preventDefault();
    if (!amount || amount <= 0 || busy) return;
    setBusy(true);
    try {
      // req.current() is the SAME id on a re-tap after a timeout, which is what stops a lost
      // response from being charged a second time. It is only cleared once the money is on.
      const r = await club.topUp(clubId, {
        cardId: card.id, amountMinor: amount, method, note: note.trim() || undefined, requestId: req.current(),
      });
      req.done();
      feedback('success');
      toast.ok(`${fmtMoney(amount, currency)} added — ${card.tableLabel ? `table ${card.tableLabel}` : card.cardCode} now has ${fmtMoney(r.card.balanceMinor, currency)}`);
      onDone();
    } catch (err) {
      feedback('invalid');
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  };

  /** A different amount is a different intent, so it gets its own id. */
  const changeAmount = (v) => { setText(v); req.reset(); };

  return (
    <form className="card glass till-form" onSubmit={submit}>
      <div className="till-card-head">
        <div>
          <div className="till-table">{card.tableLabel ? `Table ${card.tableLabel}` : 'Card'}
            {card.tier && <span className={`tier-chip tier-${card.tier} on`} style={{ marginLeft: '.5rem', verticalAlign: 'middle' }}>{tierName(card.tier)}</span>}</div>
          <div className="muted">{card.cardCode}{card.seats ? ` · ${card.seats} seats` : ''}{card.guestName ? ` · ${card.guestName}` : ''}</div>
        </div>
        <button type="button" className="icon-btn" onClick={onCancel} aria-label="Scan a different card"><Icon name="x" size={18} /></button>
      </div>

      <dl className="till-balance">
        <div><dt>On the card</dt><dd>{fmtMoney(card.balanceMinor, currency)}</dd></div>
        <div><dt>Spendable</dt><dd>{fmtMoney(card.availableMinor, currency)}</dd></div>
        {card.heldMinor > 0 && <div><dt>Unbilled</dt><dd className="warn">{fmtMoney(card.heldMinor, currency)}</dd></div>}
      </dl>

      {card.tier !== 'gold' && card.status === 'active' && (
        <UpgradeGold clubId={clubId} card={card} settings={settings} currency={currency} onUpgraded={onUpgraded} />
      )}

      {card.status !== 'active' && (
        <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />This card is {card.status} and cannot be topped up.</div>
      )}

      <label className="label" htmlFor="till-amount">Amount the guest is paying</label>
      <input id="till-amount" ref={amountRef} className="input input-lg" value={text} onChange={(e) => changeAmount(e.target.value)}
        inputMode="decimal" autoComplete="off" placeholder="0.00" aria-describedby="till-help" />
      <div className="chips till-quick">
        {QUICK_TOPUP.map((m) => (
          <button key={m} type="button" className="chip-btn" onClick={() => changeAmount(String(m / 100))}>+{fmtMoney(m, currency)}</button>
        ))}
      </div>
      <p id="till-help" className="muted" style={{ fontSize: '.82rem' }}>
        {amount === null && text.trim() ? 'That is not an amount I can read.'
          : amount ? `New balance: ${fmtMoney(card.balanceMinor + amount, currency)}` : 'Tap an amount or type one.'}
      </p>

      <label className="label" htmlFor="till-method">Taken as</label>
      <div className="chips" id="till-method" role="group" aria-label="Payment method">
        {METHODS.map(([v, l]) => (
          <button key={v} type="button" className={`chip-btn ${method === v ? 'on' : ''}`} onClick={() => setMethod(v)}>{l}</button>
        ))}
      </div>

      <label className="label" htmlFor="till-note">Note (optional)</label>
      <input id="till-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Receipt number, who paid…" />

      <button type="submit" className="btn btn-lg btn-block" style={{ marginTop: '.8rem' }}
        disabled={!amount || amount <= 0 || busy || card.status !== 'active'}>
        {busy ? 'Adding…' : `Add ${amount ? fmtMoney(amount, currency) : 'money'}`}
      </button>
    </form>
  );
}

/**
 * Tables that asked, from the QR on the table, for someone to come and top up their card. The till
 * is the one who walks over, and the till does not watch the floor plan - so the requests come here.
 * Polled, like the floor: a quick tunnel does not carry the live stream.
 */
function TopUpRequests({ clubId }) {
  const toast = useToast();
  const [calls, setCalls] = useState([]);
  const load = useCallback(async (signal) => {
    try {
      const r = await club.serviceCalls(clubId, { signal });
      setCalls((r.calls || []).filter((c) => c.kind === 'topup'));
    } catch { /* the next poll will try again; the banner already says if the connection is down */ }
  }, [clubId]);
  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    const t = setInterval(() => load(ctrl.signal), 10_000);
    return () => { clearInterval(t); ctrl.abort(); };
  }, [load]);

  const going = async (c) => {
    try { await club.ackServiceCall(clubId, c.id); toast.ok(`Table ${c.tableLabel} - on your way`); }
    catch (e) { toast.error(e.message); }
    load();
  };

  if (!calls.length) return null;
  return (
    <section className="card glass till-requests" role="status" aria-live="polite">
      <h3 className="club-sub"><Icon name="bell" size={15} />Tables asking for a top-up</h3>
      <ul>
        {calls.map((c) => (
          <li key={c.id}>
            <span><b>Table {c.tableLabel}</b><small className="muted"> · {new Date(c.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></span>
            <button type="button" className="btn" onClick={() => going(c)}>I&apos;m going</button>
          </li>
        ))}
      </ul>
    </section>
  );
}
