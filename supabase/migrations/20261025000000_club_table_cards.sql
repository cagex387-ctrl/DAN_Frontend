-- Many cards per table, clubbed billing, and a read-only club role.
--
-- WHY THIS EXISTS
--
-- The floor was built on one card per table, enforced by a unique index on club_cards.table_id
-- (20261019000000_club_tables.sql:84). The venue works the other way round: every guest carries
-- their own prepaid card, and all the cards at a table are clubbed together. A four-seat table may
-- hold two cards or six - more people than seats is normal when some of them are standing - and the
-- standing ones have to be visible as such.
--
-- The money stays personal: a round still goes onto one person's card, and that card's own balance
-- still gates it. What becomes shared is SETTLING. The biller works on the table, sees every card on
-- it, and decides how much comes off each. That split is recorded in club_bill_allocations, and one
-- club_ledger row is written per card per bill, so each guest's own statement stays honest.
--
-- WHAT WOULD HAVE BROKEN SILENTLY
--
-- club_overview joined club_cards onto club_tables expecting at most one match, then counted
-- `count(*) AS tables` and `sum(seats)` over the result. The moment a table held two cards the floor
-- would have reported twice the tables and twice the seats, getting worse with every card added. It
-- is restructured below so tables and cards are aggregated separately.
--
-- Safe to re-run: every statement is IF EXISTS / IF NOT EXISTS / CREATE OR REPLACE.

-- ── 1. A table may hold several cards ──────────────────────────────────────
-- The unique index was the whole constraint. A plain partial index keeps the floor query fast.
DROP INDEX IF EXISTS public.club_cards_table_key;
CREATE INDEX IF NOT EXISTS club_cards_table_idx ON public.club_cards (table_id) WHERE table_id IS NOT NULL;

-- When a card was put on its table. This is what orders "standing": whoever arrived first gets the
-- seat. Without it the order would be by id, which is arbitrary and would reshuffle who is standing.
ALTER TABLE public.club_cards ADD COLUMN IF NOT EXISTS seated_at TIMESTAMPTZ;
UPDATE public.club_cards SET seated_at = COALESCE(opened_at, created_at)
 WHERE table_id IS NOT NULL AND seated_at IS NULL;

-- Kept in step by a trigger rather than by each function that moves a card. club_card_assign,
-- club_card_close, the admin PATCH and a forced move all write table_id; one trigger covers them
-- all, so there is no path that can leave seated_at describing a table the card is no longer on.
CREATE OR REPLACE FUNCTION public.club_cards_seated_at() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- Two branches, not one OR: on an INSERT the OLD record is unassigned, and plpgsql does not
  -- promise to short-circuit, so touching OLD.table_id in the same expression can raise.
  IF TG_OP = 'INSERT' THEN
    NEW.seated_at := CASE WHEN NEW.table_id IS NULL THEN NULL ELSE now() END;
  ELSIF NEW.table_id IS DISTINCT FROM OLD.table_id THEN
    NEW.seated_at := CASE WHEN NEW.table_id IS NULL THEN NULL ELSE now() END;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS club_cards_seated ON public.club_cards;
CREATE TRIGGER club_cards_seated BEFORE INSERT OR UPDATE OF table_id ON public.club_cards
  FOR EACH ROW EXECUTE FUNCTION public.club_cards_seated_at();

