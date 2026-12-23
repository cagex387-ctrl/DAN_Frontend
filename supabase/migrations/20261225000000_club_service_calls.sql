-- ─────────────────────────────────────────────────────────────────────────────
-- "Call service" from the table.
--
-- A guest scans the QR on their table and taps one button. The floor is told which table, and a
-- member of staff ticks it off when they have been.
--
-- It is a TABLE and not just a notification on the alert bus, because the bus is in memory: restart
-- the backend, or close the tab the banner appeared in, and a guest is left waiting with no record
-- that they ever asked. A call that can be lost by a refresh is worse than no button at all.
--
-- No card scan is needed to raise one, so a call identifies a TABLE and never a person. That also
-- means the only credential involved is the table's QR token, which is why the route that calls
-- this is rate limited in the shape of the card-scan limiter next to it.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.club_service_calls (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id       UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  table_id      UUID NOT NULL REFERENCES public.club_tables(id) ON DELETE CASCADE,
  -- Denormalised for the same reason the bid rows denormalise theirs: a table renamed next month
  -- must not rewrite the record of who called tonight.
  table_label   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ack', 'done')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  acked_at      TIMESTAMPTZ,
  acked_by      UUID,
  acked_by_name TEXT
);

-- One open call per table, enforced here rather than in the app. A guest who taps four times
-- because nobody has come yet is one call on the floor's screen, not four - and the app cannot
-- race itself into a second row, because the index will not allow one.
CREATE UNIQUE INDEX IF NOT EXISTS club_service_call_open
  ON public.club_service_calls (table_id) WHERE status = 'open';

-- The floor asks "what is outstanding at this club" several times a minute.
CREATE INDEX IF NOT EXISTS club_service_calls_club
  ON public.club_service_calls (club_id, status, created_at DESC);

ALTER TABLE public.club_service_calls ENABLE ROW LEVEL SECURITY;

-- ── Raising one ────────────────────────────────────────────────────────────
-- Takes the table's QR token, not a club and table id: the caller is an anonymous phone and the
-- token is the only thing it holds. Resolving it here keeps the lookup and the insert in one
-- statement, so two taps landing together cannot both decide there is no open call.
CREATE OR REPLACE FUNCTION public.club_service_call(p_token TEXT)
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t   public.club_tables%ROWTYPE;
  v   public.club_service_calls%ROWTYPE;
BEGIN
  SELECT * INTO t FROM public.club_tables WHERE bid_token = p_token;
  IF NOT FOUND OR NOT t.active THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- Already waiting? Say so, and hand back the call they already made rather than a second one.
  SELECT * INTO v FROM public.club_service_calls
   WHERE table_id = t.id AND status = 'open';
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'ok', 'already', true,
      'call', jsonb_build_object('id', v.id, 'tableLabel', v.table_label, 'createdAt', v.created_at));
  END IF;

  INSERT INTO public.club_service_calls (club_id, table_id, table_label)
  VALUES (t.club_id, t.id, t.label)
  -- Belt and braces against two taps in the same millisecond: the partial index is the real rule,
  -- and this turns the collision into the "already waiting" answer instead of an error.
  ON CONFLICT (table_id) WHERE status = 'open' DO NOTHING
  RETURNING * INTO v;

  IF v.id IS NULL THEN
    SELECT * INTO v FROM public.club_service_calls WHERE table_id = t.id AND status = 'open';
    RETURN jsonb_build_object('outcome', 'ok', 'already', true,
      'call', jsonb_build_object('id', v.id, 'tableLabel', v.table_label, 'createdAt', v.created_at));
  END IF;

  RETURN jsonb_build_object('outcome', 'ok', 'already', false, 'clubId', t.club_id,
    'call', jsonb_build_object('id', v.id, 'tableLabel', v.table_label, 'createdAt', v.created_at));
END;
$$;

-- ── Ticking one off ────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_service_ack(
  p_club UUID, p_call UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v public.club_service_calls%ROWTYPE;
BEGIN
  UPDATE public.club_service_calls
     SET status = 'done', acked_at = now(), acked_by = p_actor, acked_by_name = p_actor_name
   WHERE id = p_call AND club_id = p_club AND status = 'open'
  RETURNING * INTO v;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  RETURN jsonb_build_object('outcome', 'ok',
    'call', jsonb_build_object('id', v.id, 'tableLabel', v.table_label, 'ackedByName', v.acked_by_name));
END;
$$;

REVOKE ALL ON FUNCTION public.club_service_call(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_service_ack(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_service_call(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_service_ack(UUID, UUID, UUID, TEXT) TO service_role;
