-- Card lifecycle, status enforcement and a balance ceiling.
--
-- Three correctness fixes, all in the money functions:
--
-- 1. A CLOSED CARD WAS DEAD FOREVER. club_card_close leaves status='closed', club_card_assign
--    refused any non-active card, and the unique (club_id, card_code) index meant the barcode could
--    not be registered again. So every tab closed burned one physical card permanently - while the
--    app told the admin the opposite ("the card can be scanned onto a table again"). Assigning a
--    closed card now reopens it for the next guest and resets the tab to zero. That is safe because
--    close already refuses unless held = 0 and balance = 0, so there is no money to lose; the full
--    history stays in club_ledger, keyed by card_id.
--
-- 2. STATUS WAS ENFORCED INCONSISTENTLY. club_bill and club_card_adjust ignored it entirely, so a
--    biller could settle a card reported stolen and an admin could push money onto a closed card -
--    silently giving a closed card a balance again. The rule is now:
--
--      status             topup  order  assign          bill  adjust
--      active             yes    yes    yes             yes   yes
--      blocked / lost     no     no     no              YES   YES
--      closed             no     no     reopens it      no    no
--
--    Billing and correcting stay open on blocked/lost so a tab can still be settled and fixed after
--    the plastic is withdrawn. Everything is shut on closed, because closed means settled and done.
--
-- 3. NO CEILING ON A TOP-UP. Only amount <= 0 was rejected, so a mis-keyed 500000 instead of 5000
--    was accepted and had to be unwound by hand. club_settings gains max_balance_minor (0 = no cap).
--
-- Safe to re-run (idempotent).

ALTER TABLE public.club_settings
  ADD COLUMN IF NOT EXISTS max_balance_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE public.club_settings DROP CONSTRAINT IF EXISTS club_settings_max_balance_check;
ALTER TABLE public.club_settings ADD CONSTRAINT club_settings_max_balance_check
  CHECK (max_balance_minor >= 0);

