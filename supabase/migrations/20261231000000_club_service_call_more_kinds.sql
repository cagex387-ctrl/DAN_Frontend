-- Two more things a table can ask for from the QR on the table: the bill, and a top-up.
--
--   service - a waiter (unchanged)
--   auction - the auction team (unchanged)
--   bill    - "bring us the bill": the floor sees it as a bill request, not a vague "service"
--   topup   - "put money on my card at the table": the till sees it and walks over with the machine
--
-- Each kind is still one open call per table (club_service_call_open_kind), so a table can ask for
-- the bill and a top-up at once, but tapping either one four times is still one call.

ALTER TABLE public.club_service_calls DROP CONSTRAINT IF EXISTS club_service_calls_kind_check;
ALTER TABLE public.club_service_calls ADD CONSTRAINT club_service_calls_kind_check
  CHECK (kind IN ('service', 'auction', 'bill', 'topup'));

CREATE OR REPLACE FUNCTION public.club_service_call(p_token TEXT, p_kind TEXT DEFAULT 'service')
RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t   public.club_tables%ROWTYPE;
  v   public.club_service_calls%ROWTYPE;
  k   TEXT := COALESCE(p_kind, 'service');
BEGIN
  IF k NOT IN ('service', 'auction', 'bill', 'topup') THEN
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
