-- Club table management: tables, one scannable card per table, a prepaid balance, waiter orders
-- (which put a lien on that balance), billing, and a full money ledger.
--
-- Money is stored as BIGINT *minor units* (paise / cents). Never floats: a night's takings must not
-- drift because 0.1 + 0.2 is not 0.3.
--
-- Every balance change happens inside one of the club_* functions below. Each locks the card row
-- (SELECT ... FOR UPDATE) before it reads the balance, so two phones ordering or billing on the same
-- card at the same moment can never both pass the balance check. Each money call also takes a
-- client-generated request_id: a retry after a lost response returns the first result instead of
-- charging a guest twice.
--
-- Safe to re-run (idempotent).

-- ── New roles ──────────────────────────────────────────────────────────────
-- writer / waiter / biller join admin, scanner and distributor.
--   writer, distributor : top up a card
--   waiter              : assign items to a card (this creates the lien)
--   biller              : bill a card and deduct the balance
-- A per-event admin and the master admin may do all of it.
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check
  CHECK (roles <@ ARRAY['admin', 'scanner', 'distributor', 'writer', 'waiter', 'biller']::TEXT[]);
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_role_check
  CHECK (role IN ('admin', 'scanner', 'distributor', 'writer', 'waiter', 'biller'));
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_global_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_global_roles_check
  CHECK (global_roles <@ ARRAY['scanner', 'distributor', 'writer', 'waiter', 'biller']::TEXT[]);
ALTER TABLE public.event_members DROP CONSTRAINT IF EXISTS event_members_role_check;
ALTER TABLE public.event_members ADD CONSTRAINT event_members_role_check
  CHECK (role IN ('admin', 'scanner', 'distributor', 'writer', 'waiter', 'biller'));

