-- ─────────────────────────────────────────────────────────────────────────────
-- Several pictures per lot.
--
-- A lot had exactly one photograph, on `club_auction_lots.image_b64`. One is not enough for the
-- thing a room is being asked to bid on: a painting has a front, a detail and a signature, and a
-- guest holding a phone wants to swipe between them.
--
-- A child table rather than image2/image3 columns. Three reasons, in order of how much they cost
-- when ignored: the order of the pictures is data, not column names; a fourth picture next season
-- is a row, not a migration; and a photograph is a few hundred kilobytes, so widening the lot row
-- would drag that weight into every query that reads a lot - including the one the big screen runs
-- several times a minute.
--
-- The existing picture is copied in at position 0. The old column is deliberately LEFT IN PLACE and
-- simply stops being read: dropping it is the one step in this migration that cannot be undone, and
-- it buys nothing tonight.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.club_auction_lot_images (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id     UUID NOT NULL REFERENCES public.club_auction_lots(id) ON DELETE CASCADE,
  club_id    UUID NOT NULL REFERENCES public.clubs(id) ON DELETE CASCADE,
  position   INT  NOT NULL,
  image_b64  TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (lot_id, position)
);

-- The screen and every phone ask "what are this lot's pictures" and nothing else.
CREATE INDEX IF NOT EXISTS club_auction_lot_images_lot ON public.club_auction_lot_images (lot_id, position);

ALTER TABLE public.club_auction_lot_images ENABLE ROW LEVEL SECURITY;

-- Carry the pictures that already exist across. Guarded so re-running the migration is harmless.
INSERT INTO public.club_auction_lot_images (lot_id, club_id, position, image_b64)
SELECT l.id, l.club_id, 0, l.image_b64
  FROM public.club_auction_lots l
 WHERE l.image_b64 IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM public.club_auction_lot_images i WHERE i.lot_id = l.id);

-- ── The lot shape, settled ─────────────────────────────────────────────────
-- One shape for a lot, read by the admin panel, the screen, every phone and every SSE message, so
-- they cannot drift apart. This is the third and final rebuild in this run of work; it carries the
-- `maker` added by 20261223 as well, so the definitive body lives in one place rather than being
-- reassembled from two migrations.
--
-- `hasImage` now means "has at least one", and keeps its name so that nothing reading it has to
-- change. `imageIds` is ids only, never the bytes: a lot list carrying three base64 photographs per
-- row is how you make the big screen crawl.
CREATE OR REPLACE FUNCTION public.club_auction_lot_json(p_lot UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', l.id, 'auctionId', l.auction_id, 'clubId', l.club_id, 'position', l.position,
    'title', l.title, 'maker', l.maker, 'description', l.description,
    'imageIds', COALESCE((SELECT jsonb_agg(i.id ORDER BY i.position)
                            FROM public.club_auction_lot_images i WHERE i.lot_id = l.id), '[]'::jsonb),
    'hasImage', EXISTS (SELECT 1 FROM public.club_auction_lot_images i WHERE i.lot_id = l.id),
    'startMinor', l.start_minor, 'incrementMinor', l.increment_minor,
    'status', l.status, 'opensAt', l.opens_at, 'closesAt', l.closes_at,
    'highMinor', l.high_minor, 'bidsCount', l.bids_count,
    -- What the phone should pre-fill. The first bid may equal the start price; after that it has to
    -- clear the increment.
    'nextMinor', CASE WHEN l.bids_count = 0 THEN l.start_minor ELSE l.high_minor + l.increment_minor END,
    'highBidder', (SELECT public.club_bidder_label(b.guest_name, b.bidder_no)
                     FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    -- The table the leading bid came from, denormalised onto the bid when it was placed. The room
    -- is told "Rohit S. · T5" - a public name and a public table, in a public auction. It is still
    -- never the card code and never the phone number.
    'highTable', (SELECT b.table_label FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    -- So a phone can tell its own guest "you are winning". A card id grants nothing on its own:
    -- bidding needs the card CODE, which never leaves the database. The guest routes strip it even
    -- so - see guestLot() in backend/src/routes/bid.js.
    'highCardId', (SELECT b.card_id FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    'serverTime', now())
  FROM public.club_auction_lots l WHERE l.id = p_lot;
$$;

REVOKE ALL ON FUNCTION public.club_auction_lot_json(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_auction_lot_json(UUID) TO service_role;
