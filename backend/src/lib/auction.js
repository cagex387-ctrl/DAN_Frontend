import { supabase } from './supabase.js';
import { audit } from './audit.js';
import { publishAuction } from './live.js';
import { fmtMinor, rpc } from './club.js';

// The silent auction's server half: outcome mapping, the one place that pushes a change onto the
// live stream, and the ticker that ends a lot when its clock runs out.
//
// NOTHING IN HERE TOUCHES club_cards. Auction money is settled separately from the bar tab, which
// is both what the venue asked for and the reason the "scan a card and you are in" identification
// model is safe enough to run: there is no code path from a bid to somebody's prepaid balance.

/** An `outcome` from a club_auction_* function, as the HTTP status the route should answer with. */
const STATUS = {
  ok: 200,
  invalid: 400,
  not_found: 404,
  not_live: 409,
  not_openable: 409,
  already_live: 409,
  closed: 409,
  too_low: 409,
  not_eligible: 403,
};
export const statusFor = (outcome) => STATUS[outcome] ?? 500;

const MESSAGES = {
  not_found: 'That lot is no longer there',
  not_live: 'That lot is not up for bidding',
  not_openable: 'That lot cannot be opened from where it is',
  already_live: 'Another lot is still up. Close it before opening this one.',
  closed: 'Bidding on that lot has closed',
  too_low: 'Somebody has already bid at least that much',
  not_eligible: 'That card cannot bid. It has to be an active card seated at a table.',
};

/**
 * What a bidder is called anywhere a guest or a camera can see it: first name and initial, or their
 * bidder number when the card carries no name.
 *
 * Mirrors club_bidder_label() in the migration. It exists in both places because the database needs
 * it inside the bid function and the routes need it when listing bids straight out of a table - but
 * the rule is one rule, so a change has to be made in both, and the db test asserts the SQL side.
 */
export const bidderLabel = (name, no) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  // A nameless card before its first bid has no number yet: "Guest", never "Bidder 0".
  if (!parts.length) return no ? `Bidder ${no}` : 'Guest';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
};

export function failure(r) {
  const { outcome, message, ...rest } = r || {};
  return { error: message || MESSAGES[outcome] || 'The request could not be completed', code: outcome, ...rest };
}

/**
 * Push a change onto the live stream.
 *
 * Every write goes through here rather than each route calling publishAuction itself, because the
 * screen going stale is invisible from the server - nobody gets an error, the room just watches a
 * number that stopped being true. One funnel means a new route cannot forget.
 */
export const announce = (auctionId, type, payload) => publishAuction(auctionId, type, payload);

/** Place a bid. Called by the guest route only; the staff side never bids. */
export async function placeBid({ req, clubId, lotId, cardId, amountMinor, requestId }) {
  const r = await rpc('club_auction_bid', {
    p_club: clubId,
    p_lot: lotId,
    p_card: cardId,
    p_amount: amountMinor,
    p_request: requestId || null,
    p_ip: req?.ip || null,
    p_ua: req?.headers?.['user-agent'] || null,
    // Safe to retry a dropped socket only because the bid carries a request id: the function
    // recognises the replay and returns the first bid instead of placing a second.
  }, { retryable: !!requestId });

  if (r.outcome === 'ok' && !r.retry) {
    announce(r.lot?.auctionId, 'bid', {
      lot: r.lot,
      bidderLabel: r.bidderLabel,
      // The room is told which table bid, alongside the name. Public in a public auction, and
      // already denormalised onto the bid row - unlike the card code, which never leaves here.
      bidderTable: r.lot?.highTable || null,
      amountMinor: r.amountMinor,
      extended: r.extended,
    });
    if (r.extended) announce(r.lot?.auctionId, 'extended', { lot: r.lot });
    audit('AUCTION_BID', {
      req,
      clubId,
      message: `${r.bidderLabel} bid ${fmtMinor(r.amountMinor)} on "${r.lot?.title}"${r.extended ? ' (clock extended)' : ''}`,
      meta: { lotId, bidId: r.bidId, amountMinor: r.amountMinor, bidderNo: r.bidderNo },
    });
  }
  return r;
}

/** Open a lot for a window of seconds. Admin only. */
export async function openLot({ req, user, clubId, lotId, seconds }) {
  const r = await rpc('club_auction_lot_open', {
    p_club: clubId, p_lot: lotId, p_seconds: seconds,
    p_actor: user?.id || null, p_actor_name: user?.displayName || user?.username || null,
  });
  if (r.outcome === 'ok') {
    announce(r.auctionId, 'lot', { lot: r.lot, opened: true });
    audit('AUCTION_LOT_OPEN', {
      req, clubId,
      message: `Lot "${r.lot?.title}" opened for ${r.secondsOpen}s from ${fmtMinor(r.lot?.startMinor ?? 0)}`,
      meta: { lotId, secondsOpen: r.secondsOpen },
    });
  }
  return r;
}

