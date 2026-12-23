import { useEffect, useMemo, useState } from 'react';
import Icon from '../Icon';
import { SkeletonBlock } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { club } from '../../lib/club';
import { useRequestId } from '../../hooks/useRequestId';
import { fmtMoney, parseMoney } from '../../lib/money';
import { feedback } from '../../lib/feedback';

/**
 * What a waiter actually does: tap items, see the running total against what the card can still
 * spend, and send it. The total is checked against the card before anything is served, and the
 * moment it is sent that money is held on the card so a second waiter cannot promise it again.
 *
 * Prices shown here are only for the waiter's benefit; the server charges the menu's own price, so
 * a stale menu on a phone cannot undercharge.
 */
export default function OrderComposer({ clubId, card, currency, canForce, allowCustomItems, onDone, onCancel }) {
  const toast = useToast();
  const dialog = useDialog();
  const [menu, setMenu] = useState(null);
  const [error, setError] = useState('');
  const [lines, setLines] = useState([]);           // [{ key, menuItemId, name, qty, unitPriceMinor }]
  const [query, setQuery] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const req = useRequestId();

  useEffect(() => {
    const ctrl = new AbortController();
    club.menu(clubId, { signal: ctrl.signal })
      .then((d) => { setMenu(d.items); setError(''); })
      .catch((e) => { if (!ctrl.signal.aborted) setError(e.message); });
    return () => ctrl.abort();
  }, [clubId]);

  const total = lines.reduce((s, l) => s + l.unitPriceMinor * l.qty, 0);
  const over = total - card.availableMinor;

  const categories = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = (menu || []).filter((i) => !q || i.name.toLowerCase().includes(q) || (i.category || '').toLowerCase().includes(q));
    const byCat = new Map();
    for (const i of shown) {
      const k = i.category || 'Other';
      if (!byCat.has(k)) byCat.set(k, []);
      byCat.get(k).push(i);
    }
    return [...byCat];
  }, [menu, query]);

  // Changing what is on the round makes it a different intent, so it gets its own id.
  const add = (item) => { req.reset(); return setLines((prev) => {
    const at = prev.findIndex((l) => l.menuItemId === item.id);
    if (at >= 0) return prev.map((l, i) => (i === at ? { ...l, qty: Math.min(999, l.qty + 1) } : l));
    return [...prev, { key: item.id, menuItemId: item.id, name: item.name, qty: 1, unitPriceMinor: item.priceMinor }];
  }); };

  const setQty = (key, qty) => { req.reset(); return setLines((prev) => (qty <= 0
    ? prev.filter((l) => l.key !== key)
    : prev.map((l) => (l.key === key ? { ...l, qty: Math.min(999, qty) } : l)))); };

  const addCustom = async () => {
    const name = await dialog.prompt({ title: 'Add an item not on the menu', label: 'What is it?', required: true, maxLength: 120 });
    if (name === null) return;
    const priceText = await dialog.prompt({ title: `Price of ${name}`, label: 'Price for one', placeholder: '0.00', required: true });
    if (priceText === null) return;
    const unitPriceMinor = parseMoney(priceText);
    if (unitPriceMinor === null || unitPriceMinor < 0) { toast.error('That is not a price I can read.'); return; }
    setLines((prev) => [...prev, { key: `c${Date.now()}`, menuItemId: null, name, qty: 1, unitPriceMinor }]);
  };

  const send = async (force = false) => {
    if (!lines.length || busy) return;
    setBusy(true);
    try {
      const r = await club.addOrder(clubId, {
        cardId: card.id,
        items: lines.map((l) => (l.menuItemId
          ? { menuItemId: l.menuItemId, qty: l.qty }
          : { name: l.name, qty: l.qty, unitPriceMinor: l.unitPriceMinor })),
        note: note.trim() || undefined,
        force: force || undefined,
        // The same id across a re-tap AND across the forced re-send below: a round that was
        // actually recorded before the response was lost must not be served onto the card twice.
        requestId: req.current(),
      });
      req.done();
      onDone(r);
    } catch (e) {
      feedback('invalid');
      // This is the notification the requirement is about: the card cannot cover what is about to
      // be served. The waiter is told the exact shortfall so they can ask for a top-up.
      if (e.data?.code === 'insufficient') {
        const canPush = canForce && e.data.overdraftLimitMinor >= e.data.shortfallMinor;
        const ok = canPush && await dialog.confirm({
          title: 'Not enough on the card',
          message: `This order is ${fmtMoney(e.data.shortfallMinor, currency)} more than the card can spend. Serving it anyway puts the card over its balance and alerts the admins.`,
          confirmLabel: 'Serve anyway', cancelLabel: 'Ask for a top-up', danger: true,
        });
        if (ok) { setBusy(false); return send(true); }
        toast.error(`Card is short by ${fmtMoney(e.data.shortfallMinor, currency)} — it needs a top-up before these items can be served.`);
      } else {
        toast.error(e.message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="order-composer">
      <div className="oc-head">
        <b>Assign items</b>
        <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>
      </div>

      {error && <div className="alert alert-error" role="alert"><Icon name="alert" size={16} />{error}</div>}
      {!menu && !error && <SkeletonBlock lines={3} />}

      {menu && (
        <>
          <div className="input-group">
            <span className="input-addon"><Icon name="search" size={15} /></span>
            <input className="input" placeholder="Find an item" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Find a menu item" />
          </div>

          {menu.length === 0 ? (
            <p className="muted">The menu is empty. An admin adds items in Set up → Menu.</p>
          ) : categories.length === 0 ? (
            <p className="muted">Nothing on the menu matches that.</p>
          ) : (
            <div className="oc-menu">
              {categories.map(([cat, items]) => (
                <div key={cat} className="oc-cat">
                  <h4>{cat}</h4>
                  <div className="oc-items">
                    {items.map((i) => (
                      <button key={i.id} type="button" className="oc-item" onClick={() => add(i)}>
                        <span className="oc-name">{i.name}</span>
                        <span className="oc-price">{fmtMoney(i.priceMinor, currency)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {allowCustomItems && (
            <button type="button" className="link-btn" onClick={addCustom}><Icon name="plus" size={13} />Something not on the menu</button>
          )}

          {lines.length === 0 ? (
            <>
              <h3 className="club-sub">This round</h3>
              <p className="muted">Tap items above to build the round.</p>
            </>
          ) : (
            <>
              <div className="sheet-form">
                <label htmlFor="oc-note">Note (optional)</label>
                <input id="oc-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="e.g. no ice, table moved" />
              </div>

              {/* The round itself: what is on it, what it costs, and the button that sends it. On a
                  phone this whole block sticks to the bottom of the sheet (see `.oc-tail`), because
                  a menu of any size pushes it a long way down and a waiter standing at a table
                  should never have to scroll past the drinks list to see what they have just added
                  or to send it. They are one block rather than a bar on its own so that nothing can
                  show through underneath it, and so the running total always sits with the items it
                  is the total of. The note is optional, so it stays above, out of the way. */}
              <div className="oc-tail">
                <h3 className="club-sub">This round</h3>
                <ul className="oc-lines">
                  {lines.map((l) => (
                    <li key={l.key}>
                      <span className="ocl-name">{l.name}{!l.menuItemId && <small className="muted"> · off-menu</small>}</span>
                      <span className="ocl-qty">
                        <button type="button" className="icon-btn" onClick={() => setQty(l.key, l.qty - 1)} aria-label={`One fewer ${l.name}`}>&minus;</button>
                        <b aria-label={`${l.qty} of ${l.name}`}>{l.qty}</b>
                        <button type="button" className="icon-btn" onClick={() => setQty(l.key, l.qty + 1)} aria-label={`One more ${l.name}`}>+</button>
                      </span>
                      <span className="ocl-amount">{fmtMoney(l.unitPriceMinor * l.qty, currency)}</span>
                    </li>
                  ))}
                </ul>

                <div className="bill-total"><span>Round total</span><b>{fmtMoney(total, currency)}</b></div>
                <div className={`bill-total ${over > 0 ? 'bad' : 'muted'}`}>
                  <span>{over > 0 ? 'Short by' : 'Left after this'}</span>
                  <b>{fmtMoney(over > 0 ? over : card.availableMinor - total, currency)}</b>
                </div>
                {over > 0 && (
                  <div className="alert alert-error" role="alert">
                    <Icon name="alert" size={16} />
                    This card cannot cover the round. Ask the till to top it up by {fmtMoney(over, currency)} before serving.
                  </div>
                )}

                <div className="sheet-actions">
                  <button type="button" className="btn btn-lg btn-block" onClick={() => send(false)} disabled={busy}>
                    {busy ? 'Sending…' : `Assign ${fmtMoney(total, currency)}`}
                  </button>
                </div>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