-- ── 2. How much came off each card ─────────────────────────────────────────
-- One row per card per bill. Written by BOTH club_bill (one card) and club_bill_table (several), so
-- a card's bill history has exactly one shape to read.
CREATE TABLE IF NOT EXISTS public.club_bill_allocations (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_id      UUID NOT NULL REFERENCES public.club_bills(id) ON DELETE CASCADE,
  card_id      UUID NOT NULL REFERENCES public.club_cards(id) ON DELETE CASCADE,
  -- >= 0, not > 0: a bill for a comped round is a real bill for zero, and a card's history should
  -- still show it. A card that pays NOTHING on a clubbed bill is simply left out of the split.
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS club_bill_alloc_key ON public.club_bill_allocations (bill_id, card_id);
CREATE INDEX IF NOT EXISTS club_bill_alloc_card_idx ON public.club_bill_allocations (card_id, created_at DESC);
ALTER TABLE public.club_bill_allocations ENABLE ROW LEVEL SECURITY;

-- Backfill, so history reads uniformly from day one: every bill already written is a one-card bill.
INSERT INTO public.club_bill_allocations (bill_id, card_id, amount_minor, created_at)
SELECT b.id, b.card_id, b.amount_minor, b.created_at
  FROM public.club_bills b
 WHERE b.card_id IS NOT NULL AND b.amount_minor > 0
   AND NOT EXISTS (SELECT 1 FROM public.club_bill_allocations a WHERE a.bill_id = b.id)
ON CONFLICT (bill_id, card_id) DO NOTHING;

-- A table bill belongs to no single card: the allocations say who paid. table_id anchors it instead.
ALTER TABLE public.club_bills ALTER COLUMN card_id DROP NOT NULL;
ALTER TABLE public.club_bills DROP CONSTRAINT IF EXISTS club_bills_anchor_check;
ALTER TABLE public.club_bills ADD CONSTRAINT club_bills_anchor_check
  CHECK (card_id IS NOT NULL OR table_id IS NOT NULL);

-- One bill writes one ledger row PER CARD now, so request_id can no longer be unique on its own.
-- Per (request_id, card_id) still gives every single-card function - topup, adjust, close - exactly
-- the idempotency it had, because each of those writes one row for one card. club_bill_table's own
-- replay guard is club_bills.request_id, which stays unique.
DROP INDEX IF EXISTS public.club_ledger_request_key;
CREATE UNIQUE INDEX IF NOT EXISTS club_ledger_request_card_key
  ON public.club_ledger (request_id, card_id) WHERE request_id IS NOT NULL;

-- ── 3. The read-only club role ─────────────────────────────────────────────
-- `viewer` sees every table, card, order, bill and report at its clubs and writes nothing. It exists
-- for transparency: an owner or an accountant should be able to check the floor without being handed
-- a power they will never use. The three CHECKs are extended the way 20261024 extended them.
ALTER TABLE public.club_members DROP CONSTRAINT IF EXISTS club_members_role_check;
ALTER TABLE public.club_members ADD CONSTRAINT club_members_role_check
  CHECK (role IN ('admin', 'till', 'waiter', 'biller', 'viewer'));

-- app_users.roles / .role span BOTH worlds and grant nothing on their own (see 20261020); they are
-- widened only so a viewer-only account reads "Viewer" instead of nothing in a list of people.
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check
  CHECK (roles <@ ARRAY['admin', 'scanner', 'distributor', 'till', 'waiter', 'biller', 'viewer']::TEXT[]);
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_role_check
  CHECK (role IN ('admin', 'scanner', 'distributor', 'till', 'waiter', 'biller', 'viewer'));

-- ── 4. One card, as the app shows it ───────────────────────────────────────
-- Adds seatNo / standing / tableCards, so a card sheet opened from anywhere can say "standing at
-- table 12" without a second round trip. Standing is derived, never stored: it stays correct as
-- cards come and go, with no column to keep in step.
CREATE OR REPLACE FUNCTION public.club_card_json(p_card UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'clubId', c.club_id, 'cardCode', c.card_code, 'status', c.status,
    'guestName', c.guest_name, 'guestPhone', c.guest_phone,
    'tableId', c.table_id, 'tableLabel', t.label, 'seats', t.seats, 'zone', t.zone,
    'seatedAt', c.seated_at,
    'seatNo', seat.n,
    'standing', (seat.n IS NOT NULL AND t.seats IS NOT NULL AND seat.n > t.seats),
    'tableCards', COALESCE((SELECT count(*) FROM public.club_cards k WHERE k.table_id = c.table_id), 0),
    'loadedMinor', c.loaded_minor, 'billedMinor', c.billed_minor, 'heldMinor', c.held_minor,
    'balanceMinor', c.balance_minor, 'availableMinor', c.available_minor,
    'openedAt', c.opened_at, 'closedAt', c.closed_at,
    'openOrders', COALESCE((
      SELECT jsonb_agg(x.j ORDER BY x.at DESC) FROM (
        SELECT ord.created_at AS at, jsonb_build_object(
          'id', ord.id, 'totalMinor', ord.total_minor, 'createdAt', ord.created_at,
          'createdByName', ord.created_by_name, 'overLimit', ord.over_limit, 'note', ord.note,
          'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', i.name, 'qty', i.qty,
                              'unitPriceMinor', i.unit_price_minor, 'lineMinor', i.line_minor))
                             FROM public.club_order_items i WHERE i.order_id = ord.id), '[]'::jsonb)) AS j
        FROM public.club_orders ord WHERE ord.card_id = c.id AND ord.status = 'open') x), '[]'::jsonb)
  )
  FROM public.club_cards c
  LEFT JOIN public.club_tables t ON t.id = c.table_id
  LEFT JOIN LATERAL (
    SELECT row_number() OVER (ORDER BY k.seated_at NULLS LAST, k.id) AS n, k.id
      FROM public.club_cards k WHERE k.table_id = c.table_id
  ) seat ON seat.id = c.id
  WHERE c.id = p_card;
