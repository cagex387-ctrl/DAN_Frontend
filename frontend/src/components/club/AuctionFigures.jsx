import { useEffect, useState } from 'react';
import { auction } from '../../lib/auction';
import { fmtMoney } from '../../lib/money';

/**
 * The auction's figures, as a block of its own.
 *
 * Shared by the all-nights Report and by a single night's z-report, and deliberately kept apart
 * from the bar totals in both. Auction money never passes through `club_ledger` and never comes
 * off a card, so adding a hammer total into "Billed" would overstate the night's takings by the
 * whole auction — the one reconciliation mistake this feature could cause.
 *
 * It renders nothing at all for a club that is not running an auction, and it never takes its
 * parent down: a report that works is worth more than a report that is complete.
 */
export default function AuctionFigures({ clubId, sessionId, flat = false }) {
  const [r, setR] = useState(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setR(null);
    auction.report(clubId, { sessionId: sessionId || undefined }, { signal: ctrl.signal })
      .then(({ report }) => setR(report))
      .catch(() => setR(null));
    return () => ctrl.abort();
  }, [clubId, sessionId]);

  // No lots means no auction was run over this range. Nothing to say, so say nothing.
  if (!r || !r.lots) return null;

  // `flat` is for the z-report, which is already one card: a card drawn inside another card reads
  // as a mistake rather than as a section.
  return (
    <div className={flat ? 'auction-figures flat' : 'card glass auction-figures'}>
      <h3 className="card-title">Auction</h3>
      <ul className="breakdown">
        <Row label="Hammer total" value={fmtMoney(r.hammerMinor)} extra={`${r.sold} of ${r.lots} lots sold`} />
        <Row label="Taken at the till" value={fmtMoney(r.paidMinor)} />
        <Row label="Still owed" value={fmtMoney(r.owedMinor)} />
        {r.writtenOffMinor > 0 && <Row label="Written off" value={fmtMoney(r.writtenOffMinor)} />}
        <Row label="Bids placed" value={String(r.bids)} extra={`${r.bidders} bidder${r.bidders === 1 ? '' : 's'}`} />
        {r.unsold > 0 && <Row label="Unsold" value={String(r.unsold)} />}
      </ul>
      <p className="muted" style={{ fontSize: '.78rem', margin: 0 }}>
        Separate from the bar on purpose. None of this comes off a guest&apos;s card, and none of it
        is counted in the figures above — a lot is paid for at the till on its own.
      </p>
    </div>
  );
}

function Row({ label, value, extra }) {
  return (
    <li>
      <span>{label}</span>
      {extra ? <small className="muted">{extra}</small> : <small />}
      <b>{value}</b>
    </li>
  );
}
