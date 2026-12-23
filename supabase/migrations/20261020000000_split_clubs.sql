-- Split the club floor away from events.
--
-- A club is a venue that runs night after night: it has tables, cards, a menu and its own staff.
-- An event is a ticketed gate: it has tickets, scanners and a door. Hanging tables off events
-- forced the two together - a waiter was "a waiter on event X", and the floor screen made people
-- choose an event before they could see their own tables.
--
-- After this migration:
--   events       -> tickets, check-in, WhatsApp tickets.    Roles: admin / scanner / distributor
--   clubs        -> tables, cards, menu, orders, bills.     Roles: admin / writer / distributor / waiter / biller
-- Nothing is shared but the user accounts themselves, which belong to neither.
--
-- Existing club data is carried across: a club is created for every event that has tables or cards,
-- named after that event, and the club roles granted on that event become memberships of it.
--
-- Safe to re-run (idempotent).

-- ── Clubs ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.clubs (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  venue      TEXT,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS clubs_name_key ON public.clubs (lower(name));

-- Who works at a club. The same shape as event_members, deliberately: one idea, learned once.
-- There is no "all clubs" role - a master admin already covers every club, and a venue has few.
CREATE TABLE IF NOT EXISTS public.club_members (
  user_id    UUID NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  club_id    UUID NOT NULL REFERENCES public.clubs(id)     ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('admin', 'writer', 'distributor', 'waiter', 'biller')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, club_id, role)
);
CREATE INDEX IF NOT EXISTS club_members_club_idx ON public.club_members (club_id);
ALTER TABLE public.clubs        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_members ENABLE ROW LEVEL SECURITY;

-- ── Add club_id alongside event_id, then move the data over ───────────────
ALTER TABLE public.club_settings   ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;
ALTER TABLE public.club_tables     ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;
ALTER TABLE public.club_cards      ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;
ALTER TABLE public.club_menu_items ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;
ALTER TABLE public.club_orders     ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;
ALTER TABLE public.club_bills      ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;
ALTER TABLE public.club_ledger     ADD COLUMN IF NOT EXISTS club_id UUID REFERENCES public.clubs(id) ON DELETE CASCADE;

-- One club per event that has club data, named after the event. Runs only while the old event_id
-- column is still there, so a second run of this file does nothing.
DO $mig$
DECLARE
  has_event_col BOOLEAN;
  ev RECORD;
  new_club UUID;
BEGIN
  SELECT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'club_tables' AND column_name = 'event_id')
    INTO has_event_col;
  IF NOT has_event_col THEN RETURN; END IF;

  FOR ev IN
    SELECT DISTINCT e.id, e.name, e.venue
    FROM public.events e
    WHERE EXISTS (SELECT 1 FROM public.club_tables     t WHERE t.event_id = e.id)
       OR EXISTS (SELECT 1 FROM public.club_cards      c WHERE c.event_id = e.id)
       OR EXISTS (SELECT 1 FROM public.club_menu_items m WHERE m.event_id = e.id)
       OR EXISTS (SELECT 1 FROM public.club_settings   s WHERE s.event_id = e.id)
  LOOP
    SELECT id INTO new_club FROM public.clubs WHERE lower(name) = lower(ev.name);
    IF new_club IS NULL THEN
      INSERT INTO public.clubs (name, venue, created_by)
        VALUES (ev.name, ev.venue, 'migration from event') RETURNING id INTO new_club;
    END IF;

    UPDATE public.club_settings   SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;
    UPDATE public.club_tables     SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;
    UPDATE public.club_cards      SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;
    UPDATE public.club_menu_items SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;
    UPDATE public.club_orders     SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;
    UPDATE public.club_bills      SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;
    UPDATE public.club_ledger     SET club_id = new_club WHERE event_id = ev.id AND club_id IS NULL;

    -- Club roles held on that event become memberships of the new club. An event admin who ran the
    -- floor keeps running it; a plain event admin with no club role does not become a club admin.
    INSERT INTO public.club_members (user_id, club_id, role)
      SELECT m.user_id, new_club, m.role
      FROM public.event_members m
      WHERE m.event_id = ev.id AND m.role IN ('writer', 'waiter', 'biller')
      ON CONFLICT DO NOTHING;
    INSERT INTO public.club_members (user_id, club_id, role)
      SELECT m.user_id, new_club, 'admin'
      FROM public.event_members m
      WHERE m.event_id = ev.id AND m.role = 'admin'
        AND EXISTS (SELECT 1 FROM public.event_members x
                    WHERE x.user_id = m.user_id AND x.event_id = ev.id
                      AND x.role IN ('writer', 'waiter', 'biller'))
      ON CONFLICT DO NOTHING;

    -- Anyone holding a club role on EVERY event keeps it on this club.
    INSERT INTO public.club_members (user_id, club_id, role)
      SELECT u.id, new_club, r
      FROM public.app_users u, unnest(u.global_roles) r
      WHERE r IN ('writer', 'waiter', 'biller')
      ON CONFLICT DO NOTHING;
  END LOOP;
