import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { supabase } from '../lib/supabase.js';
import { signBidToken, requireBidder } from '../middleware/auth.js';
import { wrap, HttpError } from '../lib/http.js';
import { normalizeCardCode, rpc } from '../lib/club.js';
import { auctionBus } from '../lib/live.js';
import { emitClubAlert } from '../lib/alerts.js';
import { statusFor, failure, bidderLabel, placeBid } from '../lib/auction.js';
import { config } from '../config.js';
import { audit } from '../lib/audit.js';
import jwt from 'jsonwebtoken';
import { sendPicture } from '../lib/picture.js';

// The guest half of the silent auction: the only routes in this server a person without a staff
// account can reach. Mounted at /api/bid.
//
// THE THREAT MODEL, STATED PLAINLY. A guest is identified by scanning their club card, and the card
// code is the only secret involved - no PIN, no OTP. That is a deliberate choice for the sake of a
// queue of people who just want to bid, and it is tolerable only because of what is NOT reachable
// from here: auction money is settled separately from the bar tab, so there is no code path from
// anything below to a card's prepaid balance. The worst a stolen code buys is a bid in somebody
// else's name, which is recorded with its IP, is retractable by an admin, and is settled face to
// face at the till.
//
// What narrows it further:
//   - a session needs the table's QR token as well as the card, so the bidder is in the room;
//   - the card has to be active AND currently seated, so it is a guest here tonight;
//   - the session rate limit below is the brute-force ceiling on guessing a card code.
const router = express.Router();

// Deliberately tight. This is the only place a card code can be tried, and a venue's codes may well
// be sequential, so this is what stands between a bored guest and reading the room's card numbers.
const sessionLimiter = rateLimit({
  windowMs: 60_000,
  // Twelve a minute per IP in production, and that number is the brute-force ceiling on guessing a
  // card code - it should not be raised there.
  //
  // Off production it is loosened, because the end-to-end suite is itself a single IP making seven
  // of these calls in one file while other files run alongside it. It was tripping its own limiter
  // perhaps one run in four and failing an unrelated assertion with a 429 where it expected a 404,
  // which reads as a flaky test rather than as the limiter doing its job.
  limit: config.isProd ? 12 : 200,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many tries. Wait a minute, then scan your card again.' },
});

// Per card, not per IP: everyone at the table is behind one venue router, so an IP bucket would let
// one enthusiastic bidder lock out the whole room.
const bidLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  keyGenerator: (req) => req.bidder?.cardId || ipKeyGenerator(req.ip),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'That is a lot of bids in a minute. Take a breath.' },
});

/** The auction currently running at a club, if any, with its live lot. */
async function currentAuction(clubId) {
  const { data, error } = await supabase.from('club_auctions')
    .select('id').eq('club_id', clubId).eq('status', 'live')
    .order('created_at', { ascending: false }).limit(1);
  if (error) throw error;
  if (!data?.length) return null;
  return rpc('club_auction_json', { p_auction: data[0].id });
}

/** Only the lot that is actually up. A guest has no business reading the rest of the queue. */
const liveLot = (auction) => (auction?.lots || []).find((l) => l.status === 'live') || null;

/** A lot as a guest may see it. `highCardId` is how the server works out who is winning; it is not
 *  something a guest needs, and left in it would let one phone tell that the same stranger is top of
 *  lot 3 and lot 7. The phone is told `winning` instead, which is the only part that is its business. */
const guestLot = (lot) => {
  if (!lot) return null;
  const { highCardId, ...rest } = lot;   // eslint-disable-line no-unused-vars
  return rest;
};

/** What a guest is allowed to know about the auction: the lot in front of them, and nothing else. */
function guestView(auction, cardId) {
  const lot = liveLot(auction);
  return {
    auction: auction ? { id: auction.id, title: auction.title, serverTime: auction.serverTime } : null,
    lot: guestLot(lot),
    winning: !!lot && lot.highCardId === cardId,
    // How many lots are waiting, and nothing else about them: with none up yet this is what lets the
    // phone say "the auction is about to start". A count, never the titles - the queue stays the
    // auctioneer's.
    queuedLots: lot ? 0 : (auction?.lots || []).filter((l) => l.status === 'queued').length,
    serverTime: auction?.serverTime || new Date().toISOString(),
  };
}

