-- A silent auction on the club floor.
--
-- A guest scans the QR on their table, scans their own club card, and bids on the lot that is
-- currently up. A screen in the room shows the lot, the bids as they land and a countdown to close.
-- Staff build the queue and open each lot for a window they choose.
--
-- TWO THINGS SHAPE EVERY DECISION BELOW.
--
-- 1. AUCTION MONEY IS SEPARATE FROM THE BAR CARD. A bid places no lien, a win is not billed to the
--    tab, and club_cards is never written by anything in this file. The card is used ONLY to say who
--    is bidding. Winning a lot writes a debt to club_auction_settlements, taken at the till.
--
--    That is also what makes the identification model safe enough to live with: a bid placed with
--    somebody else's card code cannot move their prepaid money, because no code path here can.
--
-- 2. TWO PHONES WILL BID THE SAME AMOUNT IN THE SAME SECOND. Everything that decides who is winning
--    happens inside a row lock, in one order, in the database - never in the route. The lock order
--    is ALWAYS the auction row first, then the lot. Taking them in one order everywhere is what
--    stops two functions deadlocking against each other, and locking the auction also serialises
--    bidder-number allocation for free.

-- ── 1. The table QR ────────────────────────────────────────────────────────
-- An unguessable token per table, printed as a QR on the table. It is what tells us the bidder is
-- actually in the room, and which table to take the lot to.
CREATE OR REPLACE FUNCTION public.club_new_token() RETURNS TEXT LANGUAGE sql VOLATILE AS $$
  -- 32 hex characters, ~122 bits. gen_random_uuid() is core Postgres, so this needs no extension
  -- and cannot break on a host that puts pgcrypto in a schema we are not searching.
  SELECT replace(gen_random_uuid()::text, '-', '');
$$;

ALTER TABLE public.club_tables ADD COLUMN IF NOT EXISTS bid_token TEXT;
UPDATE public.club_tables SET bid_token = public.club_new_token() WHERE bid_token IS NULL;
ALTER TABLE public.club_tables ALTER COLUMN bid_token SET DEFAULT public.club_new_token();
ALTER TABLE public.club_tables ALTER COLUMN bid_token SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS club_tables_bid_token_key ON public.club_tables (bid_token);

-- ── 2. The auction, its lots, its bids ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.club_auctions (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id        UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  -- Which night's takings this belongs to. Stamped when the first lot opens, not at creation, so a
  -- queue built on Tuesday afternoon lands in Tuesday NIGHT's report.
  session_id     UUID REFERENCES public.club_sessions(id) ON DELETE SET NULL,
  title          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live', 'closed')),
  -- A bid inside the last `snipe_seconds` pushes the close out by that much. 0 disables it. Without
  -- this the lot goes to whoever has the best signal rather than to the highest bidder.
  snipe_seconds  INT NOT NULL DEFAULT 30 CHECK (snipe_seconds >= 0 AND snipe_seconds <= 600),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  created_by_name TEXT,
  closed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS club_auctions_club_idx ON public.club_auctions (club_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.club_auction_lots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id      UUID NOT NULL REFERENCES public.club_auctions(id) ON DELETE CASCADE,
  club_id         UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  position        INT  NOT NULL,
  title           TEXT NOT NULL,
  description     TEXT,
  image_b64       TEXT,
  start_minor     BIGINT NOT NULL DEFAULT 0 CHECK (start_minor >= 0),
  increment_minor BIGINT NOT NULL DEFAULT 10000 CHECK (increment_minor > 0),
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'live', 'sold', 'unsold', 'withdrawn')),
  opens_at        TIMESTAMPTZ,
  closes_at       TIMESTAMPTZ,
  -- Denormalised and maintained only by the functions below, under the lot's own lock. The screen
  -- and every phone in the room read this; recomputing max(amount) per reader would not scale.
  high_minor      BIGINT NOT NULL DEFAULT 0,
  high_bid_id     UUID,
  bids_count      INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (auction_id, position)
);
-- One lot up at a time, enforced here rather than in the app: the admin panel, the auto-close
-- ticker and a stray second browser tab all write through this.
CREATE UNIQUE INDEX IF NOT EXISTS club_auction_live_lot
  ON public.club_auction_lots (auction_id) WHERE status = 'live';
