-- Nightly sessions: give the club a trading day, so "tonight" can mean something.
--
-- WHY THIS EXISTS
--
-- Every club number was all-time. club_report summed the ledger from the day the club was created;
-- the floor KPIs summed whatever cards happened to be sitting on a table, which *fell* as tabs
-- closed. Phase 1 relabelled them honestly ("On the cards now", "Settled on open tabs") rather than
-- guess, because a truthful "tonight" needs a trading day and a club does not have one for free:
--
--   * A club's night crosses midnight. A night that opens 21:00 Friday and ends 04:00 Saturday is
--     ONE night, and the takings belong to Friday. A calendar date gets this wrong every single
--     night. So the business date is the local date shifted back by `day_cutover_hour` (default 6):
--     anything before 06:00 local still belongs to the day before.
--   * The venue is in one timezone and the server is in UTC. `clubs.timezone` settles that.
--
-- WHAT A SESSION IS
--
-- A row in club_sessions: one trading night, with a business date, an opened_at, and - once the
-- admin closes it - a FROZEN z-report. Every movement of money is tagged with the session it
-- happened in, by a trigger, so:
--
--   * closing a night freezes it. A correction made two days later lands in the session that is
--     open then, and does not silently rewrite a night the manager already signed off.
--   * the z-report is a snapshot, not a query. It cannot drift.
--
-- Sessions OPEN THEMSELVES on the first movement of money, and a club admin may also open one by
-- hand before service. That matters: a session that had to be opened manually would mean that the
-- one night someone forgot, every top-up on the floor would fail. Nothing on the floor can depend
-- on an act of admin.
--
-- Only closing is manual, because only a human can say the night is over.
--
-- HOW THE TAGGING IS DONE
--
-- A BEFORE INSERT trigger on club_ledger, club_orders and club_bills, NOT a change to the twelve
-- money functions. Those functions hold `FOR UPDATE` on a card and are the most load-bearing code
-- in the app; the last time they were edited wholesale, a transcription slip cost a production
-- push. A trigger also catches every other insert path - the seeds, the tests, a hand fix through
-- the REST API - which hand-edited functions would not.
--
-- Safe to re-run (idempotent).

-- ── The trading day: where the club is, and when its night rolls over ─────────
ALTER TABLE public.clubs
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';
ALTER TABLE public.clubs
  ADD COLUMN IF NOT EXISTS day_cutover_hour INT NOT NULL DEFAULT 6;

-- The timezone name itself cannot be CHECKed (pg_timezone_names is not immutable), so the route
-- validates it against the IANA list before it is written. The length bound is all SQL can give.
ALTER TABLE public.clubs DROP CONSTRAINT IF EXISTS clubs_timezone_check;
ALTER TABLE public.clubs ADD CONSTRAINT clubs_timezone_check
  CHECK (length(timezone) BETWEEN 1 AND 64);
ALTER TABLE public.clubs DROP CONSTRAINT IF EXISTS clubs_cutover_check;
ALTER TABLE public.clubs ADD CONSTRAINT clubs_cutover_check
  CHECK (day_cutover_hour BETWEEN 0 AND 23);

COMMENT ON COLUMN public.clubs.timezone IS
  'IANA name of the venue''s own timezone. The business date is computed in it, not in UTC.';
COMMENT ON COLUMN public.clubs.day_cutover_hour IS
  'Local hour at which one trading night becomes the next. 6 = anything before 06:00 belongs to the previous night.';

-- ── Sessions ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_sessions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id        UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  -- The night this belongs to, in the club's own timezone, shifted by day_cutover_hour.
  business_date  DATE NOT NULL,
  -- Normally 1. A second session on the same date happens when a night is closed and then more
  -- money moves - a late correction, or service that restarted. The first z-report stays frozen.
  seq            INT  NOT NULL DEFAULT 1 CHECK (seq > 0),
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opened_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_by      UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  opened_by_name TEXT,
  closed_at      TIMESTAMPTZ,
  closed_by      UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  closed_by_name TEXT,
  note           TEXT,
  -- The z-report as it stood the moment the night was closed. Frozen on purpose: recomputing it
  -- later would quietly follow any correction made afterwards.
  report         JSONB,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS club_sessions_date_key ON public.club_sessions (club_id, business_date, seq);
