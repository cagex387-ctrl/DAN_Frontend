import { useState } from 'react';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { club } from '../../lib/club';
import { fmtMoney } from '../../lib/money';
import { feedback } from '../../lib/feedback';

/**
 * Silver to Gold, at the till. From the moment it lands the card may sit at a table and bid in the
 * auction. The guest pays the difference between the two tier amounts and it goes onto the card, so
 * an upgraded card ends up where a Gold card issued tonight starts. "Free upgrade" is the comp path:
 * the colour changes, no money moves.
 *
 * Renders nothing for a card that is already Gold or no longer open.
 */
export default function UpgradeGold({ clubId, card, settings, currency = 'INR', onUpgraded, compact = false }) {
  const toast = useToast();
  const dialog = useDialog();
  const [busy, setBusy] = useState(false);
  if (!card || card.tier === 'gold' || card.status !== 'active') return null;

  const diff = settings ? Number(settings.goldLoadMinor || 0) - Number(settings.silverLoadMinor || 0) : null;
  const money = diff != null && diff > 0 ? fmtMoney(diff, currency) : null;

  const run = async (load) => {
    const ok = await dialog.confirm(load ? {
      title: `Upgrade ${card.cardCode} to Gold?`,
      message: money
        ? `Take ${money} from the guest — it goes onto the card. The card can then sit at a table and bid in the auction.`
        : 'The guest pays the difference between the Silver and Gold amounts; it goes onto the card. The card can then sit at a table and bid in the auction.',
      confirmLabel: money ? `Upgrade · ${money}` : 'Upgrade',
    } : {
      title: `Free upgrade for ${card.cardCode}?`,
      message: 'The card becomes Gold and gets the Gold perks, but no money is added. This is logged as a comp.',
      confirmLabel: 'Upgrade free',
    });
    if (!ok) return;
    setBusy(true);
    try {
      const r = await club.upgradeCard(clubId, card.id, { load });
      feedback('success');
      if (r.overCap) toast.error(`Now Gold, but the difference would pass the card limit — only ${fmtMoney(r.allowedMinor || 0, currency)} more fits. Top up by hand if needed.`);
      else if (r.already) toast.ok(`${card.cardCode} is already Gold.`);
      else toast.ok(`${card.cardCode} is now Gold${r.loadedMinor ? ` — ${fmtMoney(r.loadedMinor, currency)} added` : ''}.`);
      onUpgraded?.(r.card);
    } catch (e) {
      feedback('invalid');
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`upgrade-gold ${compact ? 'compact' : ''}`}>
      <button type="button" className="btn btn-gold" disabled={busy} onClick={() => run(true)}>
        {busy ? 'Upgrading…' : `Upgrade to Gold${money ? ` · ${money}` : ''}`}
      </button>
      <button type="button" className="link-btn" disabled={busy} onClick={() => run(false)}>Free upgrade</button>
    </div>
  );
}