$$;
REVOKE ALL ON FUNCTION public.club_card_json(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_json(UUID) TO service_role;

-- ── 5. Seating a card ──────────────────────────────────────────────────────
-- The table_busy / table_taken branches are gone: a second card on a table is now the ordinary case,
-- not a collision to resolve. Everything else is unchanged - a card already on a DIFFERENT table
-- still needs force to move, a closed card is still reset and reused, blocked / lost are still
-- refused, and an out-of-service table still takes nobody.
CREATE OR REPLACE FUNCTION public.club_card_assign(
  p_club UUID, p_table UUID, p_code TEXT, p_force BOOLEAN, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t public.club_tables%ROWTYPE;
  c public.club_cards%ROWTYPE;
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

  -- Lock the one row this can touch, so two people scanning the same card queue up.
  PERFORM 1 FROM public.club_cards WHERE club_id = p_club AND card_code = p_code FOR UPDATE;
  SELECT * INTO c FROM public.club_cards WHERE club_id = p_club AND card_code = p_code;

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

-- ── 6. Taking one card off a table without closing it ──────────────────────
-- With one card per table, seating the next card displaced the old one and closing cleared it, so
-- there was never a need for this. With several cards there is: a guest leaves, their friends stay.
CREATE OR REPLACE FUNCTION public.club_card_unseat(
  p_club UUID, p_card UUID, p_force BOOLEAN, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE c public.club_cards%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.table_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'ok', 'card', public.club_card_json(c.id));
  END IF;
  -- An unbilled round would otherwise walk away from the table it was served at.
  IF c.held_minor > 0 AND NOT p_force THEN
    RETURN jsonb_build_object('outcome', 'has_open_orders', 'heldMinor', c.held_minor,
                              'card', public.club_card_json(c.id));
  END IF;
  UPDATE public.club_cards SET table_id = NULL WHERE id = c.id;
  RETURN jsonb_build_object('outcome', 'ok', 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_unseat(UUID, UUID, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_unseat(UUID, UUID, BOOLEAN, TEXT) TO service_role;

-- ── 7. Billing one card ────────────────────────────────────────────────────
-- Unchanged except that it now also writes its allocation row, so every bill - one card or a whole
-- table - is read back the same way. Still the right call for a guest who leaves early.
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

  INSERT INTO public.club_bill_allocations (bill_id, card_id, amount_minor)
    VALUES (v_bill_id, c.id, v_amount);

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

-- ── 8. Billing a whole table ───────────────────────────────────────────────
-- Every open order on every card at the table is settled in one bill, and p_allocs says how much
-- comes off each card. The biller's screen pre-fills an equal split; they can move any amount to any
-- card before confirming, so one guest can cover the table or four can share it.
--
-- The arithmetic that makes this safe: the allocations must sum to EXACTLY the orders being billed.
-- Each card then releases the lien on its OWN orders (held falls by what it ordered) and takes the
-- charge it was ALLOCATED (billed rises by that). The two need not match per card - that is the whole
-- point of a clubbed bill - but because they match in total, the table nets out to the penny.
--
--   p_allocs: [{ "cardId": "...", "amountMinor": 7500 }, ...]
CREATE OR REPLACE FUNCTION public.club_bill_table(
  p_club UUID, p_table UUID, p_allocs JSONB, p_note TEXT, p_force BOOLEAN,
  p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t public.club_tables%ROWTYPE;
  s public.club_settings%ROWTYPE;
  c public.club_cards%ROWTYPE;
  prior public.club_bills%ROWTYPE;
  rec RECORD;
  v_allocs JSONB;
  v_alloc_total BIGINT := 0;
  v_ids UUID[];
  v_amount BIGINT := 0;
  v_count INT := 0;
  v_bill_id UUID;
  v_over BOOLEAN := FALSE;
  v_hard BOOLEAN := FALSE;
  v_short JSONB := '[]'::jsonb;
BEGIN
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_bills WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'billId', prior.id,
                                'amountMinor', prior.amount_minor, 'tableId', prior.table_id);
    END IF;
  END IF;

  SELECT * INTO t FROM public.club_tables WHERE id = p_table AND club_id = p_club;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'no_table'); END IF;
  s := public.club_settings_for(p_club);

  -- Lock every card at the table, lowest id first, so two billers queue up rather than deadlock.
  PERFORM 1 FROM public.club_cards WHERE club_id = p_club AND table_id = p_table ORDER BY id FOR UPDATE;

  -- What is actually being settled: every open order on every card at this table.
  SELECT COALESCE(array_agg(o.id), '{}'::UUID[]), COALESCE(sum(o.total_minor), 0), count(*)
    INTO v_ids, v_amount, v_count
    FROM public.club_orders o
    JOIN public.club_cards k ON k.id = o.card_id
   WHERE k.table_id = p_table AND k.club_id = p_club AND o.status = 'open';

  IF v_count = 0 THEN
    RETURN jsonb_build_object('outcome', 'nothing_to_bill', 'tableId', p_table);
  END IF;

  -- Normalise what the biller sent: fold duplicates, drop zeros, keep it as one canonical list that
  -- the validation, the charge and the ledger all read, so they cannot drift apart.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('cardId', q.card_id, 'amountMinor', q.amt)), '[]'::jsonb)
    INTO v_allocs
    FROM (SELECT (a->>'cardId')::UUID AS card_id, sum((a->>'amountMinor')::BIGINT) AS amt
            FROM jsonb_array_elements(COALESCE(p_allocs, '[]'::jsonb)) a
           GROUP BY 1) q
   WHERE q.amt <> 0;

  SELECT COALESCE(sum((a->>'amountMinor')::BIGINT), 0) INTO v_alloc_total
    FROM jsonb_array_elements(v_allocs) a;

  IF v_alloc_total <> v_amount THEN
    RETURN jsonb_build_object('outcome', 'mismatch', 'amountMinor', v_amount,
      'allocatedMinor', v_alloc_total, 'differenceMinor', v_amount - v_alloc_total,
      'message', 'The amounts taken off the cards must add up to the table total.');
  END IF;

  FOR rec IN SELECT (a->>'cardId')::UUID AS card_id, (a->>'amountMinor')::BIGINT AS amt
               FROM jsonb_array_elements(v_allocs) a LOOP
    IF rec.amt < 0 THEN
      RETURN jsonb_build_object('outcome', 'invalid',
        'message', 'A card cannot be charged a negative amount. Record a correction instead.');
    END IF;

    SELECT * INTO c FROM public.club_cards WHERE id = rec.card_id AND club_id = p_club;
    IF NOT FOUND OR c.table_id IS DISTINCT FROM p_table THEN
      RETURN jsonb_build_object('outcome', 'not_on_table', 'cardId', rec.card_id,
        'message', 'One of those cards is no longer at this table. Reload the table and try again.');
    END IF;
    IF c.status = 'closed' THEN
      RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status,
                                'card', public.club_card_json(c.id));
    END IF;

    IF rec.amt > c.balance_minor THEN
      v_over := TRUE;
      v_short := v_short || jsonb_build_object('cardId', c.id, 'cardCode', c.card_code,
        'guestName', c.guest_name, 'amountMinor', rec.amt, 'balanceMinor', c.balance_minor,
        'shortfallMinor', rec.amt - c.balance_minor);
      IF rec.amt > c.balance_minor + s.overdraft_limit_minor THEN v_hard := TRUE; END IF;
    END IF;
  END LOOP;

  IF v_over AND (NOT p_force OR v_hard) THEN
    RETURN jsonb_build_object('outcome', 'insufficient', 'amountMinor', v_amount,
      'overdraftLimitMinor', s.overdraft_limit_minor, 'shortfalls', v_short,
      'shortfallMinor', (SELECT COALESCE(sum((x->>'shortfallMinor')::BIGINT), 0)
                           FROM jsonb_array_elements(v_short) x));
  END IF;

  -- card_id is NULL: a table bill belongs to no single card, and the allocations say who paid.
  INSERT INTO public.club_bills (club_id, card_id, table_id, amount_minor, orders_count, over_limit,
                                 note, request_id, billed_by, billed_by_name)
    VALUES (p_club, NULL, p_table, v_amount, v_count, v_over, NULLIF(p_note, ''), p_request, p_actor, p_actor_name)
    RETURNING id INTO v_bill_id;

  INSERT INTO public.club_bill_allocations (bill_id, card_id, amount_minor)
  SELECT v_bill_id, (a->>'cardId')::UUID, (a->>'amountMinor')::BIGINT
    FROM jsonb_array_elements(v_allocs) a;

  UPDATE public.club_orders SET status = 'billed', bill_id = v_bill_id, billed_at = now()
    WHERE id = ANY(v_ids);

  -- Each card releases the lien on what IT ordered and takes what it was ALLOCATED. A card that
  -- ordered nothing but pays appears only in the allocation arm; a card that ordered but pays
  -- nothing appears only in the lien arm. Both must be touched, hence the union.
  UPDATE public.club_cards c2
     SET held_minor   = GREATEST(0, c2.held_minor - COALESCE(m.own, 0)),
         billed_minor = c2.billed_minor + COALESCE(m.alloc, 0)
    FROM (
      SELECT z.card_id, sum(z.own) AS own, sum(z.alloc) AS alloc FROM (
        SELECT o.card_id, sum(o.total_minor) AS own, 0::BIGINT AS alloc
          FROM public.club_orders o WHERE o.id = ANY(v_ids) GROUP BY o.card_id
        UNION ALL
        SELECT (a->>'cardId')::UUID, 0::BIGINT, (a->>'amountMinor')::BIGINT
          FROM jsonb_array_elements(v_allocs) a
      ) z GROUP BY z.card_id
    ) m
   WHERE c2.id = m.card_id;

  -- One ledger row per card: this is what keeps each guest's own statement honest when the bill was
  -- settled jointly. balance_after is read back AFTER the update above, so it is the real figure.
  INSERT INTO public.club_ledger (club_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, bill_id, note, request_id, actor_id, actor_name)
  SELECT p_club, k.id, 'bill', -(a->>'amountMinor')::BIGINT, k.balance_minor, k.available_minor,
         v_bill_id, NULLIF(p_note, ''), p_request, p_actor, p_actor_name
    FROM jsonb_array_elements(v_allocs) a
    JOIN public.club_cards k ON k.id = (a->>'cardId')::UUID;

  RETURN jsonb_build_object(
    'outcome', 'ok', 'billId', v_bill_id, 'amountMinor', v_amount, 'ordersCount', v_count,
    'overLimit', v_over, 'tableId', p_table, 'tableLabel', t.label,
    'cards', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'cardId', k.id, 'cardCode', k.card_code, 'guestName', k.guest_name,
        'amountMinor', (a->>'amountMinor')::BIGINT,
        'balanceMinor', k.balance_minor, 'availableMinor', k.available_minor)
      ORDER BY k.seated_at NULLS LAST, k.id)
      FROM jsonb_array_elements(v_allocs) a
      JOIN public.club_cards k ON k.id = (a->>'cardId')::UUID), '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public.club_bill_table(UUID, UUID, JSONB, TEXT, BOOLEAN, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_bill_table(UUID, UUID, JSONB, TEXT, BOOLEAN, UUID, UUID, TEXT) TO service_role;

