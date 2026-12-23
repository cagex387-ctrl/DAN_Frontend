-- The club's list of valid cards.
--
-- A venue prints its cards in advance and knows every QR code it handed to the printer. It uploads
-- that list before the night; from then on a card is accepted at the table or the till only if its
-- code is on the list. A code that is not - a copied QR, a card from another venue, a misread - is
-- refused before it can be seated or loaded with money.
--
-- The list is codes and nothing else. Who holds a card, and what is on it, is still taken at the
-- counter when the card is first used, exactly as before.
--
-- Enforcement is a club setting (listed_cards_only), off by default, so a club that has not
-- uploaded a list works as it always has. The routes check first and say why; the trigger below is
-- the backstop, so no other path - an RPC, a script, a future route - can create an unlisted card
-- while the setting is on. It fires on INSERT only: a card that already exists was valid when it
-- was created, and reopening it on a later night is the same physical card.

CREATE TABLE IF NOT EXISTS public.club_card_list (
  id            BIGSERIAL PRIMARY KEY,
  club_id       UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  card_code     TEXT NOT NULL CHECK (card_code = upper(btrim(card_code)) AND length(card_code) BETWEEN 1 AND 60),
  added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  added_by_name TEXT,
  UNIQUE (club_id, card_code)
);
ALTER TABLE public.club_card_list ENABLE ROW LEVEL SECURITY;   -- server-only, like every club table
REVOKE ALL ON public.club_card_list FROM anon, authenticated;

ALTER TABLE public.club_settings ADD COLUMN IF NOT EXISTS listed_cards_only BOOLEAN NOT NULL DEFAULT FALSE;

CREATE OR REPLACE FUNCTION public.club_settings_for(p_club UUID) RETURNS public.club_settings LANGUAGE plpgsql STABLE AS $$
DECLARE s public.club_settings%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.club_settings WHERE club_id = p_club;
  IF NOT FOUND THEN
    s.club_id := p_club; s.currency := 'INR'; s.low_balance_minor := 50000;
    s.overdraft_limit_minor := 0; s.allow_custom_items := TRUE; s.max_balance_minor := 0;
    s.silver_load_minor := 100000; s.gold_load_minor := 150000; s.listed_cards_only := FALSE;
  END IF;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.club_settings_for(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_settings_for(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.club_cards_listed_check() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.club_settings s WHERE s.club_id = NEW.club_id AND s.listed_cards_only)
     AND NOT EXISTS (SELECT 1 FROM public.club_card_list l
                      WHERE l.club_id = NEW.club_id AND l.card_code = upper(btrim(NEW.card_code))) THEN
    RAISE EXCEPTION 'card_not_listed: card % is not on this club''s card list', NEW.card_code
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS club_cards_listed ON public.club_cards;
CREATE TRIGGER club_cards_listed BEFORE INSERT ON public.club_cards
  FOR EACH ROW EXECUTE FUNCTION public.club_cards_listed_check();