// ── Gold cards only ────────────────────────────────────────────────────────
// The auction is a Gold-card privilege. A Silver card (or one issued before tiers existed) may use
// this page for its bill and to call a waiter, but it never sees the lot, the stream or a picture,
// and it can never bid. Read from the database on every request rather than baked into the session
// token, because a card's tier can be changed at the counter at any time.
const GOLD_ONLY = 'The auction is for Gold card holders. Ask at the counter about upgrading your card.';
async function isGold(cardId) {
  const { data, error } = await supabase.from('club_cards').select('tier').eq('id', cardId).maybeSingle();
  if (error) throw error;
  return data?.tier === 'gold';
}
const requireGold = wrap(async (req, res, next) => {
  if (!(req.bidder.tier !== undefined ? req.bidder.tier === 'gold' : await isGold(req.bidder.cardId))) {
    return res.status(403).json({ error: GOLD_ONLY, code: 'gold_only' });
  }
  next();
});
/** What a card that may not take part sees in place of the auction: nothing of it. */
const noAuction = () => ({
  auction: null, lot: null, winning: false, mine: [], result: null,
  auctionAccess: false, serverTime: new Date().toISOString(),
});

/**
 * The lot that sold most recently, as THIS phone should hear about it: whether this card won it, and
 * whether it bid on it at all. The winner gets a congratulations; everyone else a thank-you. Worked
 * out here because only the server knows whose card the winning bid came from - the card id itself
 * still never leaves.
 */
async function lastResult(auction, cardId) {
  const sold = (auction?.lots || []).filter((l) => l.status === 'sold')
    .sort((a, b) => new Date(b.closesAt) - new Date(a.closesAt))[0];
  if (!sold) return null;
  const { data, error } = await supabase.from('club_auction_bids').select('id')
    .eq('lot_id', sold.id).eq('card_id', cardId).limit(1);
  if (error) throw error;
  return {
    lotId: sold.id, title: sold.title, amountMinor: sold.highMinor,
    winner: sold.highBidder || null, table: sold.highTable || null,
    hasImage: !!sold.hasImage, imageIds: sold.imageIds || [], closedAt: sold.closesAt,
    won: sold.highCardId === cardId, bid: !!data?.length,
  };
}

// ── Getting in ─────────────────────────────────────────────────────────────
// POST /api/bid/session  { tableToken, cardCode }
router.post('/session', sessionLimiter, wrap(async (req, res) => {
  const token = String(req.body?.tableToken || '').trim();
  const code = normalizeCardCode(req.body?.cardCode);
  if (!/^[0-9a-f]{32}$/.test(token)) throw new HttpError(400, 'Scan the QR code on your table to start');
  if (!code) throw new HttpError(400, 'Scan your card');

  const { data: table, error: tErr } = await supabase.from('club_tables')
    .select('id, club_id, label, active').eq('bid_token', token).maybeSingle();
  if (tErr) throw tErr;
  if (!table || !table.active) throw new HttpError(404, 'That table code is not in use. Ask a member of staff.');

  const { data: card, error: cErr } = await supabase.from('club_cards')
    .select('id, status, table_id, guest_name, tier, opened_at').eq('club_id', table.club_id).eq('card_code', code).maybeSingle();
  if (cErr) throw cErr;
  // One message for "no such card" and for "that card cannot bid", on purpose: telling a stranger
  // which codes exist is exactly the information that makes guessing them worth doing.
  if (!card || card.status !== 'active' || !card.table_id) {
    throw new HttpError(403, 'That card cannot bid. Ask a member of staff to seat it at a table.');
  }

  const gold = card.tier === 'gold';
  const auction = gold ? await currentAuction(table.club_id) : null;
  const bidderNo = auction
    ? (await supabase.from('club_auction_bidders').select('bidder_no')
        .eq('auction_id', auction.id).eq('card_id', card.id).maybeSingle()).data?.bidder_no
    : null;

  res.json({
    token: signBidToken({ cardId: card.id, clubId: table.club_id, tableId: table.id, openedAt: card.opened_at }),
    guest: {
      cardId: card.id,
      // The guest's own first name is theirs to see; the public label is what the room sees.
      name: card.guest_name || null,
      label: bidderLabel(card.guest_name, bidderNo),
      tableLabel: table.label,
      tier: card.tier || null,
    },
    ...(gold ? { ...guestView(auction, card.id), auctionAccess: true } : noAuction()),
  });
}));