-- At most one night open per business date. Not one per club: a club that never closes Friday must
-- still be able to trade on Saturday, and Friday then shows up unclosed for the manager to settle.
CREATE UNIQUE INDEX IF NOT EXISTS club_sessions_open_key
  ON public.club_sessions (club_id, business_date) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS club_sessions_club_idx ON public.club_sessions (club_id, business_date DESC);
ALTER TABLE public.club_sessions ENABLE ROW LEVEL SECURITY;

-- ── Which night does a moment belong to? ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_business_date_at(p_club UUID, p_ts TIMESTAMPTZ)
RETURNS DATE LANGUAGE sql STABLE AS $$
  SELECT ((COALESCE(p_ts, now()) AT TIME ZONE COALESCE(NULLIF(c.timezone, ''), 'Asia/Kolkata'))
          - make_interval(hours => COALESCE(c.day_cutover_hour, 6)))::date
  FROM public.clubs c WHERE c.id = p_club;
$$;
COMMENT ON FUNCTION public.club_business_date_at(UUID, TIMESTAMPTZ) IS
  'The trading night a timestamp falls in: local date in the club''s timezone, shifted back by the cutover hour.';

CREATE OR REPLACE FUNCTION public.club_business_date(p_club UUID) RETURNS DATE LANGUAGE sql STABLE AS $$
  SELECT public.club_business_date_at(p_club, now());
$$;

