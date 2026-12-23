-- A table can ask for two different people: a waiter (service) or the auction team (auction help -
-- "how do I bid", "my card will not scan"). Same queue, same one-open-call-per-table rule, but per
-- kind: a table already waiting for a drink can still ask the auctioneer for help, and the auction
-- team's list must not fill with drink orders.
--
-- Backward compatible on purpose: `kind` defaults to 'service' and the function's new argument has
-- the same default, so a backend that predates this keeps working against it unchanged.

ALTER TABLE public.club_service_calls
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'service';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'club_service_calls_kind_check') THEN
    ALTER TABLE public.club_service_calls
      ADD CONSTRAINT club_service_calls_kind_check CHECK (kind IN ('service', 'auction'));
  END IF;
END $$;

-- One open call per table PER KIND.
DROP INDEX IF EXISTS public.club_service_call_open;
CREATE UNIQUE INDEX IF NOT EXISTS club_service_call_open
  ON public.club_service_calls (table_id, kind) WHERE status = 'open';

-- The one-argument version is replaced, not overloaded: two functions that both accept a single
-- text argument would make every call ambiguous.
DROP FUNCTION IF EXISTS public.club_service_call(TEXT);

CREATE OR REPLACE FUNCTION public.club_service_call(p_token TEXT, p_kind TEXT DEFAULT 'service')
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t   public.club_tables%ROWTYPE;
  v   public.club_service_calls%ROWTYPE;
  k   TEXT := COALESCE(p_kind, 'service');
BEGIN
  IF k NOT IN ('service', 'auction') THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Unknown kind of call');
  END IF;

  SELECT * INTO t FROM public.club_tables WHERE bid_token = p_token;
  IF NOT FOUND OR NOT t.active THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  SELECT * INTO v FROM public.club_service_calls
   WHERE table_id = t.id AND kind = k AND status = 'open';
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'ok', 'already', true,
      'call', jsonb_build_object('id', v.id, 'kind', v.kind, 'tableLabel', v.table_label, 'createdAt', v.created_at));
  END IF;

  INSERT INTO public.club_service_calls (club_id, table_id, table_label, kind)
  VALUES (t.club_id, t.id, t.label, k)
  ON CONFLICT (table_id, kind) WHERE status = 'open' DO NOTHING
  RETURNING * INTO v;

  IF v.id IS NULL THEN
    SELECT * INTO v FROM public.club_service_calls WHERE table_id = t.id AND kind = k AND status = 'open';
    RETURN jsonb_build_object('outcome', 'ok', 'already', true,
      'call', jsonb_build_object('id', v.id, 'kind', v.kind, 'tableLabel', v.table_label, 'createdAt', v.created_at));
  END IF;

  RETURN jsonb_build_object('outcome', 'ok', 'already', false, 'clubId', t.club_id,
    'call', jsonb_build_object('id', v.id, 'kind', v.kind, 'tableLabel', v.table_label, 'createdAt', v.created_at));
END;
$$;

REVOKE ALL ON FUNCTION public.club_service_call(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_service_call(TEXT, TEXT) TO service_role;