-- ── 9. The floor ───────────────────────────────────────────────────────────
-- Restructured for several cards per table. The old version joined cards onto tables and then
-- counted the joined rows, so `tables` and `seats` multiplied by the number of cards; `occupied`
-- over-counted the same way. Tables and cards are now aggregated from separate CTEs: anything about
-- the ROOM comes from tbl, anything about MONEY comes from crd.
CREATE OR REPLACE FUNCTION public.club_overview(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tbl AS (
    SELECT t.id, t.label, t.seats, t.zone, t.active, t.sort
      FROM public.club_tables t
     WHERE t.club_id = p_club AND t.active
  ), seated AS (
    SELECT c.id, c.table_id, c.card_code, c.status, c.guest_name,
           c.loaded_minor, c.billed_minor, c.held_minor, c.balance_minor, c.available_minor,
           c.seated_at, t.seats AS table_seats,
           row_number() OVER (PARTITION BY c.table_id ORDER BY c.seated_at NULLS LAST, c.id) AS seat_no
      FROM public.club_cards c
      JOIN tbl t ON t.id = c.table_id
  ), crd AS (
    SELECT k.*, (k.seat_no > k.table_seats) AS standing,
           (SELECT count(*) FROM public.club_orders o WHERE o.card_id = k.id AND o.status = 'open') AS open_orders,
           -- What is actually open against this card, in money. The biller's split is checked
           -- against the sum of these, so the screen must be able to read the same figure the
           -- database will enforce - held_minor is NOT it (an over-limit bill can floor it at 0).
           (SELECT COALESCE(sum(o.total_minor), 0) FROM public.club_orders o
             WHERE o.card_id = k.id AND o.status = 'open') AS open_minor
      FROM seated k
  ), s AS (SELECT * FROM public.club_settings_for(p_club)),
  -- The open night, read only: a poll of the floor must never open a session as a side effect.
  cur AS (
    SELECT * FROM public.club_sessions
     WHERE club_id = p_club AND status = 'open' AND business_date = public.club_business_date(p_club)
  )
  SELECT jsonb_build_object(
    'settings', (SELECT jsonb_build_object('currency', s.currency, 'lowBalanceMinor', s.low_balance_minor,
                   'overdraftLimitMinor', s.overdraft_limit_minor, 'allowCustomItems', s.allow_custom_items,
                   'maxBalanceMinor', s.max_balance_minor) FROM s),
    'session', (SELECT jsonb_build_object('id', id, 'businessDate', business_date, 'seq', seq,
                  'status', status, 'openedAt', opened_at, 'openedByName', opened_by_name) FROM cur),
    'businessDate', public.club_business_date(p_club),
    'tonight', jsonb_build_object(
      'loadedMinor',   (SELECT COALESCE(sum(l.amount_minor), 0) FROM public.club_ledger l, cur
                         WHERE l.session_id = cur.id AND l.kind = 'topup'),
      'billedMinor',   (SELECT COALESCE(sum(b.amount_minor), 0) FROM public.club_bills b, cur
                         WHERE b.session_id = cur.id),
      'refundedMinor', (SELECT COALESCE(-sum(l.amount_minor), 0) FROM public.club_ledger l, cur
                         WHERE l.session_id = cur.id AND l.kind = 'refund'),
      'bills',         (SELECT count(*) FROM public.club_bills b, cur WHERE b.session_id = cur.id),
      'tabsOpened',    (SELECT count(*) FROM public.club_cards k
                         WHERE k.club_id = p_club
                           AND public.club_business_date_at(k.club_id, k.opened_at) = public.club_business_date(p_club))),
    'tables', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', t.id, 'label', t.label, 'seats', t.seats, 'zone', t.zone, 'active', t.active,
        -- Every card at the table, seated ones first then the standing ones.
        'cards', COALESCE((SELECT jsonb_agg(jsonb_build_object(
             'id', k.id, 'cardCode', k.card_code, 'cardStatus', k.status, 'guestName', k.guest_name,
             'loadedMinor', k.loaded_minor, 'billedMinor', k.billed_minor, 'heldMinor', k.held_minor,
             'balanceMinor', k.balance_minor, 'availableMinor', k.available_minor,
             'openOrders', k.open_orders, 'openMinor', k.open_minor,
             'seatNo', k.seat_no, 'standing', k.standing
           ) ORDER BY k.seat_no) FROM crd k WHERE k.table_id = t.id), '[]'::jsonb),
        -- The table's own figures, so a tile can be drawn without summing the array client-side.
        'cardCount',    (SELECT count(*) FROM crd k WHERE k.table_id = t.id),
        'standing',     (SELECT count(*) FROM crd k WHERE k.table_id = t.id AND k.standing),
        'openOrders',   (SELECT COALESCE(sum(k.open_orders), 0) FROM crd k WHERE k.table_id = t.id),
        -- The number a biller settles: every open order at the table, summed.
        'openMinor',    (SELECT COALESCE(sum(k.open_minor), 0) FROM crd k WHERE k.table_id = t.id),
        'loadedMinor',  (SELECT COALESCE(sum(k.loaded_minor), 0) FROM crd k WHERE k.table_id = t.id),
        'billedMinor',  (SELECT COALESCE(sum(k.billed_minor), 0) FROM crd k WHERE k.table_id = t.id),
        'heldMinor',    (SELECT COALESCE(sum(k.held_minor), 0) FROM crd k WHERE k.table_id = t.id),
        'balanceMinor', (SELECT COALESCE(sum(k.balance_minor), 0) FROM crd k WHERE k.table_id = t.id),
        'availableMinor',(SELECT COALESCE(sum(k.available_minor), 0) FROM crd k WHERE k.table_id = t.id),
        'lowCards',     (SELECT count(*) FROM crd k WHERE k.table_id = t.id
                           AND k.available_minor < (SELECT low_balance_minor FROM s)
                           AND (SELECT low_balance_minor FROM s) > 0),
        'negativeCards',(SELECT count(*) FROM crd k WHERE k.table_id = t.id AND k.available_minor < 0)
      ) ORDER BY t.sort, t.label) FROM tbl t), '[]'::jsonb),
    'totals', jsonb_build_object(
      -- The room: one row per table, so these cannot be multiplied by the cards on it.
      'tables',        (SELECT count(*) FROM tbl),
      'seats',         (SELECT COALESCE(sum(seats), 0) FROM tbl),
      'occupied',      (SELECT count(*) FROM tbl t WHERE EXISTS (SELECT 1 FROM crd k WHERE k.table_id = t.id)),
      'seatsOccupied', (SELECT COALESCE(sum(t.seats), 0) FROM tbl t WHERE EXISTS (SELECT 1 FROM crd k WHERE k.table_id = t.id)),
      -- The money: one row per card.
      'cards',         (SELECT count(*) FROM crd),
      'standing',      (SELECT count(*) FROM crd WHERE standing),
      'loadedMinor',   (SELECT COALESCE(sum(loaded_minor), 0) FROM crd),
      'billedMinor',   (SELECT COALESCE(sum(billed_minor), 0) FROM crd),
      'heldMinor',     (SELECT COALESCE(sum(held_minor), 0) FROM crd),
      'openMinor',     (SELECT COALESCE(sum(open_minor), 0) FROM crd),
      'balanceMinor',  (SELECT COALESCE(sum(balance_minor), 0) FROM crd),
      'lowCards',      (SELECT count(*) FROM crd WHERE available_minor < (SELECT low_balance_minor FROM s)
                          AND (SELECT low_balance_minor FROM s) > 0),
      'negativeCards', (SELECT count(*) FROM crd WHERE available_minor < 0))
  );
