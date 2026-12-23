-- Scope the idempotency lookups to the club.
--
-- Every money function accepts a client-generated request_id and, on seeing one it has already
-- applied, returns that first result instead of charging a guest twice. The lookup matched on
-- request_id alone, across the whole table - so a caller at one club who presented a request_id
-- used at another would be handed that other club's card back in the response.
--
-- A request_id is a UUID and not guessable, so this was not a practical way in, but it was a real
-- hole in the wall between clubs and the fix is one clause per function. It also removes a
-- correctness trap: the same request_id used at two clubs now resolves per club instead of
-- whichever row happened to be written first.
--
-- The function bodies are otherwise unchanged from 20261020000000_split_clubs.sql.
-- Safe to re-run (idempotent).

CREATE OR REPLACE FUNCTION public.club_topup(
  p_club UUID, p_card UUID, p_amount BIGINT, p_method TEXT, p_note TEXT,
  p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  prior public.club_ledger%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Top-up amount must be more than zero');
  END IF;

  -- A retry of a top-up we already applied: report the first result again instead of doubling it.
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_ledger WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'amountMinor', prior.amount_minor,
                                'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_cards SET loaded_minor = loaded_minor + p_amount WHERE id = c.id RETURNING * INTO c;
  INSERT INTO public.club_ledger (club_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, method, note, request_id, actor_id, actor_name)
    VALUES (p_club, c.id, 'topup', p_amount, c.balance_minor, c.available_minor,
            NULLIF(p_method, ''), NULLIF(p_note, ''), p_request, p_actor, p_actor_name);

  RETURN jsonb_build_object('outcome', 'ok', 'amountMinor', p_amount, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_topup(UUID, UUID, BIGINT, TEXT, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_topup(UUID, UUID, BIGINT, TEXT, TEXT, UUID, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.club_order_add(
  p_club UUID, p_card UUID, p_items JSONB, p_note TEXT, p_force BOOLEAN,
  p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  s public.club_settings%ROWTYPE;
  prior public.club_orders%ROWTYPE;
  it JSONB;
  v_menu public.club_menu_items%ROWTYPE;
  v_menu_id UUID;
  v_name TEXT;
  v_qty INT;
  v_unit BIGINT;
  v_total BIGINT := 0;
  v_over BOOLEAN := FALSE;
  v_order_id UUID;
  lines JSONB := '[]'::jsonb;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Add at least one item');
  END IF;
  IF jsonb_array_length(p_items) > 100 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'At most 100 lines in one order');
  END IF;

  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_orders WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'orderId', prior.id,
                                'totalMinor', prior.total_minor, 'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  s := public.club_settings_for(p_club);

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  FOR it IN SELECT jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((it->>'qty')::INT, 0);
    IF v_qty <= 0 OR v_qty > 999 THEN
      RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Each line needs a quantity between 1 and 999');
    END IF;

    IF (it->>'menuItemId') IS NOT NULL THEN
      SELECT * INTO v_menu FROM public.club_menu_items
        WHERE id = (it->>'menuItemId')::UUID AND club_id = p_club AND active;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('outcome', 'invalid', 'message', 'An item on this order is no longer on the menu');
      END IF;
      v_menu_id := v_menu.id;
      v_name := v_menu.name;
      v_unit := v_menu.price_minor;         -- always the menu price, never the client's
    ELSE
      IF NOT s.allow_custom_items THEN
        RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Only items from the menu may be added');
      END IF;
      v_name := NULLIF(btrim(COALESCE(it->>'name', '')), '');
      v_unit := COALESCE((it->>'unitPriceMinor')::BIGINT, -1);
      IF v_name IS NULL OR v_unit < 0 THEN
        RETURN jsonb_build_object('outcome', 'invalid', 'message', 'A custom line needs a name and a price');
      END IF;
      v_menu_id := NULL;
    END IF;

    v_total := v_total + (v_unit * v_qty);
    lines := lines || jsonb_build_object('menuItemId', v_menu_id,
                                         'name', left(v_name, 120), 'qty', v_qty, 'unit', v_unit);
  END LOOP;

  -- The lien check: can this card still cover what the waiter is about to serve?
  IF v_total > c.available_minor THEN
    v_over := TRUE;
    IF NOT p_force OR v_total > c.available_minor + s.overdraft_limit_minor THEN
      RETURN jsonb_build_object(
        'outcome', 'insufficient',
        'totalMinor', v_total,
        'shortfallMinor', v_total - c.available_minor,
        'overdraftLimitMinor', s.overdraft_limit_minor,
        'card', public.club_card_json(c.id));
    END IF;
  END IF;

  INSERT INTO public.club_orders (club_id, card_id, table_id, status, total_minor, over_limit, note,
                                  request_id, created_by, created_by_name)
    VALUES (p_club, c.id, c.table_id, 'open', v_total, v_over, NULLIF(p_note, ''), p_request, p_actor, p_actor_name)
    RETURNING id INTO v_order_id;

  INSERT INTO public.club_order_items (order_id, menu_item_id, name, qty, unit_price_minor, line_minor)
    SELECT v_order_id,
           NULLIF(l->>'menuItemId', '')::UUID,
           l->>'name',
           (l->>'qty')::INT,
           (l->>'unit')::BIGINT,
           (l->>'unit')::BIGINT * (l->>'qty')::INT
    FROM jsonb_array_elements(lines) l;

  UPDATE public.club_cards SET held_minor = held_minor + v_total WHERE id = c.id RETURNING * INTO c;

  RETURN jsonb_build_object(
    'outcome', 'ok', 'orderId', v_order_id, 'totalMinor', v_total, 'overLimit', v_over,
    'lowBalance', s.low_balance_minor > 0 AND c.available_minor < s.low_balance_minor,
    'lowBalanceMinor', s.low_balance_minor,
    'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_order_add(UUID, UUID, JSONB, TEXT, BOOLEAN, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_order_add(UUID, UUID, JSONB, TEXT, BOOLEAN, UUID, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.club_bill(
  p_club UUID, p_card UUID, p_orders UUID[], p_note TEXT, p_force BOOLEAN,
  p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  s public.club_settings%ROWTYPE;
  prior public.club_bills%ROWTYPE;
  v_ids UUID[];
  v_amount BIGINT := 0;
  v_count INT := 0;
  v_bill_id UUID;
  v_over BOOLEAN := FALSE;
BEGIN
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_bills WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'billId', prior.id,
                                'amountMinor', prior.amount_minor, 'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  s := public.club_settings_for(p_club);

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT COALESCE(array_agg(id), '{}'::UUID[]), COALESCE(sum(total_minor), 0), count(*)
    INTO v_ids, v_amount, v_count
    FROM public.club_orders
    WHERE card_id = c.id AND status = 'open' AND (p_orders IS NULL OR id = ANY(p_orders));

  IF v_count = 0 THEN
    RETURN jsonb_build_object('outcome', 'nothing_to_bill', 'card', public.club_card_json(c.id));
  END IF;

  IF v_amount > c.balance_minor THEN
    v_over := TRUE;
    IF NOT p_force OR v_amount > c.balance_minor + s.overdraft_limit_minor THEN
      RETURN jsonb_build_object(
        'outcome', 'insufficient', 'amountMinor', v_amount,
        'shortfallMinor', v_amount - c.balance_minor,
        'overdraftLimitMinor', s.overdraft_limit_minor,
        'card', public.club_card_json(c.id));
    END IF;
  END IF;

  INSERT INTO public.club_bills (club_id, card_id, table_id, amount_minor, orders_count, over_limit,
                                 note, request_id, billed_by, billed_by_name)
    VALUES (p_club, c.id, c.table_id, v_amount, v_count, v_over, NULLIF(p_note, ''), p_request, p_actor, p_actor_name)
    RETURNING id INTO v_bill_id;

  UPDATE public.club_orders SET status = 'billed', bill_id = v_bill_id, billed_at = now()
    WHERE id = ANY(v_ids);

  -- The lien turns into a deduction: held falls by the same amount that billed rises.
  UPDATE public.club_cards
     SET billed_minor = billed_minor + v_amount,
         held_minor   = GREATEST(0, held_minor - v_amount)
   WHERE id = c.id RETURNING * INTO c;

  INSERT INTO public.club_ledger (club_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, bill_id, note, request_id, actor_id, actor_name)
    VALUES (p_club, c.id, 'bill', -v_amount, c.balance_minor, c.available_minor,
            v_bill_id, NULLIF(p_note, ''), p_request, p_actor, p_actor_name);

  RETURN jsonb_build_object(
    'outcome', 'ok', 'billId', v_bill_id, 'amountMinor', v_amount, 'ordersCount', v_count,
    'overLimit', v_over, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_bill(UUID, UUID, UUID[], TEXT, BOOLEAN, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_bill(UUID, UUID, UUID[], TEXT, BOOLEAN, UUID, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.club_card_close(
  p_club UUID, p_card UUID, p_note TEXT, p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  prior public.club_ledger%ROWTYPE;
  v_refund BIGINT;
BEGIN
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_ledger WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'refundMinor', -prior.amount_minor,
                                'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.held_minor > 0 THEN
    RETURN jsonb_build_object('outcome', 'has_open_orders', 'heldMinor', c.held_minor,
                              'card', public.club_card_json(c.id));
  END IF;
  -- An overdrawn card must not be closed quietly: zeroing it would write the shortfall off with
  -- nothing in the ledger saying who absorbed it.
  IF c.balance_minor < 0 THEN
    RETURN jsonb_build_object('outcome', 'overdrawn', 'shortfallMinor', -c.balance_minor,
                              'card', public.club_card_json(c.id));
  END IF;

  v_refund := c.balance_minor;
  UPDATE public.club_cards
     SET billed_minor = billed_minor + v_refund, status = 'closed', closed_at = now(), table_id = NULL
   WHERE id = c.id RETURNING * INTO c;

  IF v_refund <> 0 THEN
    INSERT INTO public.club_ledger (club_id, card_id, kind, amount_minor, balance_after_minor,
                                    available_after_minor, note, request_id, actor_id, actor_name)
      VALUES (p_club, c.id, 'refund', -v_refund, c.balance_minor, c.available_minor,
              NULLIF(p_note, ''), p_request, p_actor, p_actor_name);
  END IF;

  RETURN jsonb_build_object('outcome', 'ok', 'refundMinor', v_refund, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_close(UUID, UUID, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_close(UUID, UUID, TEXT, UUID, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.club_card_adjust(
  p_club UUID, p_card UUID, p_amount BIGINT, p_note TEXT, p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  prior public.club_ledger%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount = 0 THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Enter an amount to add or remove');
  END IF;
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_ledger WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  IF p_amount > 0 THEN
    UPDATE public.club_cards SET loaded_minor = loaded_minor + p_amount WHERE id = c.id RETURNING * INTO c;
  ELSE
    IF c.balance_minor + p_amount < 0 THEN
      RETURN jsonb_build_object('outcome', 'insufficient', 'shortfallMinor', -(c.balance_minor + p_amount),
                                'card', public.club_card_json(c.id));
    END IF;
    UPDATE public.club_cards SET billed_minor = billed_minor - p_amount WHERE id = c.id RETURNING * INTO c;
  END IF;

  INSERT INTO public.club_ledger (club_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, note, request_id, actor_id, actor_name)
    VALUES (p_club, c.id, 'adjust', p_amount, c.balance_minor, c.available_minor,
            NULLIF(p_note, ''), p_request, p_actor, p_actor_name);

  RETURN jsonb_build_object('outcome', 'ok', 'amountMinor', p_amount, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_adjust(UUID, UUID, BIGINT, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_adjust(UUID, UUID, BIGINT, TEXT, UUID, UUID, TEXT) TO service_role;