// ── Calling for service ────────────────────────────────────────────────────
// Deliberately above requireBidder: a guest who wants a waiter has not necessarily scanned a card,
// and making them do so to ask for one would be a strange thing to insist on. The only credential
// is the table's QR token, so this gets its own limiter - and the one-open-call-per-table rule
// lives in a partial unique index, not here, so four impatient taps are one call on the floor.
const serviceLimiter = rateLimit({
  windowMs: 60_000,
  limit: 6,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.tableToken || '').slice(0, 16)}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Someone is already on their way. Give them a moment.' },
});

const CALL_KINDS = ['service', 'auction', 'bill', 'topup'];
const CALL_MESSAGES = {
  service: (t) => `Table ${t} is asking for service`,
  bill: (t) => `Table ${t} is asking for the bill`,
  topup: (t) => `Table ${t} wants a top-up at the table`,
  auction: (t) => `Table ${t} needs help with the auction`,
};

router.post('/service', serviceLimiter, wrap(async (req, res) => {
  const token = String(req.body?.tableToken || '').trim();
  if (!/^[0-9a-f]{32}$/.test(token)) throw new HttpError(400, 'Scan the QR code on your table first');

  // What the table wants: a waiter (the default), the bill, a top-up at the table, or the auction
  // team. p_kind is only sent when it is not a plain service call, so that one works whatever
  // version of the database function is deployed.
  const kind = CALL_KINDS.includes(req.body?.kind) ? req.body.kind : 'service';
  let r = await rpc('club_service_call', kind === 'service' ? { p_token: token } : { p_token: token, p_kind: kind });
  // A database that predates the bill / top-up kinds says 'invalid'. The guest must still be heard:
  // it goes through as an ordinary service call, and the banner says what they actually asked for.
  if (r.outcome === 'invalid' && kind !== 'service') r = await rpc('club_service_call', { p_token: token });
  if (r.outcome !== 'ok') throw new HttpError(404, 'That table code is not in use. Ask a member of staff.');

  // The banner. The durable record is the row the function just wrote; this is only the nudge,
  // and it is fine for it to be missed - the badge on the table tile / the auction panel is not.
  if (!r.already) {
    emitClubAlert(kind === 'auction' ? 'CLUB_AUCTION_HELP' : 'CLUB_SERVICE_CALL', {
      clubId: r.clubId,
      level: 'warn',
      message: CALL_MESSAGES[kind](r.call.tableLabel),
    });
  }
  res.json({ ok: true, already: !!r.already, tableLabel: r.call.tableLabel });
}));