END $mig$;

-- Any club row left without a club (its event was deleted) has nothing to belong to.
DELETE FROM public.club_ledger     WHERE club_id IS NULL;
DELETE FROM public.club_bills      WHERE club_id IS NULL;
DELETE FROM public.club_orders     WHERE club_id IS NULL;
DELETE FROM public.club_cards      WHERE club_id IS NULL;
DELETE FROM public.club_tables     WHERE club_id IS NULL;
DELETE FROM public.club_menu_items WHERE club_id IS NULL;
DELETE FROM public.club_settings   WHERE club_id IS NULL;

-- ── Drop event_id and re-key everything on club_id ────────────────────────
DROP INDEX IF EXISTS public.club_tables_label_key;
DROP INDEX IF EXISTS public.club_tables_event_idx;
DROP INDEX IF EXISTS public.club_cards_code_key;
DROP INDEX IF EXISTS public.club_cards_event_idx;
DROP INDEX IF EXISTS public.club_menu_name_key;
DROP INDEX IF EXISTS public.club_menu_event_idx;
DROP INDEX IF EXISTS public.club_orders_event_idx;
DROP INDEX IF EXISTS public.club_orders_waiter_idx;
DROP INDEX IF EXISTS public.club_bills_event_idx;
DROP INDEX IF EXISTS public.club_ledger_event_idx;

ALTER TABLE public.club_tables     DROP COLUMN IF EXISTS event_id;
ALTER TABLE public.club_cards      DROP COLUMN IF EXISTS event_id;
ALTER TABLE public.club_menu_items DROP COLUMN IF EXISTS event_id;
ALTER TABLE public.club_orders     DROP COLUMN IF EXISTS event_id;
ALTER TABLE public.club_bills      DROP COLUMN IF EXISTS event_id;
ALTER TABLE public.club_ledger     DROP COLUMN IF EXISTS event_id;

-- club_settings was keyed on event_id: rebuild it on club_id.
ALTER TABLE public.club_settings DROP CONSTRAINT IF EXISTS club_settings_pkey;
ALTER TABLE public.club_settings DROP COLUMN IF EXISTS event_id;
ALTER TABLE public.club_settings ALTER COLUMN club_id SET NOT NULL;
DO $$ BEGIN
  ALTER TABLE public.club_settings ADD CONSTRAINT club_settings_pkey PRIMARY KEY (club_id);
EXCEPTION WHEN duplicate_table OR invalid_table_definition THEN NULL; END $$;