-- ── Per-event club settings ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_settings (
  event_id              UUID PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  currency              TEXT    NOT NULL DEFAULT 'INR',
  -- warn when a card's spendable balance falls below this (0 = never)
  low_balance_minor     BIGINT  NOT NULL DEFAULT 50000 CHECK (low_balance_minor >= 0),
  -- how far past the loaded balance an order / bill may go when someone with authority forces it
  overdraft_limit_minor BIGINT  NOT NULL DEFAULT 0 CHECK (overdraft_limit_minor >= 0),
  -- may a waiter add a line that is not on the menu, with a typed price?
  allow_custom_items    BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Tables on the floor ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_tables (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id   UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  label      TEXT NOT NULL,
  seats      INT  NOT NULL CHECK (seats IN (2, 4, 6, 8, 10)),
  zone       TEXT,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  sort       INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS club_tables_label_key ON public.club_tables (event_id, lower(label));
CREATE INDEX IF NOT EXISTS club_tables_event_idx ON public.club_tables (event_id, sort, label);

-- ── Cards (the barcode that identifies a table) ────────────────────────────
-- loaded / billed / held are running totals kept in step with club_ledger by the functions below.
-- They live on the card row so that locking one row is enough to settle any money question.
CREATE TABLE IF NOT EXISTS public.club_cards (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id      UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  card_code     TEXT NOT NULL,
  table_id      UUID REFERENCES public.club_tables(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked', 'lost', 'closed')),
  guest_name    TEXT,
  guest_phone   TEXT,
  loaded_minor  BIGINT NOT NULL DEFAULT 0 CHECK (loaded_minor >= 0),   -- topped up, over the life of the tab
  billed_minor  BIGINT NOT NULL DEFAULT 0 CHECK (billed_minor >= 0),   -- settled by a biller
  held_minor    BIGINT NOT NULL DEFAULT 0 CHECK (held_minor >= 0),     -- lien: open orders not yet billed
  -- money still on the card, and how much of that is not already promised to an open order
  balance_minor   BIGINT GENERATED ALWAYS AS (loaded_minor - billed_minor) STORED,
  available_minor BIGINT GENERATED ALWAYS AS (loaded_minor - billed_minor - held_minor) STORED,
  opened_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at     TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One code per event (the same convention as tickets), and at most one card per table.
CREATE UNIQUE INDEX IF NOT EXISTS club_cards_code_key  ON public.club_cards (event_id, card_code);
CREATE UNIQUE INDEX IF NOT EXISTS club_cards_table_key ON public.club_cards (table_id) WHERE table_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS club_cards_event_idx ON public.club_cards (event_id, status);

-- ── Menu ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_menu_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  category    TEXT,
  price_minor BIGINT NOT NULL CHECK (price_minor >= 0),
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS club_menu_name_key ON public.club_menu_items (event_id, lower(name));
CREATE INDEX IF NOT EXISTS club_menu_event_idx ON public.club_menu_items (event_id, active, category, name);

-- ── Orders: what a waiter assigned to a card ───────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_orders (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id        UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  card_id         UUID NOT NULL REFERENCES public.club_cards(id) ON DELETE CASCADE,
  table_id        UUID REFERENCES public.club_tables(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed', 'void')),
  total_minor     BIGINT NOT NULL CHECK (total_minor >= 0),
  -- TRUE when the order was let through although it went past the spendable balance
  over_limit      BOOLEAN NOT NULL DEFAULT FALSE,
  note            TEXT,
  request_id      UUID,
  created_by      UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  created_by_name TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  bill_id         UUID,
  billed_at       TIMESTAMPTZ,
  voided_at       TIMESTAMPTZ,
  voided_by_name  TEXT,
  void_reason     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS club_orders_request_key ON public.club_orders (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS club_orders_card_idx  ON public.club_orders (card_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS club_orders_event_idx ON public.club_orders (event_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_orders_waiter_idx ON public.club_orders (event_id, created_by, created_at DESC);

CREATE TABLE IF NOT EXISTS public.club_order_items (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         UUID NOT NULL REFERENCES public.club_orders(id) ON DELETE CASCADE,
  menu_item_id     UUID REFERENCES public.club_menu_items(id) ON DELETE SET NULL,
  name             TEXT NOT NULL,
  qty              INT  NOT NULL CHECK (qty > 0 AND qty <= 999),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor >= 0),
  line_minor       BIGINT NOT NULL CHECK (line_minor >= 0)
);
CREATE INDEX IF NOT EXISTS club_order_items_order_idx ON public.club_order_items (order_id);

-- ── Bills ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_bills (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id       UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  card_id        UUID NOT NULL REFERENCES public.club_cards(id) ON DELETE CASCADE,
  table_id       UUID REFERENCES public.club_tables(id) ON DELETE SET NULL,
  amount_minor   BIGINT NOT NULL CHECK (amount_minor >= 0),
  orders_count   INT NOT NULL DEFAULT 0,
  over_limit     BOOLEAN NOT NULL DEFAULT FALSE,
  note           TEXT,
  request_id     UUID,
  billed_by      UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  billed_by_name TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS club_bills_request_key ON public.club_bills (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS club_bills_card_idx  ON public.club_bills (card_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_bills_event_idx ON public.club_bills (event_id, created_at DESC);

-- ── Ledger: append-only record of every movement of money ──────────────────
-- amount_minor is signed: + puts money on the card (a top-up), - takes it off (a bill or a refund).
CREATE TABLE IF NOT EXISTS public.club_ledger (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id              UUID NOT NULL,
  card_id               UUID NOT NULL REFERENCES public.club_cards(id) ON DELETE CASCADE,
  kind                  TEXT NOT NULL CHECK (kind IN ('topup', 'bill', 'refund', 'adjust')),
  amount_minor          BIGINT NOT NULL,
  balance_after_minor   BIGINT NOT NULL,
  available_after_minor BIGINT NOT NULL,
  order_id              UUID,
  bill_id               UUID,
  method                TEXT,
  note                  TEXT,
  request_id            UUID,
  actor_id              UUID,
  actor_name            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS club_ledger_request_key ON public.club_ledger (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS club_ledger_card_idx  ON public.club_ledger (card_id, id DESC);
CREATE INDEX IF NOT EXISTS club_ledger_event_idx ON public.club_ledger (event_id, created_at DESC);

-- The backend uses the service-role key and bypasses RLS. RLS on with no policy means the public
-- anon key can read none of this.
ALTER TABLE public.club_settings    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_tables      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_cards       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_menu_items  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_bills       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_ledger      ENABLE ROW LEVEL SECURITY;

-- ═══════════════════════════════════════════════════════════════════════════
--  Functions. Everything that moves money is here, so the rules cannot be
--  bypassed by a second client, a retry, or a race between two phones.
-- ═══════════════════════════════════════════════════════════════════════════

-- One card, as the app shows it: identity, table, the four money numbers, and open orders.
CREATE OR REPLACE FUNCTION public.club_card_json(p_card UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'eventId', c.event_id, 'cardCode', c.card_code, 'status', c.status,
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

-- Settings for an event, with the defaults filled in when no row has been saved yet.
CREATE OR REPLACE FUNCTION public.club_settings_for(p_event UUID) RETURNS public.club_settings LANGUAGE plpgsql STABLE AS $$
DECLARE s public.club_settings%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.club_settings WHERE event_id = p_event;
  IF NOT FOUND THEN
    s.event_id := p_event; s.currency := 'INR'; s.low_balance_minor := 50000;
    s.overdraft_limit_minor := 0; s.allow_custom_items := TRUE;
  END IF;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.club_settings_for(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_settings_for(UUID) TO service_role;

-- ── Top up (writer / distributor / admin) ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_topup(
  p_event UUID, p_card UUID, p_amount BIGINT, p_method TEXT, p_note TEXT,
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

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_cards SET loaded_minor = loaded_minor + p_amount WHERE id = c.id RETURNING * INTO c;
  INSERT INTO public.club_ledger (event_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, method, note, request_id, actor_id, actor_name)
    VALUES (p_event, c.id, 'topup', p_amount, c.balance_minor, c.available_minor,
            NULLIF(p_method, ''), NULLIF(p_note, ''), p_request, p_actor, p_actor_name);

  RETURN jsonb_build_object('outcome', 'ok', 'amountMinor', p_amount, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_topup(UUID, UUID, BIGINT, TEXT, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_topup(UUID, UUID, BIGINT, TEXT, TEXT, UUID, UUID, TEXT) TO service_role;

-- ── Assign items to a card (waiter / admin) ────────────────────────────────
-- p_items: [{ "menuItemId": uuid|null, "name": text, "qty": int, "unitPriceMinor": bigint }]
-- A line that names a menu item is priced from the menu *here*, so a tampered client cannot choose
-- its own price. A custom line carries its own price and is only accepted when the event allows it.
--
-- The order total becomes a lien (held_minor) straight away: the money stays on the card but no
-- longer counts as spendable, so a second waiter cannot promise it to another round of drinks.
CREATE OR REPLACE FUNCTION public.club_order_add(
  p_event UUID, p_card UUID, p_items JSONB, p_note TEXT, p_force BOOLEAN,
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

  -- A retry of an order we already recorded: return it instead of charging the guest twice.
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_orders WHERE request_id = p_request;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'orderId', prior.id,
                                'totalMinor', prior.total_minor, 'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  s := public.club_settings_for(p_event);

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  -- Price every line and build the total.
  FOR it IN SELECT jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((it->>'qty')::INT, 0);
    IF v_qty <= 0 OR v_qty > 999 THEN
      RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Each line needs a quantity between 1 and 999');
    END IF;

    IF (it->>'menuItemId') IS NOT NULL THEN
      SELECT * INTO v_menu FROM public.club_menu_items
        WHERE id = (it->>'menuItemId')::UUID AND event_id = p_event AND active;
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

  INSERT INTO public.club_orders (event_id, card_id, table_id, status, total_minor, over_limit, note,
                                  request_id, created_by, created_by_name)
    VALUES (p_event, c.id, c.table_id, 'open', v_total, v_over, NULLIF(p_note, ''), p_request, p_actor, p_actor_name)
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

-- ── Cancel an order that has not been billed (releases the lien) ───────────
CREATE OR REPLACE FUNCTION public.club_order_void(
  p_event UUID, p_order UUID, p_reason TEXT, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  o public.club_orders%ROWTYPE;
  c public.club_cards%ROWTYPE;
BEGIN
  -- Lock the card first, then read the order: the same lock order as every other money function,
  -- so two concurrent calls queue up instead of deadlocking.
  SELECT cc.* INTO c FROM public.club_cards cc JOIN public.club_orders oo ON oo.card_id = cc.id
    WHERE oo.id = p_order AND oo.event_id = p_event FOR UPDATE OF cc;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT * INTO o FROM public.club_orders WHERE id = p_order FOR UPDATE;
  IF o.status <> 'open' THEN
    RETURN jsonb_build_object('outcome', 'not_open', 'status', o.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_orders SET status = 'void', voided_at = now(),
         voided_by_name = p_actor_name, void_reason = NULLIF(p_reason, '') WHERE id = o.id;
  -- GREATEST guards the CHECK: a cancelled order must never push the lien below zero.
  UPDATE public.club_cards SET held_minor = GREATEST(0, held_minor - o.total_minor) WHERE id = c.id;

  RETURN jsonb_build_object('outcome', 'ok', 'releasedMinor', o.total_minor, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_order_void(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_order_void(UUID, UUID, TEXT, TEXT) TO service_role;

-- ── Bill (biller / admin) ──────────────────────────────────────────────────
-- Turns open orders into a bill and takes the money off the card: the lien becomes a real deduction.
-- p_orders NULL = every open order on the card.
CREATE OR REPLACE FUNCTION public.club_bill(
  p_event UUID, p_card UUID, p_orders UUID[], p_note TEXT, p_force BOOLEAN,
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
  -- A retry of a bill we already issued: return it rather than charging the card again.
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_bills WHERE request_id = p_request;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'billId', prior.id,
                                'amountMinor', prior.amount_minor, 'card', public.club_card_json(prior.card_id));
    END IF;
  END IF;

  s := public.club_settings_for(p_event);

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT COALESCE(array_agg(id), '{}'::UUID[]), COALESCE(sum(total_minor), 0), count(*)
    INTO v_ids, v_amount, v_count
    FROM public.club_orders
    WHERE card_id = c.id AND status = 'open' AND (p_orders IS NULL OR id = ANY(p_orders));

  IF v_count = 0 THEN
    RETURN jsonb_build_object('outcome', 'nothing_to_bill', 'card', public.club_card_json(c.id));
  END IF;

  -- The card must actually hold the money. The lien made sure of that at order time, but a forced
  -- over-limit order or a manual adjustment can leave a gap, so check again before taking the money.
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

  INSERT INTO public.club_bills (event_id, card_id, table_id, amount_minor, orders_count, over_limit,
                                 note, request_id, billed_by, billed_by_name)
    VALUES (p_event, c.id, c.table_id, v_amount, v_count, v_over, NULLIF(p_note, ''), p_request, p_actor, p_actor_name)
    RETURNING id INTO v_bill_id;

  UPDATE public.club_orders SET status = 'billed', bill_id = v_bill_id, billed_at = now()
    WHERE id = ANY(v_ids);

  -- The lien turns into a deduction: held falls by the same amount that billed rises.
  UPDATE public.club_cards
     SET billed_minor = billed_minor + v_amount,
         held_minor   = GREATEST(0, held_minor - v_amount)
   WHERE id = c.id RETURNING * INTO c;

  INSERT INTO public.club_ledger (event_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, bill_id, note, request_id, actor_id, actor_name)
    VALUES (p_event, c.id, 'bill', -v_amount, c.balance_minor, c.available_minor,
            v_bill_id, NULLIF(p_note, ''), p_request, p_actor, p_actor_name);

  RETURN jsonb_build_object(
    'outcome', 'ok', 'billId', v_bill_id, 'amountMinor', v_amount, 'ordersCount', v_count,
    'overLimit', v_over, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_bill(UUID, UUID, UUID[], TEXT, BOOLEAN, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_bill(UUID, UUID, UUID[], TEXT, BOOLEAN, UUID, UUID, TEXT) TO service_role;

-- ── Assign a card to a table (admin) ───────────────────────────────────────
-- Registers the barcode if it is new to this event, then binds it to the table. p_force moves a card
-- that is already on another table, and replaces the table's current card when that card is settled.
CREATE OR REPLACE FUNCTION public.club_card_assign(
  p_event UUID, p_table UUID, p_code TEXT, p_force BOOLEAN, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t public.club_tables%ROWTYPE;
  c public.club_cards%ROWTYPE;
  held public.club_cards%ROWTYPE;
BEGIN
  IF p_code IS NULL OR btrim(p_code) = '' THEN
    RETURN jsonb_build_object('outcome', 'invalid', 'message', 'Scan or type a card number');
  END IF;

  SELECT * INTO t FROM public.club_tables WHERE id = p_table AND event_id = p_event;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'no_table'); END IF;

  -- Two rows matter here: the card carrying this barcode, and whatever card the table holds now.
  -- Lock both in one statement, ordered by id, so two admins assigning cards at the same moment
  -- queue up rather than each holding the row the other is waiting for.
  PERFORM 1 FROM public.club_cards
    WHERE event_id = p_event AND (card_code = p_code OR table_id = p_table)
    ORDER BY id FOR UPDATE;

  -- The card whose code this is (may not exist yet).
  SELECT * INTO c FROM public.club_cards WHERE event_id = p_event AND card_code = p_code;

  -- Whatever card the table holds now.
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
    INSERT INTO public.club_cards (event_id, card_code, table_id) VALUES (p_event, p_code, p_table)
      RETURNING * INTO c;
    RETURN jsonb_build_object('outcome', 'ok', 'created', true, 'card', public.club_card_json(c.id));
  END IF;

  IF c.table_id IS NOT NULL AND c.table_id <> p_table THEN
    IF NOT p_force THEN
      RETURN jsonb_build_object('outcome', 'card_taken', 'card', public.club_card_json(c.id));
    END IF;
  END IF;
  IF c.status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'card_inactive', 'status', c.status, 'card', public.club_card_json(c.id));
  END IF;

  UPDATE public.club_cards SET table_id = p_table WHERE id = c.id;
  RETURN jsonb_build_object('outcome', 'ok', 'created', false, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_assign(UUID, UUID, TEXT, BOOLEAN, TEXT) TO service_role;

-- ── Close a tab: refund what is left and free the card (admin) ─────────────
CREATE OR REPLACE FUNCTION public.club_card_close(
  p_event UUID, p_card UUID, p_note TEXT, p_request UUID, p_actor UUID, p_actor_name TEXT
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

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF c.held_minor > 0 THEN
    RETURN jsonb_build_object('outcome', 'has_open_orders', 'heldMinor', c.held_minor,
                              'card', public.club_card_json(c.id));
  END IF;
  -- An overdrawn card must not be closed quietly: zeroing it here would write the shortfall off
  -- with nothing in the ledger saying who absorbed it. An admin records that as a correction first.
  IF c.balance_minor < 0 THEN
    RETURN jsonb_build_object('outcome', 'overdrawn', 'shortfallMinor', -c.balance_minor,
                              'card', public.club_card_json(c.id));
  END IF;

  v_refund := c.balance_minor;
  -- The refund is recorded as a deduction so that loaded - billed lands on zero and the ledger
  -- still adds up: every rupee that went on the card has either been billed or handed back.
  UPDATE public.club_cards
     SET billed_minor = billed_minor + v_refund, status = 'closed', closed_at = now(), table_id = NULL
   WHERE id = c.id RETURNING * INTO c;

  IF v_refund <> 0 THEN
    INSERT INTO public.club_ledger (event_id, card_id, kind, amount_minor, balance_after_minor,
                                    available_after_minor, note, request_id, actor_id, actor_name)
      VALUES (p_event, c.id, 'refund', -v_refund, c.balance_minor, c.available_minor,
              NULLIF(p_note, ''), p_request, p_actor, p_actor_name);
  END IF;

  RETURN jsonb_build_object('outcome', 'ok', 'refundMinor', v_refund, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_close(UUID, UUID, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_close(UUID, UUID, TEXT, UUID, UUID, TEXT) TO service_role;

-- ── Correct a balance by hand (admin only, always logged) ──────────────────
CREATE OR REPLACE FUNCTION public.club_card_adjust(
  p_event UUID, p_card UUID, p_amount BIGINT, p_note TEXT, p_request UUID, p_actor UUID, p_actor_name TEXT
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

  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  -- A positive adjustment adds to what was loaded; a negative one adds to what was billed. Both
  -- columns only ever grow, so the ledger stays a faithful history rather than a mutable balance.
  IF p_amount > 0 THEN
    UPDATE public.club_cards SET loaded_minor = loaded_minor + p_amount WHERE id = c.id RETURNING * INTO c;
  ELSE
    IF c.balance_minor + p_amount < 0 THEN
      RETURN jsonb_build_object('outcome', 'insufficient', 'shortfallMinor', -(c.balance_minor + p_amount),
                                'card', public.club_card_json(c.id));
    END IF;
    UPDATE public.club_cards SET billed_minor = billed_minor - p_amount WHERE id = c.id RETURNING * INTO c;
  END IF;

  INSERT INTO public.club_ledger (event_id, card_id, kind, amount_minor, balance_after_minor,
                                  available_after_minor, note, request_id, actor_id, actor_name)
    VALUES (p_event, c.id, 'adjust', p_amount, c.balance_minor, c.available_minor,
            NULLIF(p_note, ''), p_request, p_actor, p_actor_name);

  RETURN jsonb_build_object('outcome', 'ok', 'amountMinor', p_amount, 'card', public.club_card_json(c.id));
END $$;
REVOKE ALL ON FUNCTION public.club_card_adjust(UUID, UUID, BIGINT, TEXT, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_card_adjust(UUID, UUID, BIGINT, TEXT, UUID, UUID, TEXT) TO service_role;

-- ── The floor, in one round trip ───────────────────────────────────────────
-- 50 tables with their card, balance and lien — what the club screen polls.
CREATE OR REPLACE FUNCTION public.club_overview(p_event UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tbl AS (
    SELECT t.id, t.label, t.seats, t.zone, t.active, t.sort,
           c.id AS card_id, c.card_code, c.status AS card_status, c.guest_name,
           c.loaded_minor, c.billed_minor, c.held_minor, c.balance_minor, c.available_minor,
           (SELECT count(*) FROM public.club_orders o WHERE o.card_id = c.id AND o.status = 'open') AS open_orders
    FROM public.club_tables t
    LEFT JOIN public.club_cards c ON c.table_id = t.id
    WHERE t.event_id = p_event
  ), s AS (SELECT * FROM public.club_settings_for(p_event))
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

-- ── Seed a floor plan ──────────────────────────────────────────────────────
-- p_spec: [{ "seats": 4, "count": 12, "prefix": "T", "zone": "Main" }]
-- Labels continue from the highest number already used with that prefix, so running it twice adds
-- tables rather than colliding with the ones already there.
CREATE OR REPLACE FUNCTION public.club_tables_seed(p_event UUID, p_spec JSONB)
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
      WHERE event_id = p_event AND label ~ ('^' || v_prefix || '[0-9]+$');

    FOR i IN 0 .. v_count - 1 LOOP
      INSERT INTO public.club_tables (event_id, label, seats, zone, sort)
        VALUES (p_event, v_prefix || (v_next + i), v_seats, v_zone, v_next + i)
        ON CONFLICT DO NOTHING;
      -- Count what was really created: a label that already existed is skipped, and reporting it
      -- as created would tell the admin they have tables they do not have.
      IF FOUND THEN v_made := v_made + 1; END IF;
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('outcome', 'ok', 'created', v_made);
END $$;
REVOKE ALL ON FUNCTION public.club_tables_seed(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_tables_seed(UUID, JSONB) TO service_role;

-- ── Night report ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_report(p_event UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'loadedMinor',  (SELECT COALESCE(sum(amount_minor), 0) FROM public.club_ledger WHERE event_id = p_event AND kind = 'topup'),
    'billedMinor',  (SELECT COALESCE(sum(amount_minor), 0) FROM public.club_bills  WHERE event_id = p_event),
    'refundedMinor',(SELECT COALESCE(-sum(amount_minor), 0) FROM public.club_ledger WHERE event_id = p_event AND kind = 'refund'),
    'heldMinor',    (SELECT COALESCE(sum(held_minor), 0) FROM public.club_cards WHERE event_id = p_event),
    'bills',        (SELECT count(*) FROM public.club_bills WHERE event_id = p_event),
    'openOrders',   (SELECT count(*) FROM public.club_orders WHERE event_id = p_event AND status = 'open'),
    'voidOrders',   (SELECT count(*) FROM public.club_orders WHERE event_id = p_event AND status = 'void'),
    'overLimitOrders', (SELECT count(*) FROM public.club_orders WHERE event_id = p_event AND over_limit),
    'cardsOpen',    (SELECT count(*) FROM public.club_cards WHERE event_id = p_event AND status = 'active'),
    'topItems', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', nm, 'qty', q, 'amountMinor', amt)
        ORDER BY q DESC) FROM (
        SELECT i.name AS nm, sum(i.qty) AS q, sum(i.line_minor) AS amt
        FROM public.club_order_items i JOIN public.club_orders o ON o.id = i.order_id
        WHERE o.event_id = p_event AND o.status <> 'void'
        GROUP BY i.name ORDER BY sum(i.qty) DESC LIMIT 20) y), '[]'::jsonb),
    -- Each breakdown groups by the real column and only then wraps the row in JSON: grouping by the
    -- jsonb_build_object itself would be grouping by an expression that contains the aggregates.
    'byWaiter', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', who, 'orders', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(created_by_name, 'Unknown') AS who, count(*) AS n, sum(total_minor) AS amt
        FROM public.club_orders WHERE event_id = p_event AND status <> 'void'
        GROUP BY COALESCE(created_by_name, 'Unknown')) y), '[]'::jsonb),
    'byBiller', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', who, 'bills', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(billed_by_name, 'Unknown') AS who, count(*) AS n, sum(amount_minor) AS amt
        FROM public.club_bills WHERE event_id = p_event
        GROUP BY COALESCE(billed_by_name, 'Unknown')) y), '[]'::jsonb),
    'byTopupMethod', COALESCE((SELECT jsonb_agg(jsonb_build_object('method', how, 'count', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(method, 'unspecified') AS how, count(*) AS n, sum(amount_minor) AS amt
        FROM public.club_ledger WHERE event_id = p_event AND kind = 'topup'
        GROUP BY COALESCE(method, 'unspecified')) y), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.club_report(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_report(UUID) TO service_role;