// POST /api/bid/problem  { tableToken?, where, message, status? }
//
// Something went wrong on a guest's phone during the auction - a bid that would not go through, a
// page that could not reach the server, a card that would not scan in. The guest sees the message;
// without this, the auctioneer never would. Recorded in the audit log (level warn) and listed on the
// auction panel, so "it would not let me bid" can be looked at while the guest is still standing
// there. Works before a card is scanned too (tableToken alone), because that is where most of the
// trouble starts. Rate-limited, and the text is clipped: it is a report, not a channel.
const problemLimiter = rateLimit({
  windowMs: 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.tableToken || req.headers.authorization || '').slice(-16)}`,
  message: { error: 'Too many reports' },
});
router.post('/problem', problemLimiter, wrap(async (req, res) => {
  let bidder = null;
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) {
    try {
      const d = jwt.verify(h.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
      if (d.kind === 'bid' && d.clubId) bidder = d;
    } catch { /* an expired session is itself worth reporting - fall back to the table */ }
  }
  let table = null;
  const token = String(req.body?.tableToken || '').trim();
  if (/^[0-9a-f]{32}$/.test(token)) {
    const { data } = await supabase.from('club_tables').select('id, club_id, label').eq('bid_token', token).maybeSingle();
    table = data || null;
  }
  const clubId = bidder?.clubId || table?.club_id;
  if (!clubId) return res.status(204).end();   // nothing to attach it to; not worth an error

  let who = null;
  if (bidder?.cardId) {
    const { data } = await supabase.from('club_cards').select('guest_name').eq('id', bidder.cardId).maybeSingle();
    who = data?.guest_name ? bidderLabel(data.guest_name, null) : null;
  }
  const where = String(req.body?.where || 'auction').slice(0, 40);
  const message = String(req.body?.message || 'Something went wrong').slice(0, 240);
  const status = Number.isInteger(req.body?.status) ? req.body.status : null;
  const tableLabel = table?.label || null;
  audit('AUCTION_GUEST_ERROR', {
    level: 'warn', req, clubId,
    message: `${tableLabel ? `Table ${tableLabel}` : 'A guest'}${who ? ` (${who})` : ''} - ${where}: ${message}`,
    meta: { where, status, tableLabel, who, cardId: bidder?.cardId || null, ua: String(req.headers['user-agent'] || '').slice(0, 160) },
  });
  res.status(204).end();
}));

router.use(requireBidder);

// A session belongs to one guest's night on a card, not to the card for ever. Cards are reused: a
// closed card is handed to somebody else, and the phone of the person who had it before still holds
// a token (it is kept across a closed browser) that would otherwise go on working for six hours -
// seeing the new holder's bill and bidding on their money. So every request checks the card is still
// open on the same tab the session was started on. A token from before this check has no tab and is
// refused the same way, which costs a guest one rescan.
const SESSION_GONE = 'That bidding session has expired. Scan your card again.';
router.use(wrap(async (req, res, next) => {
  const { data: card, error } = await supabase.from('club_cards')
    .select('id, status, opened_at, tier').eq('id', req.bidder.cardId).eq('club_id', req.bidder.clubId).maybeSingle();
  if (error) throw error;
  const sameTab = card && req.bidder.openedAt && new Date(card.opened_at).getTime() === new Date(req.bidder.openedAt).getTime();
  if (!card || card.status !== 'active' || !sameTab) return res.status(401).json({ error: SESSION_GONE });
  req.bidder.tier = card.tier || null;
  next();
}));

// ── Bidding ────────────────────────────────────────────────────────────────
router.get('/state', wrap(async (req, res) => {
  if (req.bidder.tier !== 'gold') return res.json(noAuction());
  const auction = await currentAuction(req.bidder.clubId);
  const view = guestView(auction, req.bidder.cardId);
  // Their own bids on the lot in front of them, so the phone can say "you bid ₹12,000" after a
  // reconnect rather than losing the thread.
  let mine = [];
  if (view.lot) {
    const { data, error } = await supabase.from('club_auction_bids')
      .select('id, amount_minor, status, created_at')
      .eq('lot_id', view.lot.id).eq('card_id', req.bidder.cardId)
      .order('created_at', { ascending: false }).limit(20);
    if (error) throw error;
    mine = (data || []).map((b) => ({ id: b.id, amountMinor: b.amount_minor, status: b.status, at: b.created_at }));
  }
  res.json({ ...view, mine, result: await lastResult(auction, req.bidder.cardId), auctionAccess: true });
}));

// ── The guest's own bill ───────────────────────────────────────────────────
// GET /api/bid/bill - the "My bill" tab: what is on this guest's card, what their table has
// ordered tonight, what has been settled, and any lot they won (paid separately, at the counter).
//
// What a tablemate may see of each other is what is already on the table in front of them: a
// first name and initial, and the items. Never a card code and never a phone number - not even
// the guest's own code, because a screenshot of this page is easy to share and the code is the
// one secret that lets someone bid as them.
const shortName = (name) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[1][0].toUpperCase()}.`;
};
const itemsOf = (o) => (o.club_order_items || []).map((i) => ({
  name: i.name, qty: i.qty, unitMinor: i.unit_price_minor, lineMinor: i.line_minor,
}));