/**
 * What the room may be told about a winner.
 *
 * club_auction_lot_close returns the winner's card code and full name, because the settlement and
 * the audit line both need them. NONE of that may go on the bus: the auction stream is read by the
 * big screen in the room and by any staff phone that can view the club, and a card code is the
 * only credential needed to bid as somebody else. Only the public label - "Rohit S." - and the
 * hammer price leave this function.
 */
const publicWinner = (w, amountMinor) => (w ? { label: w.label, amountMinor } : null);

/** Close a lot: sold to the high bidder, or unsold. */
export async function closeLot({ req, user, clubId, lotId }) {
  const r = await rpc('club_auction_lot_close', {
    p_club: clubId, p_lot: lotId,
    p_actor: user?.id || null, p_actor_name: user?.displayName || user?.username || null,
  });
  if (r.outcome === 'ok') {
    announce(r.auctionId, 'lot', {
      lot: r.lot, closed: true, sold: r.sold, winner: publicWinner(r.winner, r.amountMinor),
    });
    audit('AUCTION_LOT_CLOSE', {
      req, clubId,
      message: r.sold
        ? `Lot "${r.lot?.title}" sold to ${r.winner?.guestName || r.winner?.label} for ${fmtMinor(r.amountMinor)}`
        : `Lot "${r.lot?.title}" closed with no bids`,
      meta: { lotId, sold: r.sold, amountMinor: r.amountMinor, settlementId: r.settlementId },
    });
  }
  return r;
}

/** Take a bid back off a lot, restoring whoever was legitimately second. */
export async function retractBid({ req, user, clubId, bidId, reason }) {
  const r = await rpc('club_auction_bid_retract', {
    p_club: clubId, p_bid: bidId, p_reason: reason || null,
    p_actor: user?.id || null, p_actor_name: user?.displayName || user?.username || null,
  });
  if (r.outcome === 'ok' && !r.retry) {
    announce(r.auctionId, 'bid', { lot: r.lot, retracted: true });
    // warn, not info: taking a bid off a live lot changes who is winning in front of a room.
    audit('AUCTION_BID_RETRACT', {
      req, clubId, level: 'warn',
      message: `A bid on "${r.lot?.title}" was retracted${reason ? ` - ${reason}` : ''}`
        + `${r.restored ? `; the lot is back to ${fmtMinor(r.lot?.highMinor ?? 0)}` : '; the lot has no bids left'}`,
      meta: { bidId, restored: r.restored },
    });
  }
  return r;
}

// ── The clock ──────────────────────────────────────────────────────────────
let timer = null;

/**
 * Ends lots whose window has run out.
 *
 * The close itself is done in the database (`club_auction_sweep`), not here, so that a lot ends
 * exactly once even if two app containers are both ticking, and still ends on time if the one that
 * opened it has died.
 *
 * Every two seconds. A silent auction is decided in its last few seconds, and a screen that says
 * 0:00 for another half-minute while bids still land is the version of this feature that gets an
 * argument at the till.
 */
export function startAuctionClock(everyMs = 2000) {
  const tick = async () => {
    try {
      const { data, error } = await supabase.rpc('club_auction_sweep');
      if (error) throw error;
      for (const r of data?.closed || []) {
        announce(r.auctionId, 'lot', {
          lot: r.lot, closed: true, sold: r.sold, winner: publicWinner(r.winner, r.amountMinor),
        });
        audit('AUCTION_LOT_CLOSE', {
          clubId: r.lot?.clubId,
          message: r.sold
            ? `Lot "${r.lot?.title}" closed on the clock, sold for ${fmtMinor(r.amountMinor)}`
            : `Lot "${r.lot?.title}" closed on the clock with no bids`,
          meta: { lotId: r.lot?.id, sold: r.sold, settlementId: r.settlementId },
        });
      }
    } catch (e) {
      // Logged, never thrown: a failed sweep must not take the server down, and the next tick
      // retries it two seconds later anyway.
      console.error('[auction] sweep:', e.message);
    } finally {
      timer = setTimeout(tick, everyMs);
      timer.unref?.();
    }
  };
  timer = setTimeout(tick, everyMs);
  timer.unref?.();
}

export const stopAuctionClock = () => { if (timer) clearTimeout(timer); timer = null; };