$$;
REVOKE ALL ON FUNCTION public.club_overview(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_overview(UUID) TO service_role;

-- ── 10. The guest list ─────────────────────────────────────────────────────
-- Every card the club has issued, as a flat list: who holds it, their phone number, which table they
-- are on, whether they are standing, and their own four money figures. The floor view answers "what
-- is happening at table 12"; this answers "where is Mr Vishwakarma and what does he owe".
--
-- It is an RPC rather than a view-plus-filters in the route for one reason: `standing` is a window
-- function over the cards at a table, and computing it in a second place is how the two places drift
-- apart. club_overview and this read the identical rule.
--
--   p_q      - matches card code, guest name, guest phone or table label
--   p_status - 'active' | 'blocked' | 'lost' | 'closed', or NULL for all
--   p_seated - TRUE: only cards on a table. FALSE: only cards off one. NULL: both.
CREATE OR REPLACE FUNCTION public.club_guests(
  p_club UUID, p_q TEXT, p_status TEXT, p_seated BOOLEAN, p_limit INT, p_offset INT
) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH ranked AS (
    SELECT c.*, t.label AS table_label, t.seats AS table_seats, t.zone AS table_zone,
           CASE WHEN c.table_id IS NULL THEN NULL ELSE
             row_number() OVER (PARTITION BY c.table_id ORDER BY c.seated_at NULLS LAST, c.id) END AS seat_no
      FROM public.club_cards c
      LEFT JOIN public.club_tables t ON t.id = c.table_id
     WHERE c.club_id = p_club
  ), hit AS (
    SELECT r.*, (r.seat_no IS NOT NULL AND r.seat_no > r.table_seats) AS standing,
           (SELECT count(*) FROM public.club_orders o WHERE o.card_id = r.id AND o.status = 'open') AS open_orders,
           (SELECT max(l.created_at) FROM public.club_ledger l WHERE l.card_id = r.id) AS last_movement
      FROM ranked r
     WHERE (p_status IS NULL OR r.status = p_status)
       AND (p_seated IS NULL OR (p_seated AND r.table_id IS NOT NULL) OR (NOT p_seated AND r.table_id IS NULL))
       AND (p_q IS NULL OR btrim(p_q) = '' OR
            r.card_code ILIKE '%' || btrim(p_q) || '%' OR
            COALESCE(r.guest_name, '') ILIKE '%' || btrim(p_q) || '%' OR
            COALESCE(r.guest_phone, '') ILIKE '%' || btrim(p_q) || '%' OR
            COALESCE(r.table_label, '') ILIKE '%' || btrim(p_q) || '%')
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM hit),
    -- Over everything the filter matched, not just the page being shown, so the header does not
    -- change meaning when the reader scrolls.
    'totals', (SELECT jsonb_build_object(
        'cards',         count(*),
        'seated',        count(*) FILTER (WHERE table_id IS NOT NULL),
        'standing',      count(*) FILTER (WHERE standing),
        'loadedMinor',   COALESCE(sum(loaded_minor), 0),
        'billedMinor',   COALESCE(sum(billed_minor), 0),
        'heldMinor',     COALESCE(sum(held_minor), 0),
        'balanceMinor',  COALESCE(sum(balance_minor), 0)) FROM hit),
    'guests', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', h.id, 'cardCode', h.card_code, 'status', h.status,
        'guestName', h.guest_name, 'guestPhone', h.guest_phone,
        'tableId', h.table_id, 'tableLabel', h.table_label, 'seats', h.table_seats,
        'zone', h.table_zone, 'seatNo', h.seat_no, 'standing', h.standing,
        'loadedMinor', h.loaded_minor, 'billedMinor', h.billed_minor, 'heldMinor', h.held_minor,
        'balanceMinor', h.balance_minor, 'availableMinor', h.available_minor,
        'openOrders', h.open_orders, 'openedAt', h.opened_at, 'closedAt', h.closed_at,
        'seatedAt', h.seated_at, 'lastMovementAt', h.last_movement
      -- Whoever is still on a table first, then by most recent activity: the people a reader is
      -- looking for on a busy night are the ones in the room.
      ) ORDER BY (h.table_id IS NULL), h.table_label NULLS LAST, h.seat_no NULLS LAST,
                 h.last_movement DESC NULLS LAST, h.opened_at DESC)
      FROM (SELECT * FROM hit
             ORDER BY (table_id IS NULL), table_label NULLS LAST, seat_no NULLS LAST,
                      last_movement DESC NULLS LAST, opened_at DESC
             LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 500))
            OFFSET GREATEST(0, COALESCE(p_offset, 0))) h), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.club_guests(UUID, TEXT, TEXT, BOOLEAN, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_guests(UUID, TEXT, TEXT, BOOLEAN, INT, INT) TO service_role;

-- A guest is looked up by name or phone far more often than by card code, and on a busy night the
-- list is read while someone waits at the counter.
CREATE INDEX IF NOT EXISTS club_cards_guest_idx ON public.club_cards (club_id, guest_name);
CREATE INDEX IF NOT EXISTS club_cards_phone_idx ON public.club_cards (club_id, guest_phone) WHERE guest_phone IS NOT NULL;
