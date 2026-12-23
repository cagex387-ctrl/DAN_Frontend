-- ─────────────────────────────────────────────────────────────────────────────
-- A lot's maker.
--
-- The guest page shows a lot the way a catalogue does: the piece, then who made it, then what it
-- is. "Leopard Series / By Satyam Sharma" - the credit is not a sentence inside the description, it
-- is its own line, set differently, and at a charity auction it is very often the whole reason the
-- lot sells. Putting it in `description` would mean every phone parsing a convention out of free
-- text, and the first lot entered without the convention would simply lose its artist.
--
-- One nullable column and one rebuilt view function. Nothing else moves: no constraint, no index,
-- no data. A lot entered before tonight has no maker and renders without the line.
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE public.club_auction_lots ADD COLUMN IF NOT EXISTS maker TEXT;

-- One shape for a lot, read by the admin panel, the screen, every phone and every SSE message, so
-- they cannot drift apart. Restated here in full - CREATE OR REPLACE FUNCTION takes the whole body,
-- and a lot shape assembled in two places is a lot shape that disagrees with itself by March.
CREATE OR REPLACE FUNCTION public.club_auction_lot_json(p_lot UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', l.id, 'auctionId', l.auction_id, 'clubId', l.club_id, 'position', l.position,
    'title', l.title, 'maker', l.maker, 'description', l.description,
    'hasImage', l.image_b64 IS NOT NULL,
    'startMinor', l.start_minor, 'incrementMinor', l.increment_minor,
    'status', l.status, 'opensAt', l.opens_at, 'closesAt', l.closes_at,
    'highMinor', l.high_minor, 'bidsCount', l.bids_count,
    -- What the phone should pre-fill. The first bid may equal the start price; after that it has to
    -- clear the increment.
    'nextMinor', CASE WHEN l.bids_count = 0 THEN l.start_minor ELSE l.high_minor + l.increment_minor END,
    'highBidder', (SELECT public.club_bidder_label(b.guest_name, b.bidder_no)
                     FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    -- So a phone can tell its own guest "you are winning". A card id grants nothing on its own:
    -- bidding needs the card CODE, which never leaves the database. The guest routes strip it even
    -- so - see guestLot() in backend/src/routes/bid.js - because the admin panel is the only reader
    -- with a reason to know which card is which.
    'highCardId', (SELECT b.card_id FROM public.club_auction_bids b WHERE b.id = l.high_bid_id),
    'serverTime', now())
  FROM public.club_auction_lots l WHERE l.id = p_lot;
$$;

REVOKE ALL ON FUNCTION public.club_auction_lot_json(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.club_auction_lot_json(UUID) TO service_role;
