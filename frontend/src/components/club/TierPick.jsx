import { TIERS } from '../../lib/club';
import { fmtMoney } from '../../lib/money';

/**
 * Silver or Gold, chosen as the card is handed over. The amount beside each is what the card is
 * loaded with on a fresh tab (a club setting); a card that already has money on it only changes colour.
 */
export default function TierPick({ value, onChange, settings, currency = 'INR', label = 'Card' }) {
  const load = { silver: settings?.silverLoadMinor, gold: settings?.goldLoadMinor };
  return (
    <div className="tier-pick" role="radiogroup" aria-label={label}>
      {TIERS.map((t) => (
        <button key={t.id} type="button" role="radio" aria-checked={value === t.id}
          className={`tier-opt tier-${t.id} ${value === t.id ? 'on' : ''}`} onClick={() => onChange(t.id)}>
          <span className="tier-dot" aria-hidden="true" />
          <b>{t.name}</b>
          {load[t.id] != null && <small>{fmtMoney(load[t.id], currency)} loaded</small>}
        </button>
      ))}
    </div>
  );
}