ALTER TABLE public.club_tables     ALTER COLUMN club_id SET NOT NULL;
ALTER TABLE public.club_cards      ALTER COLUMN club_id SET NOT NULL;
ALTER TABLE public.club_menu_items ALTER COLUMN club_id SET NOT NULL;
ALTER TABLE public.club_orders     ALTER COLUMN club_id SET NOT NULL;
ALTER TABLE public.club_bills      ALTER COLUMN club_id SET NOT NULL;
ALTER TABLE public.club_ledger     ALTER COLUMN club_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS club_tables_label_key ON public.club_tables (club_id, lower(label));
CREATE INDEX IF NOT EXISTS club_tables_club_idx  ON public.club_tables (club_id, sort, label);
CREATE UNIQUE INDEX IF NOT EXISTS club_cards_code_key ON public.club_cards (club_id, card_code);
CREATE INDEX IF NOT EXISTS club_cards_club_idx    ON public.club_cards (club_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS club_menu_name_key ON public.club_menu_items (club_id, lower(name));
CREATE INDEX IF NOT EXISTS club_menu_club_idx     ON public.club_menu_items (club_id, active, category, name);
CREATE INDEX IF NOT EXISTS club_orders_club_idx   ON public.club_orders (club_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_orders_waiter_idx ON public.club_orders (club_id, created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS club_bills_club_idx    ON public.club_bills (club_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_ledger_club_idx   ON public.club_ledger (club_id, created_at DESC);

-- ── Events go back to being about the door only ───────────────────────────
-- writer / waiter / biller are no longer event roles. They were only ever granted so the floor
-- could borrow the event permission system; the rows have been copied to club_members above.
DELETE FROM public.event_members WHERE role IN ('writer', 'waiter', 'biller');
UPDATE public.app_users
   SET global_roles = ARRAY(SELECT r FROM unnest(global_roles) r WHERE r IN ('scanner', 'distributor'))
 WHERE global_roles && ARRAY['writer', 'waiter', 'biller']::TEXT[];

ALTER TABLE public.event_members DROP CONSTRAINT IF EXISTS event_members_role_check;
ALTER TABLE public.event_members ADD CONSTRAINT event_members_role_check
  CHECK (role IN ('admin', 'scanner', 'distributor'));
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_global_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_global_roles_check
  CHECK (global_roles <@ ARRAY['scanner', 'distributor']::TEXT[]);

-- `role` / `roles` on app_users stay a display summary across BOTH sides, so a club-only account
-- still shows "Waiter" rather than nothing. They grant nothing on their own.
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check
  CHECK (roles <@ ARRAY['admin', 'scanner', 'distributor', 'writer', 'waiter', 'biller']::TEXT[]);

-- ── Logs ──────────────────────────────────────────────────────────────────
-- A club action belongs to a club, not an event, so it needs its own column to be filtered by.
ALTER TABLE public.audit_logs ADD COLUMN IF NOT EXISTS club_id UUID;
CREATE INDEX IF NOT EXISTS audit_logs_club_idx ON public.audit_logs (club_id, ts DESC) WHERE club_id IS NOT NULL;

-- ═══════════════════════════════════════════════════════════════════════════
--  The functions, re-keyed from p_event to p_club. The money rules are
--  unchanged: lock the card row, check the lien, stay idempotent per request.
-- ═══════════════════════════════════════════════════════════════════════════
DROP FUNCTION IF EXISTS public.club_card_json(UUID);
DROP FUNCTION IF EXISTS public.club_settings_for(UUID);
DROP FUNCTION IF EXISTS public.club_topup(UUID, UUID, BIGINT, TEXT, TEXT, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.club_order_add(UUID, UUID, JSONB, TEXT, BOOLEAN, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.club_order_void(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.club_bill(UUID, UUID, UUID[], TEXT, BOOLEAN, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT);
DROP FUNCTION IF EXISTS public.club_card_close(UUID, UUID, TEXT, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.club_card_adjust(UUID, UUID, BIGINT, TEXT, UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.club_overview(UUID);
DROP FUNCTION IF EXISTS public.club_tables_seed(UUID, JSONB);
DROP FUNCTION IF EXISTS public.club_report(UUID);

-- One card, as the app shows it: identity, table, the four money numbers, and open orders.
CREATE OR REPLACE FUNCTION public.club_card_json(p_card UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'clubId', c.club_id, 'cardCode', c.card_code, 'status', c.status,
    'guestName', c.guest_name, 'guestPhone', c.guest_phone,
    'tableId', c.table_id, 'tableLabel', t.label, 'seats', t.seats, 'zone', t.zone,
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
  FROM public.club_cards c LEFT JOIN public.club_tables t ON t.id = c.table_id
  WHERE c.id = p_card;
$$;
REVOKE ALL ON FUNCTION public.club_card_json(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_json(UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.club_settings_for(p_club UUID) RETURNS public.club_settings LANGUAGE plpgsql STABLE AS $$
DECLARE s public.club_settings%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.club_settings WHERE club_id = p_club;
  IF NOT FOUND THEN
    s.club_id := p_club; s.currency := 'INR'; s.low_balance_minor := 50000;
    s.overdraft_limit_minor := 0; s.allow_custom_items := TRUE;
  END IF;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.club_settings_for(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_settings_for(UUID) TO service_role;

-- ── Top up (writer / distributor / club admin) ────────────────────────────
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
    SELECT * INTO prior FROM public.club_ledger WHERE request_id = p_request;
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

-- ── Assign items to a card (waiter / club admin) ──────────────────────────
-- A line that names a menu item is priced from the menu *here*, so a tampered client cannot choose
-- its own price. The total becomes a lien straight away: the money stays on the card but no longer
-- counts as spendable, so a second waiter cannot promise it to another round.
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
    SELECT * INTO prior FROM public.club_orders WHERE request_id = p_request;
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

-- ── Cancel an order that has not been billed (releases the lien) ──────────
CREATE OR REPLACE FUNCTION public.club_order_void(
  p_club UUID, p_order UUID, p_reason TEXT, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  o public.club_orders%ROWTYPE;
  c public.club_cards%ROWTYPE;
BEGIN
  -- Lock the card first, then read the order: the same lock order as every other money function.
  SELECT cc.* INTO c FROM public.club_cards cc JOIN public.club_orders oo ON oo.card_id = cc.id
    WHERE oo.id = p_order AND oo.club_id = p_club FOR UPDATE OF cc;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT * INTO o FROM public.club_orders WHERE id = p_order FOR UPDATE;
  IF o.status <> 'open' THEN
    RETURN jsonb_build_object('outcome', 'not_open', 'status', o.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_orders SET status = 'void', voided_at = now(),
         voided_by_name = p_actor_name, void_reason = NULLIF(p_reason, '') WHERE id = o.id;
  UPDATE public.club_cards SET held_minor = GREATEST(0, held_minor - o.total_minor) WHERE id = c.id;

  RETURN jsonb_build_object('outcome', 'ok', 'releasedMinor', o.total_minor, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_order_void(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_order_void(UUID, UUID, TEXT, TEXT) TO service_role;

-- ── Bill (biller / club admin) ────────────────────────────────────────────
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
    SELECT * INTO prior FROM public.club_bills WHERE request_id = p_request;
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

-- ── Assign a card to a table (club admin) ─────────────────────────────────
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
    RETURN jsonb_build_object('outcome', 'ok', 'created', true, 'card', public.club_card_json(c.id));
  END IF;

  IF c.table_id IS NOT NULL AND c.table_id <> p_table AND NOT p_force THEN
    RETURN jsonb_build_object('outcome', 'card_taken', 'card', public.club_card_json(c.id));
  END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_cards SET table_id = p_table WHERE id = c.id;
  RETURN jsonb_build_object('outcome', 'ok', 'created', false, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT) TO service_role;

-- ── Close a tab: refund what is left and free the card ────────────────────
CREATE OR REPLACE FUNCTION public.club_card_close(
  p_club UUID, p_card UUID, p_note TEXT, p_request UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  c public.club_cards%ROWTYPE;
  prior public.club_ledger%ROWTYPE;
  v_refund BIGINT;
BEGIN
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_ledger WHERE request_id = p_request;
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

-- ── Correct a balance by hand (club admin only, always logged) ────────────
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
    SELECT * INTO prior FROM public.club_ledger WHERE request_id = p_request;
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

-- ── The floor, in one round trip ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_overview(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tbl AS (
    SELECT t.id, t.label, t.seats, t.zone, t.active, t.sort,
           c.id AS card_id, c.card_code, c.status AS card_status, c.guest_name,
           c.loaded_minor, c.billed_minor, c.held_minor, c.balance_minor, c.available_minor,
           (SELECT count(*) FROM public.club_orders o WHERE o.card_id = c.id AND o.status = 'open') AS open_orders
    FROM public.club_tables t
    LEFT JOIN public.club_cards c ON c.table_id = t.id
    WHERE t.club_id = p_club
  ), s AS (SELECT * FROM public.club_settings_for(p_club))
  SELECT jsonb_build_object(
    'settings', (SELECT jsonb_build_object('currency', s.currency, 'lowBalanceMinor', s.low_balance_minor,
                   'overdraftLimitMinor', s.overdraft_limit_minor, 'allowCustomItems', s.allow_custom_items) FROM s),
    'tables', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'label', label, 'seats', seats, 'zone', zone, 'active', active,
        'cardId', card_id, 'cardCode', card_code, 'cardStatus', card_status, 'guestName', guest_name,
        'loadedMinor', loaded_minor, 'billedMinor', billed_minor, 'heldMinor', held_minor,
        'balanceMinor', balance_minor, 'availableMinor', available_minor, 'openOrders', open_orders
      ) ORDER BY sort, label) FROM tbl), '[]'::jsonb),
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

-- ── Seed a floor plan ─────────────────────────────────────────────────────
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
    IF v_seats NOT IN (2, 4, 6, 8, 10) THEN
      RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Seats must be 2, 4, 6, 8 or 10');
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

-- ── Night report ──────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_report(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'loadedMinor',  (SELECT COALESCE(sum(amount_minor), 0) FROM public.club_ledger WHERE club_id = p_club AND kind = 'topup'),
    'billedMinor',  (SELECT COALESCE(sum(amount_minor), 0) FROM public.club_bills  WHERE club_id = p_club),
    'refundedMinor',(SELECT COALESCE(-sum(amount_minor), 0) FROM public.club_ledger WHERE club_id = p_club AND kind = 'refund'),
    'heldMinor',    (SELECT COALESCE(sum(held_minor), 0) FROM public.club_cards WHERE club_id = p_club),
    'bills',        (SELECT count(*) FROM public.club_bills WHERE club_id = p_club),
    'openOrders',   (SELECT count(*) FROM public.club_orders WHERE club_id = p_club AND status = 'open'),
    'voidOrders',   (SELECT count(*) FROM public.club_orders WHERE club_id = p_club AND status = 'void'),
    'overLimitOrders', (SELECT count(*) FROM public.club_orders WHERE club_id = p_club AND over_limit),
    'cardsOpen',    (SELECT count(*) FROM public.club_cards WHERE club_id = p_club AND status = 'active'),
    -- Each breakdown groups by the real column and only then wraps the row in JSON: grouping by the
    -- jsonb_build_object itself would be grouping by an expression that contains the aggregates.
    'topItems', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', nm, 'qty', q, 'amountMinor', amt)
        ORDER BY q DESC) FROM (
        SELECT i.name AS nm, sum(i.qty) AS q, sum(i.line_minor) AS amt
        FROM public.club_order_items i JOIN public.club_orders o ON o.id = i.order_id
        WHERE o.club_id = p_club AND o.status <> 'void'
        GROUP BY i.name ORDER BY sum(i.qty) DESC LIMIT 20) y), '[]'::jsonb),
    'byWaiter', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', who, 'orders', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(created_by_name, 'Unknown') AS who, count(*) AS n, sum(total_minor) AS amt
        FROM public.club_orders WHERE club_id = p_club AND status <> 'void'
        GROUP BY COALESCE(created_by_name, 'Unknown')) y), '[]'::jsonb),
    'byBiller', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', who, 'bills', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(billed_by_name, 'Unknown') AS who, count(*) AS n, sum(amount_minor) AS amt
        FROM public.club_bills WHERE club_id = p_club
        GROUP BY COALESCE(billed_by_name, 'Unknown')) y), '[]'::jsonb),
    'byTopupMethod', COALESCE((SELECT jsonb_agg(jsonb_build_object('method', how, 'count', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(method, 'unspecified') AS how, count(*) AS n, sum(amount_minor) AS amt
        FROM public.club_ledger WHERE club_id = p_club AND kind = 'topup'
        GROUP BY COALESCE(method, 'unspecified')) y), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.club_report(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_report(UUID) TO service_role;
