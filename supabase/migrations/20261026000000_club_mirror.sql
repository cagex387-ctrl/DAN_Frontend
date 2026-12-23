-- A write-behind mirror of the club's money, so the night survives losing the app.
--
-- WHY THIS EXISTS
--
-- Everything the club does lives in one managed Postgres. If that becomes unreachable - and on the
-- free tier it does, by pausing itself after a quiet week - there is no second copy of tonight's
-- takings anywhere, and nobody can even READ what happened. This appends every money movement to a
-- Google Sheet the owner can open on a phone with no app, no login to this system and no database.
--
-- WHAT THIS IS NOT
--
-- It is not a backup. A sheet is not transactional and a balance cannot be restored from it, and if
-- a bad migration or a wrong delete corrupts the data this mirror will faithfully copy the damage
-- across. Recovering from that needs a real dump. This is for CONTINUITY and transparency: being
-- able to read the night when the app is gone, and having evidence of it if the database is lost.
--
-- HOW
--
-- Triggers, not route code. A money movement and its mirror row are written in the SAME
-- transaction, so a row cannot be missed by an RPC called from somewhere else, by a future route
-- that forgets to call the mirror, or by the server dying mid-request. Shipping is a separate
-- worker reading this outbox: the floor never waits on Google, and an outage abroad shows up as a
-- backlog here rather than as a failed top-up in front of a guest.
--
-- The payload is DENORMALISED at trigger time. The card code, the guest and the table label are
-- copied in as they were at the moment of the movement, because the point of an append-only log is
-- that a row still means what it meant - a card reassigned to the next guest must not silently
-- rewrite last night's lines.

-- ── The outbox ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_mirror_outbox (
  id          BIGSERIAL PRIMARY KEY,                -- also the send order: oldest first, always
  club_id     UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  session_id  UUID REFERENCES public.club_sessions(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  payload     JSONB NOT NULL,
  -- Shipping state. `sent_at` is the only thing the worker writes on success.
  sent_at     TIMESTAMPTZ,
  attempts    INT NOT NULL DEFAULT 0,
  last_error  TEXT,
  -- When to try again. Set into the future on failure, which is the whole backoff mechanism.
  next_try_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The worker's only query: unsent, due, oldest first. Partial, so the index stays small however
-- many nights have already shipped.
CREATE INDEX IF NOT EXISTS club_mirror_pending_idx
  ON public.club_mirror_outbox (next_try_at, id) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS club_mirror_club_idx ON public.club_mirror_outbox (club_id, id DESC);
ALTER TABLE public.club_mirror_outbox ENABLE ROW LEVEL SECURITY;

-- ── Writing to it ──────────────────────────────────────────────────────────
-- One helper both triggers call, so the row shape is defined once.
CREATE OR REPLACE FUNCTION public.club_mirror_put(
  p_club UUID, p_session UUID, p_kind TEXT, p_at TIMESTAMPTZ, p_payload JSONB
) RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO public.club_mirror_outbox (club_id, session_id, kind, occurred_at, payload)
  VALUES (p_club, p_session, p_kind, p_at, p_payload);
$$;

-- Every movement of money. club_ledger is the canonical record - one row per card per movement,
-- including one per card on a clubbed bill - so mirroring it gives a complete and non-redundant log.
CREATE OR REPLACE FUNCTION public.club_mirror_ledger() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE c RECORD;
BEGIN
  SELECT k.card_code, k.guest_name, t.label AS table_label
    INTO c
    FROM public.club_cards k LEFT JOIN public.club_tables t ON t.id = k.table_id
   WHERE k.id = NEW.card_id;

  PERFORM public.club_mirror_put(NEW.club_id, NEW.session_id, NEW.kind, NEW.created_at,
    jsonb_build_object(
      'ref', NEW.id,
      'cardCode', c.card_code,
      'guestName', c.guest_name,
      'tableLabel', c.table_label,
      'amountMinor', NEW.amount_minor,
      'balanceAfterMinor', NEW.balance_after_minor,
      'availableAfterMinor', NEW.available_after_minor,
      'method', NEW.method,
      'actorName', NEW.actor_name,
      'note', NEW.note,
      'billId', NEW.bill_id));
  RETURN NULL;   -- AFTER trigger: the return value is ignored
END $$;
DROP TRIGGER IF EXISTS club_ledger_mirror ON public.club_ledger;
CREATE TRIGGER club_ledger_mirror AFTER INSERT ON public.club_ledger
  FOR EACH ROW EXECUTE FUNCTION public.club_mirror_ledger();

-- What was served, and what was taken back off. An order is not money yet - it is a lien - but a
-- night read without it is a list of payments with no explanation of what they were for.
CREATE OR REPLACE FUNCTION public.club_mirror_order() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
  v_kind TEXT;
  v_at TIMESTAMPTZ;
  v_actor TEXT;
  v_note TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_kind := 'order'; v_at := NEW.created_at; v_actor := NEW.created_by_name; v_note := NEW.note;
  ELSIF NEW.status = 'void' AND OLD.status <> 'void' THEN
    v_kind := 'void'; v_at := COALESCE(NEW.voided_at, now()); v_actor := NEW.voided_by_name; v_note := NEW.void_reason;
  ELSE
    -- Billing an order is already mirrored from club_ledger, with the amount that actually came off
    -- each card. Emitting it here as well would double every settled round in the sheet.
    RETURN NULL;
  END IF;

  SELECT k.card_code, k.guest_name, t.label AS table_label
    INTO c
    FROM public.club_cards k LEFT JOIN public.club_tables t ON t.id = k.table_id
   WHERE k.id = NEW.card_id;

  PERFORM public.club_mirror_put(NEW.club_id, NEW.session_id, v_kind, v_at,
    jsonb_build_object(
      'ref', NEW.id,
      'cardCode', c.card_code,
      'guestName', c.guest_name,
      'tableLabel', c.table_label,
      -- Negative for a void, so the amount column in the sheet adds up as a column of figures.
      'amountMinor', CASE WHEN v_kind = 'void' THEN -NEW.total_minor ELSE NEW.total_minor END,
      'actorName', v_actor,
      'note', v_note,
      'overLimit', NEW.over_limit,
      -- Filled in by the worker: the items are written AFTER the order row, so a row-level trigger
      -- on this table cannot see them yet.
      'items', NULL));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS club_orders_mirror ON public.club_orders;
CREATE TRIGGER club_orders_mirror AFTER INSERT OR UPDATE OF status ON public.club_orders
  FOR EACH ROW EXECUTE FUNCTION public.club_mirror_order();

-- ── Shipping it ────────────────────────────────────────────────────────────
-- Claim a batch. SKIP LOCKED so two app containers never ship the same row twice and never block
-- each other; attempts is bumped on claim rather than on failure, so a row that kills the worker
-- mid-send still counts its try and cannot spin forever.
CREATE OR REPLACE FUNCTION public.club_mirror_claim(p_limit INT)
RETURNS SETOF public.club_mirror_outbox LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT o.id FROM public.club_mirror_outbox o
     WHERE o.sent_at IS NULL AND o.next_try_at <= now()
     ORDER BY o.id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500))
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.club_mirror_outbox o
     SET attempts = o.attempts + 1,
         -- Held for a minute while in flight: if this worker dies without acking, the row comes
         -- back on its own instead of needing a sweeper.
         next_try_at = now() + interval '1 minute'
    FROM picked
   WHERE o.id = picked.id
  RETURNING o.*;
