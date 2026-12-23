-- Silver and Gold cards.
--
-- Every card is one of two tiers, and each tier comes with money already on it: Silver with
-- Rs 1,000 and Gold with Rs 1,500 by default. The two amounts are club settings, changeable at any
-- time from Set-up; a change applies to cards issued from then on, never retroactively.
--
-- The tier is a fact about the card, not a balance: the money itself is an ordinary top-up written
-- to the ledger when the card is issued (method 'tier'), so every rule that guards money - the
-- balance cap, the lien, the statement - applies to it exactly as to cash at the till.
--
-- tier is NULL for cards issued before this existed; nothing about them changes.

ALTER TABLE public.club_cards ADD COLUMN IF NOT EXISTS tier TEXT;
ALTER TABLE public.club_cards DROP CONSTRAINT IF EXISTS club_cards_tier_check;
ALTER TABLE public.club_cards ADD CONSTRAINT club_cards_tier_check CHECK (tier IS NULL OR tier IN ('silver', 'gold'));

ALTER TABLE public.club_settings ADD COLUMN IF NOT EXISTS silver_load_minor BIGINT NOT NULL DEFAULT 100000;
ALTER TABLE public.club_settings ADD COLUMN IF NOT EXISTS gold_load_minor   BIGINT NOT NULL DEFAULT 150000;
ALTER TABLE public.club_settings DROP CONSTRAINT IF EXISTS club_settings_tier_load_check;
ALTER TABLE public.club_settings ADD CONSTRAINT club_settings_tier_load_check
  CHECK (silver_load_minor >= 0 AND gold_load_minor >= 0);

-- The defaults a club with no settings row is described by, now including the two amounts.
CREATE OR REPLACE FUNCTION public.club_settings_for(p_club UUID) RETURNS public.club_settings LANGUAGE plpgsql STABLE AS $$
DECLARE s public.club_settings%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.club_settings WHERE club_id = p_club;
  IF NOT FOUND THEN
    s.club_id := p_club; s.currency := 'INR'; s.low_balance_minor := 50000;
    s.overdraft_limit_minor := 0; s.allow_custom_items := TRUE; s.max_balance_minor := 0;
    s.silver_load_minor := 100000; s.gold_load_minor := 150000;
  END IF;
  RETURN s;
END $$;
REVOKE ALL ON FUNCTION public.club_settings_for(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_settings_for(UUID) TO service_role;

-- The card, the floor and the guest list now say which tier each card is.
CREATE OR REPLACE FUNCTION public.club_card_json(p_card UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'clubId', c.club_id, 'cardCode', c.card_code, 'status', c.status, 'tier', c.tier,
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

CREATE OR REPLACE FUNCTION public.club_overview(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tbl AS (
    SELECT t.id, t.label, t.seats, t.zone, t.active, t.sort
      FROM public.club_tables t
     WHERE t.club_id = p_club AND t.active
  ), seated AS (
    SELECT c.id, c.table_id, c.card_code, c.status, c.guest_name, c.tier,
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
                   'maxBalanceMinor', s.max_balance_minor,
                   'silverLoadMinor', s.silver_load_minor, 'goldLoadMinor', s.gold_load_minor) FROM s),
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
             'id', k.id, 'cardCode', k.card_code, 'cardStatus', k.status, 'guestName', k.guest_name, 'tier', k.tier,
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
        'id', h.id, 'cardCode', h.card_code, 'status', h.status, 'tier', h.tier,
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
