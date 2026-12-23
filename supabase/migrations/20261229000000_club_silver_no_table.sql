-- A Silver card never sits at a table.
--
-- Silver cards are for the standing audience at the bar; every table card is Gold. The API refuses
-- a Silver card at every door that seats one (seating, moving, joining tables, turning a seated card
-- Silver) with a message the staff can act on. This constraint is the backstop under all of them, so
-- no future code path - and no hand-edit in the dashboard - can put one at a table.
--
-- No existing row can violate it: the tier column arrived in the previous migration, and no card
-- has been given a Silver tier while seated.
ALTER TABLE public.club_cards DROP CONSTRAINT IF EXISTS club_cards_silver_no_table;
ALTER TABLE public.club_cards ADD CONSTRAINT club_cards_silver_no_table
  CHECK (tier IS DISTINCT FROM 'silver' OR table_id IS NULL);