END $$;

CREATE OR REPLACE FUNCTION public.club_mirror_ack(p_ids BIGINT[]) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE n INT;
BEGIN
  UPDATE public.club_mirror_outbox
     SET sent_at = now(), last_error = NULL
   WHERE id = ANY(p_ids) AND sent_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Backoff doubles with each attempt and stops at an hour: long enough not to hammer an outage,
-- short enough that a night's backlog drains soon after it ends.
CREATE OR REPLACE FUNCTION public.club_mirror_fail(p_ids BIGINT[], p_error TEXT) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE n INT;
BEGIN
  UPDATE public.club_mirror_outbox
     SET last_error = left(COALESCE(p_error, 'unknown'), 500),
         next_try_at = now() + LEAST(interval '1 hour', interval '20 seconds' * power(2, LEAST(attempts, 8)))
   WHERE id = ANY(p_ids) AND sent_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- What the Set-up screen shows: is the mirror keeping up, and if not, why. A mirror nobody can see
-- the health of is a mirror that silently stopped three weeks ago.
CREATE OR REPLACE FUNCTION public.club_mirror_status(p_club UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'pending',    (SELECT count(*) FROM public.club_mirror_outbox WHERE club_id = p_club AND sent_at IS NULL),
    'sent',       (SELECT count(*) FROM public.club_mirror_outbox WHERE club_id = p_club AND sent_at IS NOT NULL),
    'oldestPendingAt', (SELECT min(occurred_at) FROM public.club_mirror_outbox WHERE club_id = p_club AND sent_at IS NULL),
    'lastSentAt', (SELECT max(sent_at) FROM public.club_mirror_outbox WHERE club_id = p_club),
    -- Only rows that have actually failed, not rows merely waiting their turn or in flight. Keyed
    -- on last_error rather than on attempts, because attempts is bumped on CLAIM: a row being
    -- shipped right now has attempted once and has gone wrong nowhere.
    'failing',    (SELECT count(*) FROM public.club_mirror_outbox WHERE club_id = p_club AND sent_at IS NULL AND last_error IS NOT NULL),
    'lastError',  (SELECT last_error FROM public.club_mirror_outbox
                    WHERE club_id = p_club AND sent_at IS NULL AND last_error IS NOT NULL
                    ORDER BY id DESC LIMIT 1));
$$;

REVOKE ALL ON FUNCTION public.club_mirror_put(UUID, UUID, TEXT, TIMESTAMPTZ, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_mirror_claim(INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_mirror_ack(BIGINT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_mirror_fail(BIGINT[], TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_mirror_status(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_mirror_claim(INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_mirror_ack(BIGINT[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_mirror_fail(BIGINT[], TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_mirror_status(UUID) TO service_role;

-- Housekeeping: shipped rows are a log of a log. A month is long enough to notice a problem and
-- re-ship by hand; beyond that the sheet itself is the record.
CREATE OR REPLACE FUNCTION public.club_mirror_prune(p_days INT DEFAULT 30) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE n INT;
BEGIN
  DELETE FROM public.club_mirror_outbox
   WHERE sent_at IS NOT NULL AND sent_at < now() - (GREATEST(1, COALESCE(p_days, 30)) * interval '1 day');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.club_mirror_prune(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_mirror_prune(INT) TO service_role;