router.get('/bill', wrap(async (req, res) => {
  const { cardId, clubId } = req.bidder;
  const { data: me, error } = await supabase.from('club_cards')
    .select('id, status, table_id, guest_name, opened_at, closed_at, loaded_minor, billed_minor, held_minor, balance_minor, available_minor')
    .eq('id', cardId).eq('club_id', clubId).maybeSingle();
  if (error) throw error;
  if (!me) throw new HttpError(401, 'That bidding session has expired. Scan your card again.');
  const since = me.opened_at;    // this tab only: a reused card does not show the last holder's night

  // The people at the table now, in the order they sat down - the same order the floor uses.
  let mates = [];
  let table = null;
  if (me.table_id) {
    const [t, c] = await Promise.all([
      supabase.from('club_tables').select('id, label, seats').eq('id', me.table_id).maybeSingle(),
      supabase.from('club_cards').select('id, guest_name, opened_at, seated_at')
        .eq('table_id', me.table_id).eq('status', 'active').order('seated_at', { ascending: true, nullsFirst: false }),
    ]);
    if (t.error) throw t.error;
    if (c.error) throw c.error;
    table = t.data;
    mates = c.data || [];
  }
  if (!mates.some((m) => m.id === me.id)) mates.push({ id: me.id, guest_name: me.guest_name, opened_at: me.opened_at });
  const labelOf = new Map(mates.map((m, i) => [m.id, m.id === me.id ? 'You' : (shortName(m.guest_name) || `Guest ${i + 1}`)]));

  const [orders, ledger, bills, wins, settings] = await Promise.all([
    supabase.from('club_orders')
      .select('id, card_id, status, total_minor, created_at, billed_at, club_order_items(name, qty, unit_price_minor, line_minor)')
      .in('card_id', mates.map((m) => m.id)).neq('status', 'void')
      .order('created_at', { ascending: false }).limit(300),
    supabase.from('club_ledger').select('id, kind, amount_minor, method, created_at')
      .eq('card_id', me.id).gte('created_at', since).order('id', { ascending: false }).limit(50),
    supabase.from('club_bill_allocations')
      .select('amount_minor, created_at, club_bills(id, amount_minor, orders_count, created_at)')
      .eq('card_id', me.id).gte('created_at', since).order('created_at', { ascending: false }).limit(50),
    supabase.from('club_auction_settlements')
      .select('id, amount_minor, status, created_at, paid_at, club_auction_lots(title)')
      .eq('card_id', me.id).gte('created_at', since).order('created_at', { ascending: false }),
    supabase.from('club_settings').select('currency').eq('club_id', clubId).maybeSingle(),
  ]);
  for (const r of [orders, ledger, bills, wins]) if (r.error) throw r.error;

  // Each tablemate's orders count from when THEIR card was opened, for the same reason as above.
  const openedAt = new Map(mates.map((m) => [m.id, new Date(m.opened_at || 0).getTime()]));
  const tonight = (orders.data || []).filter((o) => new Date(o.created_at).getTime() >= (openedAt.get(o.card_id) || 0));
  const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);

  res.json({
    currency: settings.data?.currency || 'INR',
    me: {
      label: shortName(me.guest_name), status: me.status,
      loadedMinor: me.loaded_minor, billedMinor: me.billed_minor, heldMinor: me.held_minor,
      balanceMinor: me.balance_minor, availableMinor: me.available_minor,
      openedAt: me.opened_at, closedAt: me.closed_at,
    },
    table: table && {
      label: table.label, seats: table.seats,
      openMinor: sum(tonight.filter((o) => o.status === 'open'), (o) => o.total_minor),
      billedMinor: sum(tonight.filter((o) => o.status === 'billed'), (o) => o.total_minor),
      guests: mates.map((m) => {
        const mine = tonight.filter((o) => o.card_id === m.id);
        return {
          label: labelOf.get(m.id), isMe: m.id === me.id,
          openMinor: sum(mine.filter((o) => o.status === 'open'), (o) => o.total_minor),
          billedMinor: sum(mine.filter((o) => o.status === 'billed'), (o) => o.total_minor),
        };
      }),
    },
    orders: tonight.map((o) => ({
      id: o.id, who: labelOf.get(o.card_id) || 'Guest', isMine: o.card_id === me.id,
      status: o.status, totalMinor: o.total_minor, at: o.created_at, billedAt: o.billed_at, items: itemsOf(o),
    })),
    topups: (ledger.data || []).filter((l) => l.kind === 'topup')
      .map((l) => ({ id: l.id, amountMinor: l.amount_minor, method: l.method, at: l.created_at })),
    bills: (bills.data || []).map((a) => ({
      id: a.club_bills?.id, amountMinor: a.amount_minor, billTotalMinor: a.club_bills?.amount_minor,
      shared: a.club_bills?.amount_minor !== a.amount_minor, items: a.club_bills?.orders_count,
      at: a.club_bills?.created_at || a.created_at,
    })),
    wins: (wins.data || []).map((w) => ({
      id: w.id, title: w.club_auction_lots?.title || 'Auction lot', amountMinor: w.amount_minor,
      status: w.status, at: w.created_at, paidAt: w.paid_at,
    })),
  });
}));

