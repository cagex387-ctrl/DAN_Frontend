import { useCallback, useEffect, useState } from 'react';
import Icon from '../Icon';
import { bid } from '../../lib/bid';
import { fmtMoney } from '../../lib/money';

const METHOD = { cash: 'Cash', upi: 'UPI', card: 'Card', tier: 'included with your card', comp: 'complimentary', prepaid: 'prepaid', other: 'other' };
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * "My bill" on the guest's phone: the question every table asks a waiter at least twice a night -
 * "what have we had, and what is left on my card?" - answered without anyone walking over.
 *
 * Read-only on purpose. Paying, splitting and settling stay with the staff at the table; this page
 * shows the same numbers they will use, so nobody is surprised when the bill comes.
 */
export default function BillTab({ onAskForBill }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [scope, setScope] = useState('mine');      // 'mine' | 'table'

  const load = useCallback(async (signal) => {
    try { setData(await bid.bill({ signal })); setError(''); }
    catch (e) { if (!signal?.aborted) setError(e.message); }
  }, []);

  // A tab changes when a waiter adds a round, not every second: a slow re-read, and at once when the
  // phone is picked up again.
  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    const t = setInterval(() => { if (!document.hidden) load(); }, 15000);
    const wake = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', wake);
    return () => { ctrl.abort(); clearInterval(t); document.removeEventListener('visibilitychange', wake); };
  }, [load]);

  if (!data) {
    return (
      <div className="bid-card" aria-busy={!error}>
        {error ? <p className="bid-error" role="alert">{error}</p> : <p className="muted">Fetching your bill…</p>}
      </div>
    );
  }

  const cur = data.currency;
  const money = (m) => fmtMoney(m, cur);
  const { me, table } = data;
  const settled = me.status === 'closed';
  const orders = scope === 'mine' ? data.orders.filter((o) => o.isMine) : data.orders;
  const owedWins = data.wins.filter((w) => w.status === 'owed');

  return (
    <div className="bill-tab">
      {/* The card: the one number a guest wants, then the two that explain it. */}
      <section className="bill-card" aria-label="Your card">
        <span className="bill-card-art" aria-hidden="true"><Icon name="wifi" size={22} /></span>
        {settled ? (
          <>
            <p className="bill-cap"><Icon name="card" size={20} />Your tab is settled</p>
            <p className="bill-sub">Thank you for joining us.</p>
          </>
        ) : (
          <>
            <p className="bill-cap"><Icon name="card" size={20} />Card Balance</p>
            <p className="bill-big">{money(me.balanceMinor)}</p>
            <div className="bill-split">
              <span>
                <Icon name="wallet" size={24} />
                <span><small>Available to Spend</small><b className={me.availableMinor < 0 ? 'bad' : ''}>{money(me.availableMinor)}</b></span>
              </span>
              <span>
                <Icon name="cloche" size={24} />
                <span><small>Served (Not Billed Yet)</small><b>{money(me.heldMinor)}</b></span>
              </span>
            </div>
          </>
        )}
      </section>

      {table && (
        <section className="bid-card bill-sec" aria-label={`Table ${table.label}`}>
          <div className="bill-row-head">
            <h3><Icon name="table" size={22} />Table {table.label} Tonight</h3>
            <span className="gbill-total">{money(table.openMinor + table.billedMinor)}</span>
          </div>
          <ul className="bill-guests">
            {table.guests.map((g, i) => (
              <li key={i} className={g.isMe ? 'is-me' : ''}>
                <span className="bill-who"><Icon name={g.isMe ? 'user' : 'users'} size={18} />{g.isMe ? 'You' : g.label}</span>
                <span className="bill-state">
                  {g.openMinor > 0 && <>{money(g.openMinor)} unbilled</>}
                  {g.openMinor > 0 && g.billedMinor > 0 && ' · '}
                  {g.billedMinor > 0 && <>{money(g.billedMinor)} settled</>}
                  {g.billedMinor > 0 && !g.openMinor && <Icon name="checkCircle" size={18} className="bill-ok" />}
                  {!g.openMinor && !g.billedMinor && 'Nothing yet'}
                </span>
              </li>
            ))}
          </ul>
          {table.openMinor > 0 && (
            <button type="button" className="btn btn-secondary btn-block bill-ask" onClick={onAskForBill}>
              <Icon name="receipt" size={16} />Ask for the bill — {money(table.openMinor)}
            </button>
          )}
        </section>
      )}

      {owedWins.length > 0 && (
        <section className="bid-card bill-sec bill-wins" aria-label="Auction lots you won">
          <div className="bill-row-head"><h3><Icon name="gavel" size={22} />Auction Lots You Won</h3></div>
          <ul className="bill-list">
            {data.wins.map((w) => (
              <li key={w.id}>
                <span><b>{w.title}</b><small className="muted">{w.status === 'paid' ? `Paid ${time(w.paidAt)}` : 'Pay at the counter'}</small></span>
                <b>{money(w.amountMinor)}</b>
              </li>
            ))}
          </ul>
          <p className="muted gbill-note">Auction lots are paid at the counter, never from your table card.</p>
        </section>
      )}

      <section className="bid-card bill-sec" aria-label="What was ordered">
        <div className="bill-row-head">
          <h3><Icon name="cloche" size={22} />What Was Ordered</h3>
          {table && (
            <div className="bill-scope" role="group" aria-label="Show">
              <button type="button" className={scope === 'mine' ? 'on' : ''} aria-pressed={scope === 'mine'} onClick={() => setScope('mine')}><span>Mine</span></button>
              <button type="button" className={scope === 'table' ? 'on' : ''} aria-pressed={scope === 'table'} onClick={() => setScope('table')}><span>Whole Table</span></button>
            </div>
          )}
        </div>
        {orders.length === 0 ? (
          <p className="muted bill-empty">{scope === 'mine' ? 'Nothing on your card yet.' : 'Nothing ordered at this table yet.'}</p>
        ) : (
          <ul className="bill-orders">
            {orders.map((o) => (
              <li key={o.id}>
                <div className="bill-order-head">
                  <span>{time(o.at)}{scope === 'table' && <span className="chip">{o.who}</span>}</span>
                  {o.status === 'billed'
                    ? <span className="bill-status is-settled"><Icon name="checkCircle" size={16} />Settled</span>
                    : <span className="bill-status">Unbilled</span>}
                </div>
                {o.items.map((it, k) => (
                  <div key={k} className="bill-line">
                    <span>{it.qty} × {it.name}</span><span>{money(it.lineMinor)}</span>
                  </div>
                ))}
                {o.items.length > 1 && <div className="bill-line bill-line-total"><span>Round</span><span>{money(o.totalMinor)}</span></div>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {data.bills.length > 0 && (
        <section className="bid-card bill-sec" aria-label="Bills settled">
          <div className="bill-row-head"><h3><Icon name="receipt" size={22} />Bills Settled</h3></div>
          <ul className="bill-list">
            {data.bills.map((b) => (
              <li key={`b${b.id}`}>
                <span>
                  Bill settled{b.shared ? ` · your share of ${money(b.billTotalMinor)}` : ''}
                  <small className="muted">{time(b.at)}</small>
                </span>
                <b>−{money(b.amountMinor)}</b>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Last on purpose: what went onto the card is the reference, not the headline. */}
      {data.topups.length > 0 && (
        <section className="bill-topup" aria-label="Money added to your card today">
          <div className="bill-topup-main">
            <span className="bill-topup-icon" aria-hidden="true"><Icon name="coins" size={26} /></span>
            <span className="bill-topup-text"><b>Today’s Top-up</b><small>Amount added to your card today.</small></span>
            <span className="bill-topup-amt">{money(me.loadedMinor)}</span>
          </div>
          {data.topups.length > 1 && (
            <details className="bill-topup-more">
              <summary>See each top-up ({data.topups.length})</summary>
              <ul className="bill-list">
                {data.topups.map((t) => (
                  <li key={`t${t.id}`}>
                    <span>Topped up{t.method ? ` · ${METHOD[t.method] || t.method}` : ''}<small className="muted">{time(t.at)}</small></span>
                    <b>+{money(t.amountMinor)}</b>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}

      {error && <p className="bid-error" role="alert">{error}</p>}
    </div>
  );
}