-- club_settings_for returns the whole row, so the new column needs a default here too.
CREATE OR REPLACE FUNCTION public.club_settings_for(p_club UUID) RETURNS public.club_settings LANGUAGE plpgsql STABLE AS $$
DECLARE s public.club_settings%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.club_settings WHERE club_id = p_club;
  IF NOT FOUND THEN
    s.club_id := p_club; s.currency := 'INR'; s.low_balance_minor := 50000;
    s.overdraft_limit_minor := 0; s.allow_custom_items := TRUE; s.max_balance_minor := 0;
  END IF;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.club_settings_for(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_settings_for(UUID) TO service_role;

-- ── Top up: refuse a closed/blocked/lost card, and refuse going over the cap ──
CREATE OR REPLACE FUNCTION public.club_topup(
  p_club UUID, p_card UUID, p_amount BIGINT, p_method TEXT, p_note TEXT,
  p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  s public.club_settings%ROWTYPE;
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

  s := public.club_settings_for(p_club);

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  -- The ceiling catches the realistic accident: a zero too many at the till.
  IF s.max_balance_minor > 0 AND c.balance_minor + p_amount > s.max_balance_minor THEN
    RETURN jsonb_build_object(
      'outcome', 'over_cap',
      'maxBalanceMinor', s.max_balance_minor,
      'balanceMinor', c.balance_minor,
      'allowedMinor', GREATEST(0, s.max_balance_minor - c.balance_minor),
      'card', public.club_card_json(c.id));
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

-- ── Bill: refuse a CLOSED card (blocked / lost may still be settled) ─────────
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
  -- A withdrawn card (blocked / lost) can still be billed: the drinks were drunk. A closed one
  -- cannot - it has already been settled and refunded, so billing it would charge a finished tab.
  IF c.status = 'closed' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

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

-- ── Correct a balance: refuse a CLOSED card ─────────────────────────────────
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
  -- Correcting a closed card would hand a finished tab a balance again, and the next guest to be
  -- given that plastic would inherit it. A blocked or lost card may still be corrected.
  IF c.status = 'closed' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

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

-- ── Assign a card to a table: a closed card is reopened for the next guest ──
-- Also honours club_tables.active, which until now was written, returned and read by nobody - so a
-- card could be put on a table that had been taken out of service.
CREATE OR REPLACE FUNCTION public.club_card_assign(
  p_club UUID, p_table UUID, p_code TEXT, p_force BOOLEAN, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t public.club_tables%ROWTYPE;
  c public.club_cards%ROWTYPE;
  held public.club_cards%ROWTYPE;
BEGIN
  IF p_code IS NULL OR btrim(p_code) = '' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Scan or type a card number');
  END IF;

  SELECT * INTO t FROM public.club_tables WHERE id = p_table AND club_id = p_club;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'no_table'); END IF;
  IF NOT t.active THEN
    RETURN jsonb_build_object('outcome', 'table_inactive', 'message',
      'That table is out of service. Put it back in service before seating anyone on it.');
  END IF;

  -- Lock both candidate rows in one statement, ordered by id, so two admins assigning cards at the
  -- same moment queue up rather than each holding the row the other waits for.
  PERFORM 1 FROM public.club_cards
    WHERE club_id = p_club AND (card_code = p_code OR table_id = p_table)
    ORDER BY id FOR UPDATE;

  SELECT * INTO c FROM public.club_cards WHERE club_id = p_club AND card_code = p_code;
  SELECT * INTO held FROM public.club_cards WHERE table_id = p_table;
  IF FOUND AND (c.id IS NULL OR held.id <> c.id) THEN
    IF held.held_minor > 0 OR held.balance_minor <> 0 THEN
      RETURN jsonb_build_object('outcome', 'table_busy', 'message',
        'The card on this table still has an open tab. Bill it and refund the balance first.',
        'card', public.club_card_json(held.id));
    END IF;
    IF NOT p_force THEN
      RETURN jsonb_build_object('outcome', 'table_taken', 'card', public.club_card_json(held.id));
    END IF;
    UPDATE public.club_cards SET table_id = NULL WHERE id = held.id;
  END IF;

  IF c.id IS NULL THEN
    INSERT INTO public.club_cards (club_id, card_code, table_id) VALUES (p_club, p_code, p_table)
      RETURNING * INTO c;
    RETURN jsonb_build_object('outcome', 'ok', 'created', true, 'reopened', false,
                              'card', public.club_card_json(c.id));
  END IF;

  IF c.table_id IS NOT NULL AND c.table_id <> p_table AND NOT p_force THEN
    RETURN jsonb_build_object('outcome', 'card_taken', 'card', public.club_card_json(c.id));
  END IF;

  -- The physical card coming back for the next guest. close() guaranteed held = 0 and balance = 0,
  -- so zeroing the tab loses nothing; club_ledger keeps every movement, keyed by this card_id.
  IF c.status = 'closed' THEN
    UPDATE public.club_cards
       SET status = 'active', loaded_minor = 0, billed_minor = 0, held_minor = 0,
           guest_name = NULL, guest_phone = NULL, opened_at = now(), closed_at = NULL,
           table_id = p_table
     WHERE id = c.id RETURNING * INTO c;
    RETURN jsonb_build_object('outcome', 'ok', 'created', false, 'reopened', true,
                              'card', public.club_card_json(c.id));
  END IF;

  -- blocked / lost stay refused: that plastic should not be handed out again.
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_cards SET table_id = p_table WHERE id = c.id;
  RETURN jsonb_build_object('outcome', 'ok', 'created', false, 'reopened', false,
                            'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT) TO service_role;

-- ── The floor: leave out tables that are out of service ─────────────────────
-- `active` was decorative: an out-of-service table still appeared on the floor and still counted
-- toward seats and occupancy. It is now excluded from both, so the numbers describe the real room.
CREATE OR REPLACE FUNCTION public.club_overview(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tbl AS (
    SELECT t.id, t.label, t.seats, t.zone, t.active, t.sort,
           c.id AS card_id, c.card_code, c.status AS card_status, c.guest_name,
           c.loaded_minor, c.billed_minor, c.held_minor, c.balance_minor, c.available_minor,
           (SELECT count(*) FROM public.club_orders o WHERE o.card_id = c.id AND o.status = 'open') AS open_orders
    FROM public.club_tables t
    LEFT JOIN public.club_cards c ON c.table_id = t.id
    WHERE t.club_id = p_club AND t.active
  ), s AS (SELECT * FROM public.club_settings_for(p_club))
  SELECT jsonb_build_object(
    'settings', (SELECT jsonb_build_object('currency', s.currency, 'lowBalanceMinor', s.low_balance_minor,
                   'overdraftLimitMinor', s.overdraft_limit_minor, 'allowCustomItems', s.allow_custom_items,
                   'maxBalanceMinor', s.max_balance_minor) FROM s),
    'tables', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'label', label, 'seats', seats, 'zone', zone, 'active', active,
        'cardId', card_id, 'cardCode', card_code, 'cardStatus', card_status, 'guestName', guest_name,
        'loadedMinor', loaded_minor, 'billedMinor', billed_minor, 'heldMinor', held_minor,
        'balanceMinor', balance_minor, 'availableMinor', available_minor, 'openOrders', open_orders
      ) ORDER BY sort, label) FROM tbl), '[]'::jsonb),
    -- These are all "right now", not "tonight": loaded/billed are each open card's running totals,
    -- so they describe the tabs currently on the floor. A per-night figure needs the session work.
    'totals', (SELECT jsonb_build_object(
        'tables',       count(*),
        'seats',        COALESCE(sum(seats), 0),
        'occupied',     count(*) FILTER (WHERE card_id IS NOT NULL),
        'seatsOccupied',COALESCE(sum(seats) FILTER (WHERE card_id IS NOT NULL), 0),
        'loadedMinor',  COALESCE(sum(loaded_minor), 0),
        'billedMinor',  COALESCE(sum(billed_minor), 0),
        'heldMinor',    COALESCE(sum(held_minor), 0),
        'balanceMinor', COALESCE(sum(balance_minor), 0),
        'lowCards',     count(*) FILTER (WHERE card_id IS NOT NULL AND available_minor
                          < (SELECT low_balance_minor FROM s) AND (SELECT low_balance_minor FROM s) > 0),
        'negativeCards',count(*) FILTER (WHERE card_id IS NOT NULL AND available_minor < 0)
      ) FROM tbl)
  );
$$;
REVOKE ALL ON FUNCTION public.club_overview(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_overview(UUID) TO service_role;