// The lot's picture. A separate request rather than the data URL inline in /state, because /state is
// re-read on every reconnect and on every bid, and a 300KB photo riding along each time is the
// difference between a page that works on venue wifi and one that does not.
//
// Scoped to the guest's own club, not to the live lot: a lot that closes while the picture is in
// flight should still arrive, or the celebration shows a broken image.

// One of the lot's pictures, by id. The ids come down in the lot JSON; the bytes come from here.
router.get('/lot/:lotId/image/:imageId', requireGold, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auction_lot_images')
    .select('image_b64').eq('id', req.params.imageId).eq('lot_id', req.params.lotId)
    .eq('club_id', req.bidder.clubId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'That picture is not there');
  sendPicture(res, data.image_b64);
}));

// The first picture, for anything that just wants "the photo of this lot".
router.get('/lot/:lotId/image', requireGold, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auction_lot_images')
    .select('image_b64').eq('lot_id', req.params.lotId).eq('club_id', req.bidder.clubId)
    .order('position').limit(1).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'That lot has no picture');
  sendPicture(res, data.image_b64);
}));

// POST /api/bid/place  { lotId, amountMinor, requestId }
router.post('/place', bidLimiter, requireGold, wrap(async (req, res) => {
  const lotId = String(req.body?.lotId || '');
  const amount = Number(req.body?.amountMinor);
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, 'That is not an amount I can read');
  if (amount > 1_000_000_00) throw new HttpError(400, 'That bid is too large');

  const r = await placeBid({
    req,
    clubId: req.bidder.clubId,
    lotId,
    cardId: req.bidder.cardId,
    amountMinor: amount,
    requestId: req.body?.requestId,
  });
  if (r.outcome !== 'ok') {
    // A rejection often carries the lot as it now stands - "somebody got there first, the price is
    // X". The phone used to work out `winning` from the lot's card id; now that the card id does not
    // leave the server, the answer comes with the refusal.
    const f = failure(r);
    return res.status(statusFor(r.outcome)).json(f.lot
      ? { ...f, lot: guestLot(f.lot), winning: f.lot.highCardId === req.bidder.cardId }
      : f);
  }
  res.json({ ...r, lot: guestLot(r.lot), winning: r.lot?.highCardId === req.bidder.cardId });
}));

// ── The live stream, guest side ────────────────────────────────────────────
// Same bus the screen and the admin panel read. A guest sees exactly the same messages the room
// does, which is the point of a public auction - and those messages carry a bidder's label, never
// a card code.
router.get('/live', requireGold, wrap(async (req, res) => {
  const auction = await currentAuction(req.bidder.clubId);
  if (!auction) throw new HttpError(409, 'There is no auction running just now');

  res.set({
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  res.write(`event: hello\ndata: ${JSON.stringify({ serverTime: new Date().toISOString() })}\n\n`);

  // The bus is shared with the staff panel and the big screen, and the messages on it carry the
  // full lot - including the winning card id. Stripping it from /state and leaving it on the stream
  // would have been no protection at all, since the stream is where a phone spends the evening.
  const push = (m) => res.write(`event: ${m.type}\ndata: ${JSON.stringify(m.lot ? { ...m, lot: guestLot(m.lot) } : m)}\n\n`);
  auctionBus.on(auction.id, push);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); auctionBus.off(auction.id, push); });
}));

export default router;