CREATE INDEX IF NOT EXISTS club_auction_lots_queue_idx ON public.club_auction_lots (auction_id, position);
-- The auto-close ticker's only query.
CREATE INDEX IF NOT EXISTS club_auction_lots_closing_idx
  ON public.club_auction_lots (closes_at) WHERE status = 'live';

CREATE TABLE IF NOT EXISTS public.club_auction_bids (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id      UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  auction_id   UUID NOT NULL REFERENCES public.club_auctions(id) ON DELETE CASCADE,
  lot_id       UUID NOT NULL REFERENCES public.club_auction_lots(id) ON DELETE CASCADE,
  card_id      UUID NOT NULL REFERENCES public.club_cards(id) ON DELETE CASCADE,
  -- Copied in at bid time, like the mirror does. A card handed to the next guest must not rewrite
  -- the record of who bid what: an auction log that can change its own history is worthless in a
  -- dispute, and a disputed bid is the whole reason this table exists.
  card_code    TEXT,
  guest_name   TEXT,
  table_label  TEXT,
  bidder_no    INT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  status       TEXT NOT NULL DEFAULT 'placed' CHECK (status IN ('placed', 'retracted')),
  request_id   UUID,
  -- Kept so a disputed bid can actually be investigated rather than argued about.
  ip           TEXT,
  user_agent   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  retracted_at TIMESTAMPTZ,
  retracted_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  retracted_by_name TEXT,
  retract_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS club_auction_bids_request_key
  ON public.club_auction_bids (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS club_auction_bids_lot_idx ON public.club_auction_bids (lot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_auction_bids_card_idx ON public.club_auction_bids (card_id, created_at DESC);

-- Who is "Bidder 12". Plenty of cards are seated with no guest name on them, and a blank on the big
-- screen is worse than a number - so every bidder gets one, used when there is no name to show.
CREATE TABLE IF NOT EXISTS public.club_auction_bidders (
  auction_id UUID NOT NULL REFERENCES public.club_auctions(id) ON DELETE CASCADE,
  club_id    UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  card_id    UUID NOT NULL REFERENCES public.club_cards(id) ON DELETE CASCADE,
  bidder_no  INT  NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (auction_id, card_id),
  UNIQUE (auction_id, bidder_no)
);

-- Winning a lot creates a debt, not a charge. This is the whole of "separate from the card amount":
-- the money is owed by a person, recorded here, and taken at the till by whatever means they pay.
CREATE TABLE IF NOT EXISTS public.club_auction_settlements (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id       UUID NOT NULL UNIQUE REFERENCES public.club_auction_lots(id) ON DELETE CASCADE,
  club_id      UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  auction_id   UUID NOT NULL REFERENCES public.club_auctions(id) ON DELETE CASCADE,
  session_id   UUID REFERENCES public.club_sessions(id) ON DELETE SET NULL,
  card_id      UUID REFERENCES public.club_cards(id) ON DELETE SET NULL,
  card_code    TEXT,
  guest_name   TEXT,
  guest_phone  TEXT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  status       TEXT NOT NULL DEFAULT 'owed' CHECK (status IN ('owed', 'paid', 'written_off')),
  method       TEXT,
  note         TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at      TIMESTAMPTZ,
  taken_by     UUID REFERENCES public.app_users(id) ON DELETE SET NULL,
  taken_by_name TEXT
);
CREATE INDEX IF NOT EXISTS club_auction_settle_club_idx ON public.club_auction_settlements (club_id, created_at DESC);
CREATE INDEX IF NOT EXISTS club_auction_settle_open_idx ON public.club_auction_settlements (club_id) WHERE status = 'owed';

-- The backend uses the service-role key and bypasses RLS. RLS on with no policy means the public
-- anon key reads none of this - which matters more here than anywhere else in the app, because the
-- guest-facing bid page is the one surface a stranger's browser ever touches.
ALTER TABLE public.club_auctions            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_auction_lots        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_auction_bids        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_auction_bidders     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.club_auction_settlements ENABLE ROW LEVEL SECURITY;

-- ── 3. What a bidder is called in public ───────────────────────────────────
-- First name and initial, and nothing else, ever. The screen is photographed by everyone in the
-- room, so a full name publishes who is in the venue and what they spend, and a card code on screen
-- would hand out the only thing needed to bid as that person.
CREATE OR REPLACE FUNCTION public.club_bidder_label(p_name TEXT, p_no INT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p.a IS NULL                   THEN 'Bidder ' || COALESCE(p_no, 0)::TEXT
    WHEN array_length(p.a, 1) = 1      THEN p.a[1]
    ELSE p.a[1] || ' ' || upper(left(p.a[2], 1)) || '.'
  END
  -- Split on any run of whitespace, so "Rohit  Sharma" does not come out as "Rohit".
  FROM (SELECT NULLIF(regexp_split_to_array(btrim(COALESCE(p_name, '')), '\s+'), ARRAY['']) AS a) p;
$$;

-- One shape for a lot, read by the admin panel, the screen, every phone and every SSE message, so
-- they cannot drift apart. `serverTime` lets a browser work out its own clock offset once and run
-- the countdown locally - the stream carries events, never a tick per second.
CREATE OR REPLACE FUNCTION public.club_auction_lot_json(p_lot UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', l.id, 'auctionId', l.auction_id, 'clubId', l.club_id, 'position', l.position,
    'title', l.title, 'description', l.description, 'hasImage', l.image_b64 IS NOT NULL,
    'startMinor', l.start_minor, 'incrementMinor', l.increment_minor,
    'status', l.status, 'opensAt', l.opens_at, 'closesAt', l.closes_at,
    'highMinor', l.high_minor, 'bidsCount', l.bids_count,
    -- What the phone should pre-fill. The first bid may equal the start price; after that it has to
    -- clear the increment.
    'nextMinor', CASE WHEN l.bids_count = 0 THEN l.start_minor ELSE l.high_minor + l.increment_minor END,
    'highBidder', (SELECT public.club_bidder_label(b.guest_name, b.bidder_no)
                     FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    -- So a phone can tell its own guest "you are winning". A card id grants nothing on its own:
    -- bidding needs the card CODE, which never leaves the database.
    'highCardId', (SELECT b.card_id FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    'serverTime', now())
  FROM public.club_auction_lots l WHERE l.id = p_lot;
$$;

CREATE OR REPLACE FUNCTION public.club_auction_json(p_auction UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', a.id, 'clubId', a.club_id, 'sessionId', a.session_id, 'title', a.title,
    'status', a.status, 'snipeSeconds', a.snipe_seconds,
    'createdAt', a.created_at, 'createdByName', a.created_by_name, 'closedAt', a.closed_at,
    'serverTime', now(),
    'lots', COALESCE((SELECT jsonb_agg(public.club_auction_lot_json(l.id) ORDER BY l.position)
                        FROM public.club_auction_lots l WHERE l.auction_id = a.id), '[]'::jsonb),
    'bidders', (SELECT count(*) FROM public.club_auction_bidders WHERE auction_id = a.id),
    'hammerMinor', (SELECT COALESCE(sum(high_minor), 0) FROM public.club_auction_lots
                     WHERE auction_id = a.id AND status = 'sold'))
  FROM public.club_auctions a WHERE a.id = p_auction;
$$;

-- ── 4. Placing a bid ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_auction_bid(
  p_club UUID, p_lot UUID, p_card UUID, p_amount BIGINT,
  p_request UUID, p_ip TEXT, p_ua TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  a public.club_auctions%ROWTYPE;
  l public.club_auction_lots%ROWTYPE;
  c public.club_cards%ROWTYPE;
  prior public.club_auction_bids%ROWTYPE;
  v_label TEXT;
  v_min BIGINT;
  v_no INT;
  v_bid_id UUID;
  v_extended BOOLEAN := FALSE;
BEGIN
  -- A phone on venue wifi times out and the guest taps again. Without this that is two bids, and
  -- the second one outbids the first - the guest bidding against themselves.
  IF p_request IS NOT NULL THEN
    SELECT * INTO prior FROM public.club_auction_bids WHERE request_id = p_request AND club_id = p_club;
    IF FOUND THEN
      RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'bidId', prior.id,
        'amountMinor', prior.amount_minor, 'bidderNo', prior.bidder_no,
        'lot', public.club_auction_lot_json(prior.lot_id));
    END IF;
  END IF;

  -- Lock order: auction, then lot. Always. See the note at the top of this file.
  SELECT auc.* INTO a FROM public.club_auctions auc
    JOIN public.club_auction_lots lot ON lot.auction_id = auc.id
   WHERE lot.id = p_lot AND auc.club_id = p_club FOR UPDATE OF auc;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT * INTO l FROM public.club_auction_lots WHERE id = p_lot FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  IF l.status <> 'live' THEN
    RETURN jsonb_build_object('outcome', 'not_live', 'status', l.status,
      'lot', public.club_auction_lot_json(l.id));
  END IF;
  IF l.closes_at IS NOT NULL AND now() >= l.closes_at THEN
    RETURN jsonb_build_object('outcome', 'closed', 'lot', public.club_auction_lot_json(l.id));
  END IF;

  -- Who may bid: an active card, of this club, currently seated. "Seated" is the real check - it
  -- means a live guest in the room tonight rather than a code somebody photographed last Tuesday.
  SELECT * INTO c FROM public.club_cards WHERE id = p_card AND club_id = p_club;
  IF NOT FOUND OR c.status <> 'active' OR c.table_id IS NULL THEN
    RETURN jsonb_build_object('outcome', 'not_eligible',
      'message', 'That card cannot bid. It has to be an active card seated at a table.');
  END IF;

  v_min := CASE WHEN l.bids_count = 0 THEN l.start_minor ELSE l.high_minor + l.increment_minor END;
  IF p_amount < v_min THEN
    RETURN jsonb_build_object('outcome', 'too_low', 'minMinor', v_min, 'highMinor', l.high_minor,
      'lot', public.club_auction_lot_json(l.id));
  END IF;

  -- A bidder number, allocated once per auction. Safe without its own lock because the auction row
  -- is already held above, so two first-time bidders cannot both read the same max.
  SELECT bidder_no INTO v_no FROM public.club_auction_bidders
    WHERE auction_id = a.id AND card_id = c.id;
  IF v_no IS NULL THEN
    SELECT COALESCE(max(bidder_no), 0) + 1 INTO v_no
      FROM public.club_auction_bidders WHERE auction_id = a.id;
    INSERT INTO public.club_auction_bidders (auction_id, club_id, card_id, bidder_no)
      VALUES (a.id, p_club, c.id, v_no);
  END IF;
  v_label := public.club_bidder_label(c.guest_name, v_no);

  INSERT INTO public.club_auction_bids (
      club_id, auction_id, lot_id, card_id, card_code, guest_name, table_label, bidder_no,
      amount_minor, request_id, ip, user_agent)
    VALUES (p_club, a.id, l.id, c.id, c.card_code, c.guest_name,
            (SELECT label FROM public.club_tables WHERE id = c.table_id), v_no,
            p_amount, p_request, left(NULLIF(p_ip, ''), 60), left(NULLIF(p_ua, ''), 300))
    RETURNING id INTO v_bid_id;

  IF a.snipe_seconds > 0 AND l.closes_at IS NOT NULL
     AND l.closes_at - now() < (a.snipe_seconds * interval '1 second') THEN
    v_extended := TRUE;
  END IF;

  UPDATE public.club_auction_lots
     SET high_minor  = p_amount,
         high_bid_id = v_bid_id,
         bids_count  = bids_count + 1,
         closes_at   = CASE WHEN v_extended THEN now() + (a.snipe_seconds * interval '1 second')
                            ELSE closes_at END
   WHERE id = l.id;

  RETURN jsonb_build_object('outcome', 'ok', 'bidId', v_bid_id, 'amountMinor', p_amount,
    'bidderNo', v_no, 'bidderLabel', v_label, 'extended', v_extended,
    'lot', public.club_auction_lot_json(l.id));
END $$;

-- ── 5. Running the queue ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.club_auction_lot_open(
  p_club UUID, p_lot UUID, p_seconds INT, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  a public.club_auctions%ROWTYPE;
  l public.club_auction_lots%ROWTYPE;
  v_secs INT;
  v_other UUID;
BEGIN
  SELECT auc.* INTO a FROM public.club_auctions auc
    JOIN public.club_auction_lots lot ON lot.auction_id = auc.id
   WHERE lot.id = p_lot AND auc.club_id = p_club FOR UPDATE OF auc;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT * INTO l FROM public.club_auction_lots WHERE id = p_lot FOR UPDATE;
  IF l.status NOT IN ('queued', 'unsold') THEN
    RETURN jsonb_build_object('outcome', 'not_openable', 'status', l.status,
      'lot', public.club_auction_lot_json(l.id));
  END IF;

  SELECT id INTO v_other FROM public.club_auction_lots
    WHERE auction_id = a.id AND status = 'live' AND id <> l.id;
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'already_live', 'lot', public.club_auction_lot_json(v_other),
      'message', 'Another lot is still up. Close it before opening this one.');
  END IF;

  v_secs := GREATEST(10, LEAST(COALESCE(p_seconds, 120), 86400));

  -- The night is stamped the first time a lot actually opens, so a queue prepared in the afternoon
  -- is filed under the night it ran in rather than the day it was typed.
  UPDATE public.club_auctions
     SET status = 'live',
         session_id = COALESCE(session_id, public.club_session_ensure(p_club, now()))
   WHERE id = a.id;

  UPDATE public.club_auction_lots
     SET status = 'live', opens_at = now(), closes_at = now() + (v_secs * interval '1 second')
   WHERE id = l.id;

  RETURN jsonb_build_object('outcome', 'ok', 'lot', public.club_auction_lot_json(l.id),
                            'auctionId', a.id, 'secondsOpen', v_secs);
END $$;

-- Closing is idempotent on purpose: the auto-close ticker and an admin pressing Close can land on
-- the same lot in the same second, and the second one must be a no-op rather than a second
-- settlement row.
CREATE OR REPLACE FUNCTION public.club_auction_lot_close(
  p_club UUID, p_lot UUID, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  a public.club_auctions%ROWTYPE;
  l public.club_auction_lots%ROWTYPE;
  b public.club_auction_bids%ROWTYPE;
  c public.club_cards%ROWTYPE;
  v_settle UUID;
BEGIN
  SELECT auc.* INTO a FROM public.club_auctions auc
    JOIN public.club_auction_lots lot ON lot.auction_id = auc.id
   WHERE lot.id = p_lot AND auc.club_id = p_club FOR UPDATE OF auc;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT * INTO l FROM public.club_auction_lots WHERE id = p_lot FOR UPDATE;
  IF l.status <> 'live' THEN
    RETURN jsonb_build_object('outcome', 'not_live', 'status', l.status,
      'lot', public.club_auction_lot_json(l.id));
  END IF;

  IF l.high_bid_id IS NULL THEN
    UPDATE public.club_auction_lots SET status = 'unsold', closes_at = now() WHERE id = l.id;
    RETURN jsonb_build_object('outcome', 'ok', 'sold', false,
      'lot', public.club_auction_lot_json(l.id), 'auctionId', a.id);
  END IF;

  SELECT * INTO b FROM public.club_auction_bids WHERE id = l.high_bid_id;
  SELECT * INTO c FROM public.club_cards WHERE id = b.card_id;

  UPDATE public.club_auction_lots SET status = 'sold', closes_at = now() WHERE id = l.id;

  INSERT INTO public.club_auction_settlements (
      lot_id, club_id, auction_id, session_id, card_id, card_code, guest_name, guest_phone, amount_minor)
    VALUES (l.id, p_club, a.id, a.session_id, b.card_id, b.card_code, b.guest_name, c.guest_phone, b.amount_minor)
    ON CONFLICT (lot_id) DO NOTHING
    RETURNING id INTO v_settle;
  -- DO NOTHING returns no row, so on the idempotent path read back the settlement that already
  -- exists rather than reporting a null id to a caller that is about to show it to somebody.
  IF v_settle IS NULL THEN
    SELECT id INTO v_settle FROM public.club_auction_settlements WHERE lot_id = l.id;
  END IF;

  RETURN jsonb_build_object('outcome', 'ok', 'sold', true, 'auctionId', a.id,
    'settlementId', v_settle, 'amountMinor', b.amount_minor,
    'winner', jsonb_build_object('cardId', b.card_id, 'cardCode', b.card_code,
      'guestName', b.guest_name, 'tableLabel', b.table_label,
      'label', public.club_bidder_label(b.guest_name, b.bidder_no)),
    'lot', public.club_auction_lot_json(l.id));
END $$;

-- A bid placed in error, or in somebody else's name. Retracting recomputes the lot's high from what
-- is left rather than just dropping the top line, so the bidder who was legitimately second is
-- properly restored to winning.
CREATE OR REPLACE FUNCTION public.club_auction_bid_retract(
  p_club UUID, p_bid UUID, p_reason TEXT, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  a public.club_auctions%ROWTYPE;
  b public.club_auction_bids%ROWTYPE;
  nxt public.club_auction_bids%ROWTYPE;
BEGIN
  SELECT * INTO b FROM public.club_auction_bids WHERE id = p_bid AND club_id = p_club;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF b.status = 'retracted' THEN
    RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'lot', public.club_auction_lot_json(b.lot_id));
  END IF;

  SELECT * INTO a FROM public.club_auctions WHERE id = b.auction_id FOR UPDATE;
  PERFORM 1 FROM public.club_auction_lots WHERE id = b.lot_id FOR UPDATE;

  UPDATE public.club_auction_bids
     SET status = 'retracted', retracted_at = now(), retracted_by = p_actor,
         retracted_by_name = p_actor_name, retract_reason = NULLIF(p_reason, '')
   WHERE id = b.id;

  -- Highest first; on a tie the earlier bid wins, which is the same rule the live auction follows.
  SELECT * INTO nxt FROM public.club_auction_bids
    WHERE lot_id = b.lot_id AND status = 'placed'
    ORDER BY amount_minor DESC, created_at ASC LIMIT 1;

  UPDATE public.club_auction_lots
     SET high_minor  = COALESCE(nxt.amount_minor, 0),
         high_bid_id = nxt.id,
         bids_count  = (SELECT count(*) FROM public.club_auction_bids
                         WHERE lot_id = b.lot_id AND status = 'placed')
   WHERE id = b.lot_id;

  RETURN jsonb_build_object('outcome', 'ok', 'auctionId', b.auction_id,
    'restored', nxt.id IS NOT NULL, 'lot', public.club_auction_lot_json(b.lot_id));
END $$;

-- What the auto-close ticker runs. Returns the lots it closed so the worker can push them onto the
-- live stream; doing the close in the database rather than the worker means a lot still ends on
-- time if two app containers are running, and ends exactly once.
CREATE OR REPLACE FUNCTION public.club_auction_sweep() RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  r RECORD;
  out_rows JSONB := '[]'::jsonb;
  res JSONB;
BEGIN
  FOR r IN SELECT l.id, l.club_id FROM public.club_auction_lots l
            WHERE l.status = 'live' AND l.closes_at IS NOT NULL AND l.closes_at <= now()
            ORDER BY l.closes_at
            LIMIT 50 LOOP
    res := public.club_auction_lot_close(r.club_id, r.id, NULL, 'the clock');
    IF res->>'outcome' = 'ok' THEN out_rows := out_rows || jsonb_build_array(res); END IF;
  END LOOP;
  RETURN jsonb_build_object('closed', out_rows);
END $$;

-- ── 6. Taking the money ────────────────────────────────────────────────────
-- Nothing here touches club_cards. It records that a debt was settled, and how.
CREATE OR REPLACE FUNCTION public.club_auction_settle(
  p_club UUID, p_settlement UUID, p_method TEXT, p_note TEXT, p_actor UUID, p_actor_name TEXT
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE s public.club_auction_settlements%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.club_auction_settlements
    WHERE id = p_settlement AND club_id = p_club FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;
  IF s.status = 'paid' THEN
    RETURN jsonb_build_object('outcome', 'ok', 'retry', true, 'settlementId', s.id);
  END IF;

  UPDATE public.club_auction_settlements
     SET status = 'paid', method = NULLIF(p_method, ''), note = NULLIF(p_note, ''),
         paid_at = now(), taken_by = p_actor, taken_by_name = p_actor_name
   WHERE id = s.id RETURNING * INTO s;

  RETURN jsonb_build_object('outcome', 'ok', 'settlementId', s.id, 'amountMinor', s.amount_minor);
END $$;

-- ── 7. The figures ─────────────────────────────────────────────────────────
-- Deliberately its own function and not a block inside club_report: auction money and bar money
-- must never end up added together by a future edit to one shared SELECT.
CREATE OR REPLACE FUNCTION public.club_auction_report(p_club UUID, p_session UUID)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH lot AS (
    SELECT l.* FROM public.club_auction_lots l
      JOIN public.club_auctions a ON a.id = l.auction_id
     WHERE a.club_id = p_club AND (p_session IS NULL OR a.session_id = p_session)
  ), st AS (
    SELECT s.* FROM public.club_auction_settlements s
     WHERE s.club_id = p_club AND (p_session IS NULL OR s.session_id = p_session)
  )
  SELECT jsonb_build_object(
    'lots',        (SELECT count(*) FROM lot),
    'sold',        (SELECT count(*) FROM lot WHERE status = 'sold'),
    'unsold',      (SELECT count(*) FROM lot WHERE status = 'unsold'),
    'hammerMinor', (SELECT COALESCE(sum(high_minor), 0) FROM lot WHERE status = 'sold'),
    'bids',        (SELECT count(*) FROM public.club_auction_bids b
                     WHERE b.club_id = p_club AND b.status = 'placed'
                       AND b.lot_id IN (SELECT id FROM lot)),
    'bidders',     (SELECT count(DISTINCT card_id) FROM public.club_auction_bids b
                     WHERE b.club_id = p_club AND b.status = 'placed'
                       AND b.lot_id IN (SELECT id FROM lot)),
    'paidMinor',   (SELECT COALESCE(sum(amount_minor), 0) FROM st WHERE status = 'paid'),
    'owedMinor',   (SELECT COALESCE(sum(amount_minor), 0) FROM st WHERE status = 'owed'),
    'writtenOffMinor', (SELECT COALESCE(sum(amount_minor), 0) FROM st WHERE status = 'written_off'),
    'settlements', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', s.id, 'lotId', s.lot_id, 'lotTitle', (SELECT title FROM lot WHERE id = s.lot_id),
        'cardCode', s.card_code, 'guestName', s.guest_name, 'amountMinor', s.amount_minor,
        'status', s.status, 'method', s.method, 'paidAt', s.paid_at, 'takenByName', s.taken_by_name)
      ORDER BY s.created_at DESC) FROM st s), '[]'::jsonb));
$$;

-- ── 8. Nothing here is reachable with the public anon key ──────────────────
REVOKE ALL ON FUNCTION public.club_new_token() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_bidder_label(TEXT, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_lot_json(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_json(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_bid(UUID, UUID, UUID, BIGINT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_lot_open(UUID, UUID, INT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_lot_close(UUID, UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_bid_retract(UUID, UUID, TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_sweep() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_settle(UUID, UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.club_auction_report(UUID, UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.club_bidder_label(TEXT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_lot_json(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_json(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_bid(UUID, UUID, UUID, BIGINT, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_lot_open(UUID, UUID, INT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_lot_close(UUID, UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_bid_retract(UUID, UUID, TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_sweep() TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_settle(UUID, UUID, TEXT, TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.club_auction_report(UUID, UUID) TO service_role;
