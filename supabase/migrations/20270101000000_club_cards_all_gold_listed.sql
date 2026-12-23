-- One-time: every card the clubs have already issued becomes Gold, and goes on its club's card list.
--
-- Asked for by the venue on 2026-12-21: "make all the current used cards gold, and show them in the
-- cards list". Two things, both about labels, neither about money:
--
--   1. tier -> 'gold' on every existing card. No top-up is written: a card's tier amount is only
--      loaded on a fresh tab (see issueTier), so changing the label moves nothing. A guest who should
--      pay the Silver-to-Gold difference still goes through the till's Upgrade, which records it.
--   2. every existing card code is added to club_card_list, so the Card list screen shows the whole
--      stock - with whether each card is in use - and switching protection on cannot lock out a card
--      the club already has in circulation.
--
-- Codes starting ZZ are test scratch data from the e2e suites and are left alone.

DO $$
DECLARE
  n_gold   INT;
  n_listed INT;
BEGIN
  UPDATE public.club_cards
     SET tier = 'gold'
   WHERE tier IS DISTINCT FROM 'gold'
     AND upper(card_code) NOT LIKE 'ZZ%';
  GET DIAGNOSTICS n_gold = ROW_COUNT;

  INSERT INTO public.club_card_list (club_id, card_code, added_by_name)
  SELECT DISTINCT c.club_id, upper(btrim(c.card_code)), 'Existing card (imported)'
    FROM public.club_cards c
   WHERE upper(c.card_code) NOT LIKE 'ZZ%'
     AND length(btrim(c.card_code)) BETWEEN 1 AND 60
  ON CONFLICT (club_id, card_code) DO NOTHING;
  GET DIAGNOSTICS n_listed = ROW_COUNT;

  RAISE NOTICE 'club cards made Gold: %, added to the card list: %', n_gold, n_listed;
END $$;
