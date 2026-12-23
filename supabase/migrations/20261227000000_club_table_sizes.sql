-- Tables are 2-seat or 4-seat as standard, and a table for any party size (1 to 50) can be made on
-- the night. Until now the database only allowed 2, 4, 6, 8 or 10.
--
-- The club decided on 2 and 4 only: every existing 6, 8 and 10-seat table becomes a 4-seat table.
-- Nothing is deleted - cards, orders and bills tied to those tables keep their table. A guest past
-- the 4th seat on a converted table shows as "standing", exactly as on any full table.

ALTER TABLE public.club_tables DROP CONSTRAINT IF EXISTS club_tables_seats_check;
UPDATE public.club_tables SET seats = 4 WHERE seats IN (6, 8, 10);
ALTER TABLE public.club_tables
  ADD CONSTRAINT club_tables_seats_check CHECK (seats BETWEEN 1 AND 50);

-- The bulk layout takes any size in the same range.
CREATE OR REPLACE FUNCTION public.club_tables_seed(p_club UUID, p_spec JSONB)
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  g JSONB;
  v_seats INT;
  v_count INT;
  v_prefix TEXT;
  v_zone TEXT;
  v_next INT;
  v_made INT := 0;
  i INT;
BEGIN
  IF p_spec IS NULL OR jsonb_typeof(p_spec) <> 'array' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Nothing to create');
  END IF;

  FOR g IN SELECT jsonb_array_elements(p_spec) LOOP
    v_seats  := COALESCE((g->>'seats')::INT, 0);
    v_count  := COALESCE((g->>'count')::INT, 0);
    -- The prefix goes into a regex below, so keep it to letters, digits and a dash.
    v_prefix := COALESCE(NULLIF(regexp_replace(btrim(COALESCE(g->>'prefix', '')), '[^A-Za-z0-9-]', '', 'g'), ''), 'T');
    v_zone   := NULLIF(btrim(COALESCE(g->>'zone', '')), '');
    IF v_seats < 1 OR v_seats > 50 THEN
      RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Seats must be between 1 and 50');
    END IF;
    CONTINUE WHEN v_count <= 0;
    IF v_count > 200 THEN
      RETURN jsonb_build_object('outcome', 'invalid', 'message', 'At most 200 tables in one go');
    END IF;

    SELECT COALESCE(max(substring(label from '([0-9]+)$')::INT), 0) + 1 INTO v_next
      FROM public.club_tables
      WHERE club_id = p_club AND label ~ ('^' || v_prefix || '[0-9]+$');

    FOR i IN 0 .. v_count - 1 LOOP
      INSERT INTO public.club_tables (club_id, label, seats, zone, sort)
        VALUES (p_club, v_prefix || (v_next + i), v_seats, v_zone, v_next + i)
        ON CONFLICT DO NOTHING;
      IF FOUND THEN v_made := v_made + 1; END IF;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('outcome', 'ok', 'created', v_made);
END $$;
REVOKE ALL ON FUNCTION public.club_tables_seed(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_tables_seed(UUID, JSONB) TO service_role;
