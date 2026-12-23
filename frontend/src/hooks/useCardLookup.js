import { useCallback } from 'react';
import { useDialog } from './useDialog';
import { useToast } from '../contexts/toastContext';
import { club } from '../lib/club';
import { feedback } from '../lib/feedback';

/**
 * Scan a card code -> the card, or null.
 *
 * A code the club has never seen is usually a silver card for the standing audience: they never sit
 * at a table, so nobody ever seated (and so registered) it. Whoever may put money on cards is offered
 * to register it there and then as a bar card; everyone else is told it is not registered.
 */
export function useCardLookup(clubId, { canRegister = false, tier = 'silver' } = {}) {
  const toast = useToast();
  const dialog = useDialog();
  return useCallback(async (code) => {
    try {
      return (await club.byCode(clubId, code)).card;
    } catch (e) {
      if (e.status !== 404) { feedback('invalid'); toast.error(e.message); return null; }
      if (!canRegister) {
        feedback('invalid');
        toast.error(`Card ${code} is not registered at this club`);
        return null;
      }
      const ok = await dialog.confirm({
        title: `Card ${code} is new`,
        message: `Register it as a ${tier === 'gold' ? 'Gold' : 'Silver'} bar card? It is loaded with the ${tier === 'gold' ? 'Gold' : 'Silver'} amount and sits at no table — for the standing audience. The bar serves and bills it from the floor screen.`,
        confirmLabel: `Register ${tier === 'gold' ? 'Gold' : 'Silver'} card`,
      });
      if (!ok) return null;
      try {
        const r = await club.registerCard(clubId, { cardCode: code, tier });
        toast.ok(`Card ${r.card.cardCode} registered as a ${tier === 'gold' ? 'Gold' : 'Silver'} bar card`);
        return r.card;
      } catch (err) {
        feedback('invalid');
        toast.error(err.message);
        return null;
      }
    }
  }, [clubId, canRegister, tier, dialog, toast]);
}