-- ── The open session for right now, opening one if the night has not started ──
-- VOLATILE: it inserts. Called from the stamping trigger, so it runs inside whatever transaction is
-- moving the money and the session appears or does not appear with it.
CREATE OR REPLACE FUNCTION public.club_session_ensure(p_club UUID, p_ts TIMESTAMPTZ DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  d DATE;
  v UUID;
BEGIN
  IF p_club IS NULL THEN RETURN NULL; END IF;
  d := public.club_business_date_at(p_club, COALESCE(p_ts, now()));
  IF d IS NULL THEN RETURN NULL; END IF;          -- no such club; the FK will say so

  SELECT id INTO v FROM public.club_sessions
    WHERE club_id = p_club AND business_date = d AND status = 'open';
  IF v IS NOT NULL THEN RETURN v; END IF;

  -- Two first-movements at once would both try to open the night; the partial unique index settles
  -- it and the loser reads back the winner's row.
  INSERT INTO public.club_sessions (club_id, business_date, seq, status, opened_at, opened_by_name)
  SELECT p_club, d,
         COALESCE((SELECT max(s.seq) FROM public.club_sessions s
                    WHERE s.club_id = p_club AND s.business_date = d), 0) + 1,
         'open', COALESCE(p_ts, now()), NULL
  ON CONFLICT (club_id, business_date) WHERE status = 'open' DO NOTHING
  RETURNING id INTO v;

  IF v IS NULL THEN
    SELECT id INTO v FROM public.club_sessions
      WHERE club_id = p_club AND business_date = d AND status = 'open';
  END IF;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.club_session_ensure(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_session_ensure(UUID, TIMESTAMPTZ) TO service_role;

-- ── Tag every movement of money with its night ───────────────────────────────
ALTER TABLE public.club_ledger ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES public.club_sessions(id) ON DELETE SET NULL;
ALTER TABLE public.club_orders ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES public.club_sessions(id) ON DELETE SET NULL;
ALTER TABLE public.club_bills  ADD COLUMN IF NOT EXISTS session_id UUID REFERENCES public.club_sessions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS club_ledger_session_idx ON public.club_ledger (session_id, id DESC);
CREATE INDEX IF NOT EXISTS club_orders_session_idx ON public.club_orders (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_bills_session_idx  ON public.club_bills  (session_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.club_session_stamp() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- created_at already carries its default by the time a BEFORE trigger runs, so a row inserted
  -- with an explicit historical timestamp is filed under the night it actually happened on.
  IF NEW.session_id IS NULL THEN
    NEW.session_id := public.club_session_ensure(NEW.club_id, NEW.created_at);
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS club_ledger_session ON public.club_ledger;
CREATE TRIGGER club_ledger_session BEFORE INSERT ON public.club_ledger
  FOR EACH ROW EXECUTE FUNCTION public.club_session_stamp();
DROP TRIGGER IF EXISTS club_orders_session ON public.club_orders;
CREATE TRIGGER club_orders_session BEFORE INSERT ON public.club_orders
  FOR EACH ROW EXECUTE FUNCTION public.club_session_stamp();
DROP TRIGGER IF EXISTS club_bills_session ON public.club_bills;
CREATE TRIGGER club_bills_session BEFORE INSERT ON public.club_bills
  FOR EACH ROW EXECUTE FUNCTION public.club_session_stamp();

-- ── Backfill: file what already happened under reconstructed nights ──────────
-- Untagged history would otherwise be invisible to every session-filtered figure. These sessions
-- are marked closed with a note, and their report is left NULL so it is computed from the rows on
-- demand rather than pretending to be a snapshot taken at the time.
DO $bf$
DECLARE r RECORD; v UUID;
BEGIN
  FOR r IN
    SELECT club_id, d FROM (
      SELECT club_id, public.club_business_date_at(club_id, created_at) AS d
        FROM public.club_ledger WHERE session_id IS NULL AND club_id IS NOT NULL
      UNION
      SELECT club_id, public.club_business_date_at(club_id, created_at)
        FROM public.club_orders WHERE session_id IS NULL AND club_id IS NOT NULL
      UNION
      SELECT club_id, public.club_business_date_at(club_id, created_at)
        FROM public.club_bills  WHERE session_id IS NULL AND club_id IS NOT NULL
    ) x WHERE d IS NOT NULL
  LOOP
    SELECT id INTO v FROM public.club_sessions
      WHERE club_id = r.club_id AND business_date = r.d ORDER BY seq LIMIT 1;
    IF v IS NULL THEN
      INSERT INTO public.club_sessions (club_id, business_date, seq, status, opened_at, closed_at, note)
        VALUES (r.club_id, r.d, 1, 'closed', r.d::timestamptz, now(),
                'Reconstructed when nightly sessions were introduced')
        RETURNING id INTO v;
    END IF;
    UPDATE public.club_ledger SET session_id = v
      WHERE session_id IS NULL AND club_id = r.club_id AND public.club_business_date_at(club_id, created_at) = r.d;
    UPDATE public.club_orders SET session_id = v
      WHERE session_id IS NULL AND club_id = r.club_id AND public.club_business_date_at(club_id, created_at) = r.d;
    UPDATE public.club_bills  SET session_id = v
      WHERE session_id IS NULL AND club_id = r.club_id AND public.club_business_date_at(club_id, created_at) = r.d;
  END LOOP;
END $bf$;

-- ── The report, now answerable for one night or for all time ─────────────────
-- p_session NULL = every night, which is what the all-time Report tab asks for.
DROP FUNCTION IF EXISTS public.club_report(UUID);
CREATE OR REPLACE FUNCTION public.club_report(p_club UUID, p_session UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH led AS (
    SELECT * FROM public.club_ledger
     WHERE club_id = p_club AND (p_session IS NULL OR session_id = p_session)
  ), bil AS (
    SELECT * FROM public.club_bills
     WHERE club_id = p_club AND (p_session IS NULL OR session_id = p_session)
  ), ord AS (
    SELECT * FROM public.club_orders
     WHERE club_id = p_club AND (p_session IS NULL OR session_id = p_session)
  )
  SELECT jsonb_build_object(
    'sessionId',    p_session,
    'loadedMinor',  (SELECT COALESCE(sum(amount_minor), 0) FROM led WHERE kind = 'topup'),
    'billedMinor',  (SELECT COALESCE(sum(amount_minor), 0) FROM bil),
    'refundedMinor',(SELECT COALESCE(-sum(amount_minor), 0) FROM led WHERE kind = 'refund'),
    'adjustedMinor',(SELECT COALESCE(sum(amount_minor), 0) FROM led WHERE kind = 'adjust'),
    -- Held and cardsOpen are the state of the floor as it is now, not a fact about one night: a lien
    -- belongs to whichever tab is still open. They read the same whichever session is asked for.
    'heldMinor',    (SELECT COALESCE(sum(held_minor), 0) FROM public.club_cards WHERE club_id = p_club),
    'bills',        (SELECT count(*) FROM bil),
    'openOrders',   (SELECT count(*) FROM ord WHERE status = 'open'),
    'voidOrders',   (SELECT count(*) FROM ord WHERE status = 'void'),
    'overLimitOrders', (SELECT count(*) FROM ord WHERE over_limit),
    'cardsOpen',    (SELECT count(*) FROM public.club_cards WHERE club_id = p_club AND status = 'active'),
    -- Each breakdown groups by the real column and only then wraps the row in JSON: grouping by the
    -- jsonb_build_object itself would be grouping by an expression that contains the aggregates.
    'topItems', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', nm, 'qty', q, 'amountMinor', amt)
        ORDER BY q DESC) FROM (
        SELECT i.name AS nm, sum(i.qty) AS q, sum(i.line_minor) AS amt
        FROM public.club_order_items i JOIN ord o ON o.id = i.order_id
        WHERE o.status <> 'void'
        GROUP BY i.name ORDER BY sum(i.qty) DESC LIMIT 20) y), '[]'::jsonb),
    'byWaiter', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', who, 'orders', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(created_by_name, 'Unknown') AS who, count(*) AS n, sum(total_minor) AS amt
        FROM ord WHERE status <> 'void'
        GROUP BY COALESCE(created_by_name, 'Unknown')) y), '[]'::jsonb),
    'byBiller', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', who, 'bills', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(billed_by_name, 'Unknown') AS who, count(*) AS n, sum(amount_minor) AS amt
        FROM bil GROUP BY COALESCE(billed_by_name, 'Unknown')) y), '[]'::jsonb),
    'byTopupMethod', COALESCE((SELECT jsonb_agg(jsonb_build_object('method', how, 'count', n, 'amountMinor', amt)
        ORDER BY amt DESC) FROM (
        SELECT COALESCE(method, 'unspecified') AS how, count(*) AS n, sum(amount_minor) AS amt
        FROM led WHERE kind = 'topup'
        GROUP BY COALESCE(method, 'unspecified')) y), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.club_report(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_report(UUID, UUID) TO service_role;

-- ── The z-report for one night ───────────────────────────────────────────────
-- A closed night returns its frozen snapshot. An open one is computed live, so the manager can
-- watch it build up before deciding to close.
CREATE OR REPLACE FUNCTION public.club_session_report(p_club UUID, p_session UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE AS $$
DECLARE
  sess public.club_sessions%ROWTYPE;
  body JSONB;
BEGIN
  SELECT * INTO sess FROM public.club_sessions WHERE id = p_session AND club_id = p_club;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  IF sess.report IS NOT NULL THEN
    body := sess.report;
  ELSE
    body := public.club_report(p_club, p_session) || jsonb_build_object(
      -- Tabs are counted by the night they were opened on, not by a session column: opened_at is
      -- reset when a card is reused, so it already tells the truth about the current guest.
      'tabsOpened', (SELECT count(*) FROM public.club_cards
                      WHERE club_id = p_club
                        AND public.club_business_date_at(club_id, opened_at) = sess.business_date),
      'tabsClosed', (SELECT count(*) FROM public.club_cards
                      WHERE club_id = p_club AND closed_at IS NOT NULL
                        AND public.club_business_date_at(club_id, closed_at) = sess.business_date));
  END IF;

  RETURN body || jsonb_build_object('session', jsonb_build_object(
    'id', sess.id, 'businessDate', sess.business_date, 'seq', sess.seq, 'status', sess.status,
    'openedAt', sess.opened_at, 'openedByName', sess.opened_by_name,
    'closedAt', sess.closed_at, 'closedByName', sess.closed_by_name, 'note', sess.note,
    'frozen', sess.report IS NOT NULL));
END $$;
REVOKE ALL ON FUNCTION public.club_session_report(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_session_report(UUID, UUID) TO service_role;

-- ── Open a night by hand ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_session_open(
  p_club UUID, p_actor UUID, p_actor_name TEXT, p_note TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  v UUID;
  sess public.club_sessions%ROWTYPE;
  was_open BOOLEAN;
BEGIN
  SELECT id INTO v FROM public.club_sessions
    WHERE club_id = p_club AND business_date = public.club_business_date(p_club) AND status = 'open';
  was_open := v IS NOT NULL;

  v := public.club_session_ensure(p_club, now());
  IF v IS NULL THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  IF NOT was_open THEN
    UPDATE public.club_sessions
       SET opened_by = p_actor, opened_by_name = p_actor_name, note = NULLIF(p_note, '')
     WHERE id = v;
  END IF;

  SELECT * INTO sess FROM public.club_sessions WHERE id = v;
  RETURN jsonb_build_object('outcome', 'ok', 'already', was_open,
    'session', jsonb_build_object('id', sess.id, 'businessDate', sess.business_date, 'seq', sess.seq,
      'status', sess.status, 'openedAt', sess.opened_at, 'openedByName', sess.opened_by_name));
END $$;
REVOKE ALL ON FUNCTION public.club_session_open(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_session_open(UUID, UUID, TEXT, TEXT) TO service_role;

-- ── Close a night, and freeze its z-report ───────────────────────────────────
-- Refuses while anything is unsettled - an open round, a card still holding value - unless the
-- admin forces it. Forcing is legitimate (a guest may leave money on a card for next week), so the
-- refusal reports exactly what is outstanding instead of just saying no.
CREATE OR REPLACE FUNCTION public.club_session_close(
  p_club UUID, p_session UUID, p_force BOOLEAN, p_actor UUID, p_actor_name TEXT, p_note TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  sess public.club_sessions%ROWTYPE;
  v_open_orders INT;
  v_cards INT;
  v_balance BIGINT;
  v_held BIGINT;
  body JSONB;
BEGIN
  SELECT * INTO sess FROM public.club_sessions
    WHERE id = p_session AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF sess.status = 'closed' THEN
    RETURN jsonb_build_object('outcome', 'already_closed',
      'session', jsonb_build_object('id', sess.id, 'businessDate', sess.business_date,
        'closedAt', sess.closed_at, 'closedByName', sess.closed_by_name));
  END IF;

  SELECT count(*) INTO v_open_orders FROM public.club_orders
    WHERE club_id = p_club AND session_id = p_session AND status = 'open';
  SELECT count(*), COALESCE(sum(balance_minor), 0), COALESCE(sum(held_minor), 0)
    INTO v_cards, v_balance, v_held
    FROM public.club_cards
   WHERE club_id = p_club AND status = 'active' AND (balance_minor <> 0 OR held_minor > 0);

  IF NOT COALESCE(p_force, FALSE) AND (v_open_orders > 0 OR v_cards > 0) THEN
    RETURN jsonb_build_object('outcome', 'unsettled',
      'openOrders', v_open_orders, 'cards', v_cards,
      'balanceMinor', v_balance, 'heldMinor', v_held);
  END IF;

  -- Compute the snapshot BEFORE the status flips, so club_session_report still computes it live.
  -- 'session'::text, not a bare literal: jsonb has `- text`, `- text[]` and `- integer`, so an
  -- untyped literal is ambiguous and Postgres refuses to pick.
  body := public.club_session_report(p_club, p_session) - 'session'::text;

  UPDATE public.club_sessions
     SET status = 'closed', closed_at = now(), closed_by = p_actor, closed_by_name = p_actor_name,
         note = COALESCE(NULLIF(p_note, ''), note),
         report = body || jsonb_build_object(
           'closedUnsettled', (v_open_orders > 0 OR v_cards > 0),
           'unsettledOpenOrders', v_open_orders, 'unsettledCards', v_cards,
           'unsettledBalanceMinor', v_balance, 'unsettledHeldMinor', v_held)
   WHERE id = p_session;

  RETURN jsonb_build_object('outcome', 'ok', 'report', public.club_session_report(p_club, p_session));
END $$;
REVOKE ALL ON FUNCTION public.club_session_close(UUID, UUID, BOOLEAN, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_session_close(UUID, UUID, BOOLEAN, UUID, TEXT, TEXT) TO service_role;

-- ── The floor, with a night attached ─────────────────────────────────────────
-- `tonight` is the figure the manager actually wants and could not have before: what went onto
-- cards and what was settled DURING this session, which neither falls as tabs close nor counts
-- last Saturday. The existing `totals` stay exactly what they are - the state of the floor now.
CREATE OR REPLACE FUNCTION public.club_overview(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tbl AS (
    SELECT t.id, t.label, t.seats, t.zone, t.active, t.sort,
           c.id AS card_id, c.card_code, c.status AS card_status, c.guest_name,
           c.loaded_minor, c.billed_minor, c.held_minor, c.balance_minor, c.available_minor,
           (SELECT count(*) FROM public.club_orders o WHERE o.card_id = c.id AND o.status = 'open') AS open_orders
    FROM public.club_tables t
    LEFT JOIN public.club_cards c ON c.table_id = t.id
    WHERE t.club_id = p_club AND t.active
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
