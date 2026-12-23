import express from 'express';
import { randomUUID } from 'node:crypto';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { canViewClub, canBillClub, canTopUpClub, canAdminClub, canAuditClub, canRunAuction } from '../lib/access.js';
import { wrap, HttpError, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { sendCsv } from '../lib/csv.js';
import { auctionBus } from '../lib/live.js';
import { readAmount, rpc, fmtMinor } from '../lib/club.js';
import { statusFor, failure, bidderLabel, openLot, closeLot, retractBid } from '../lib/auction.js';
import { readPicture, sendPicture } from '../lib/picture.js';

// The staff half of the silent auction, mounted at /api/clubs. The guest half is routes/bid.js and
// shares nothing with this file but the database - no gate here is reachable without a staff login.
const router = express.Router();

const gate = (allowed, what) => (req, res, next) => {
  if (!allowed(req.user, req.params.clubId)) {
    return res.status(403).json({ error: `Forbidden: you may not ${what} at this club` });
  }
  next();
};
// Running the auction: opening a lot and closing one decide money in front of a room, so it is an
// admin or the `auctioneer` hired to do exactly this - never a waiter doing half of it.
const runsAuction = gate(canRunAuction, 'run the auction');
// Club ADMIN proper, for the things that are not the auction even though they live in this file:
// the table QR sheet is floor administration and stays where it was.
const isAdmin = gate(canAdminClub, 'administer this club');
// The auction's own figures. An auctioneer reads these; so does an owner or an accountant.
const canAudit = gate((u, c) => canAuditClub(u, c) || canRunAuction(u, c), 'see this club\'s records');
// Watching is not running: the screen in the room, and any staff phone, only need to see the floor.
const canWatch = gate((u, c) => canViewClub(u, c) || canRunAuction(u, c), 'see the club floor');
// Taking the hammer price is the till's job, a biller's, an owner's - and the auctioneer's, who
// has every auction power an admin has. It is auction money, which never touches a bar card.
const canSettle = gate(
  (u, c) => canAdminClub(u, c) || canTopUpClub(u, c) || canBillClub(u, c) || canRunAuction(u, c),
  'take an auction payment',
);

router.use('/:clubId', requireAuth, requireUuidParams('clubId'));

// Opening, closing and retracting all change what a room full of people is looking at. The same
// reasoning as the floor's money limiter: a tighter bucket bounds what a careless or stolen admin
// account can do to a live auction before anybody reads the log.
const auctionLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  keyGenerator: (req) => `${req.user?.id || ipKeyGenerator(req.ip)}:${req.params.clubId}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many auction changes in a minute. Slow down and check the last one landed.' },
});

const send = (res, r) => (r.outcome === 'ok' ? res.json(r) : res.status(statusFor(r.outcome)).json(failure(r)));

/** The auction, or 404. Scoped to the club in the URL so one club cannot read another's. */
async function findAuction(clubId, auctionId) {
  const { data, error } = await supabase.from('club_auctions')
    .select('id, club_id, title, status').eq('id', auctionId).eq('club_id', clubId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Auction not found at this club');
  return data;
}

/** A lot, with the club checked through its auction rather than trusted from the URL. */
async function findLot(clubId, lotId) {
  const { data, error } = await supabase.from('club_auction_lots')
    .select('id, auction_id, club_id, title, status').eq('id', lotId).eq('club_id', clubId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Lot not found at this club');
  return data;
}

// ── The auctions ───────────────────────────────────────────────────────────
router.get('/:clubId/auctions', canWatch, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auctions')
    .select('id, title, status, snipe_seconds, session_id, created_at, created_by_name, closed_at')
    .eq('club_id', req.params.clubId).order('created_at', { ascending: false }).limit(50);
  if (error) throw error;
  res.json({
    auctions: (data || []).map((a) => ({
      id: a.id, title: a.title, status: a.status, snipeSeconds: a.snipe_seconds,
      sessionId: a.session_id, createdAt: a.created_at, createdByName: a.created_by_name,
      closedAt: a.closed_at,
    })),
    serverTime: new Date().toISOString(),
  });
}));

// The whole auction with its lots - what the admin panel and the big screen both load, and what
// they fall back to whenever the live stream drops.
router.get('/:clubId/auctions/:auctionId', requireUuidParams('auctionId'), canWatch, wrap(async (req, res) => {
  await findAuction(req.params.clubId, req.params.auctionId);
  res.json({ auction: await rpc('club_auction_json', { p_auction: req.params.auctionId }) });
}));

router.post('/:clubId/auctions', runsAuction, auctionLimiter, wrap(async (req, res) => {
  const title = String(req.body?.title || '').trim().slice(0, 120);
  if (!title) throw new HttpError(400, 'Give the auction a name');
  const snipe = Number(req.body?.snipeSeconds);
  const row = {
    club_id: req.params.clubId,
    title,
    snipe_seconds: Number.isFinite(snipe) ? Math.min(600, Math.max(0, Math.round(snipe))) : 30,
    created_by: req.user.id,
    created_by_name: req.user.displayName || req.user.username,
  };
  const { data, error } = await supabase.from('club_auctions').insert(row).select('id').single();
  if (error) throw error;
  audit('AUCTION_CREATE', { req, clubId: req.params.clubId, message: `Auction "${title}" created` });
  res.status(201).json({ auction: await rpc('club_auction_json', { p_auction: data.id }) });
}));

router.patch('/:clubId/auctions/:auctionId', requireUuidParams('auctionId'), runsAuction, wrap(async (req, res) => {
  const a = await findAuction(req.params.clubId, req.params.auctionId);
  const patch = {};
  if (req.body?.title !== undefined) {
    const t = String(req.body.title).trim().slice(0, 120);
    if (!t) throw new HttpError(400, 'Give the auction a name');
    patch.title = t;
  }
  if (req.body?.snipeSeconds !== undefined) {
    const n = Number(req.body.snipeSeconds);
    if (!Number.isFinite(n) || n < 0 || n > 600) throw new HttpError(400, 'The anti-snipe window has to be 0 to 600 seconds');
    patch.snipe_seconds = Math.round(n);
  }
  if (req.body?.status !== undefined) {
    if (!['draft', 'live', 'closed'].includes(req.body.status)) throw new HttpError(400, 'Unknown auction status');
    patch.status = req.body.status;
    patch.closed_at = req.body.status === 'closed' ? new Date().toISOString() : null;
  }
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change');
  const { error } = await supabase.from('club_auctions').update(patch).eq('id', a.id);
  if (error) throw error;
  audit('AUCTION_UPDATE', { req, clubId: req.params.clubId, message: `Auction "${a.title}" updated`, meta: patch });
  res.json({ auction: await rpc('club_auction_json', { p_auction: a.id }) });
}));

// ── The queue ──────────────────────────────────────────────────────────────
// A lot's pictures are base64 in club_auction_lot_images, one row each, the way ticket images are
// already held. Capped hard: a photo straight off a phone is several megabytes, and the browser
// resizes it down this far before sending (fileToLotPhoto in frontend/src/lib/image.js aims at
// 380,000 characters, just under this).
//
// This number and the body limit on the images path in src/index.js have to agree. When they did
// not - a 400,000 ceiling here behind a 300kb parser - every larger photo died with a bare 413
// that never reached this file.
const MAX_IMAGE = 400_000;

function lotPatch(body, { creating = false } = {}) {
  const p = {};
  if (body?.title !== undefined || creating) {
    const t = String(body?.title || '').trim().slice(0, 160);
    if (!t) throw new HttpError(400, 'Give the lot a name');
    p.title = t;
  }
  // The artist, the maker, the donor - whoever the credit belongs to. Its own field rather than a
  // line inside the description, because the guest page sets it as its own line and the room reads
  // it as the reason to bid.
  if (body?.maker !== undefined) p.maker = String(body.maker || '').trim().slice(0, 160) || null;
  if (body?.description !== undefined) p.description = String(body.description || '').trim().slice(0, 2000) || null;
  if (body?.startMinor !== undefined || creating) {
    p.start_minor = readAmount(body, { field: 'start' });
  }
  if (body?.incrementMinor !== undefined || creating) {
    const inc = readAmount(body, { field: 'increment' });
    if (inc <= 0) throw new HttpError(400, 'The bid increment has to be more than zero');
    p.increment_minor = inc;
  }
  // Pictures do NOT come through here any more. They live in club_auction_lot_images and are sent
  // one per request to .../lots/:lotId/images, which is the only path with a body limit large
  // enough to carry one. A lot is created first, then its pictures are added.
  return p;
}

router.post('/:clubId/auctions/:auctionId/lots', requireUuidParams('auctionId'), runsAuction, auctionLimiter, wrap(async (req, res) => {
  const a = await findAuction(req.params.clubId, req.params.auctionId);
  const patch = lotPatch(req.body, { creating: true });
  // Appended to the end of the queue. Explicit rather than a trigger, so reordering is a plain
  // update of this one column and nothing has to be kept in step with it.
  const { data: last, error: lastErr } = await supabase.from('club_auction_lots')
    .select('position').eq('auction_id', a.id).order('position', { ascending: false }).limit(1);
  if (lastErr) throw lastErr;
  const { data, error } = await supabase.from('club_auction_lots')
    .insert({ ...patch, auction_id: a.id, club_id: req.params.clubId, position: (last?.[0]?.position || 0) + 1 })
    .select('id').single();
  if (error) throw error;
  audit('AUCTION_LOT_ADD', {
    req, clubId: req.params.clubId,
    message: `Lot "${patch.title}" added to "${a.title}" from ${fmtMinor(patch.start_minor)}`,
  });
  res.status(201).json({ lot: await rpc('club_auction_lot_json', { p_lot: data.id }) });
}));

router.patch('/:clubId/lots/:lotId', requireUuidParams('lotId'), runsAuction, wrap(async (req, res) => {
  const l = await findLot(req.params.clubId, req.params.lotId);
  const patch = lotPatch(req.body);
  if (req.body?.position !== undefined) {
    const n = Number(req.body.position);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'A position in the queue is a whole number from 1');
    patch.position = n;
  }
  if (req.body?.status === 'withdrawn') patch.status = 'withdrawn';
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change');
  // A lot that is up for bidding is not editable: the room is looking at it and people have
  // committed money against what it says.
  if (l.status === 'live') throw new HttpError(409, 'That lot is up for bidding. Close it before changing it.');

  const { error } = await supabase.from('club_auction_lots').update(patch).eq('id', l.id);
  if (error) {
    if (error.code === '23505') throw new HttpError(409, 'Another lot is already in that position');
    throw error;
  }
  audit('AUCTION_LOT_UPDATE', { req, clubId: req.params.clubId, message: `Lot "${l.title}" updated`, meta: patch });
  res.json({ lot: await rpc('club_auction_lot_json', { p_lot: l.id }) });
}));

router.delete('/:clubId/lots/:lotId', requireUuidParams('lotId'), runsAuction, wrap(async (req, res) => {
  const l = await findLot(req.params.clubId, req.params.lotId);
  if (l.status === 'live') throw new HttpError(409, 'That lot is up for bidding. Close it first.');
  if (l.status === 'sold') throw new HttpError(409, 'That lot has been sold. Withdrawing it would erase the sale and the money owed.');
  const { error } = await supabase.from('club_auction_lots').delete().eq('id', l.id);
  if (error) throw error;
  audit('AUCTION_LOT_DELETE', { req, clubId: req.params.clubId, level: 'warn', message: `Lot "${l.title}" removed from the queue` });
  res.json({ ok: true });
}));

// ── The pictures ───────────────────────────────────────────────────────────
// Served on their own, never inside the auction JSON: a lot list carrying three base64 photographs
// per row is how you make a big screen crawl. Ids travel in the JSON, bytes travel here.
//
// Three per lot. The cap lives in the route rather than in a constraint because a route can say
// why it refused, which a CHECK cannot.
export const MAX_LOT_IMAGES = 3;

/** Turn a stored data URL into bytes on the wire. Shared by the staff and guest image routes. */
export const sendImage = sendPicture;

// The lot's pictures, ids and order only.
router.get('/:clubId/lots/:lotId/images', requireUuidParams('lotId'), canWatch, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auction_lot_images')
    .select('id, position').eq('lot_id', req.params.lotId).eq('club_id', req.params.clubId)
    .order('position');
  if (error) throw error;
  res.json({ images: (data || []).map((i) => ({ id: i.id, position: i.position })) });
}));

// One picture by id.
router.get('/:clubId/lots/:lotId/images/:imageId', requireUuidParams('lotId', 'imageId'), canWatch, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auction_lot_images')
    .select('image_b64').eq('id', req.params.imageId).eq('lot_id', req.params.lotId)
    .eq('club_id', req.params.clubId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'That picture is not there');
  sendImage(res, data.image_b64);
}));

// The original single-picture route, kept working: it now serves the first of the lot's pictures,
// so anything already pointing at it - a bookmarked admin page, a cached phone - does not break.
router.get('/:clubId/lots/:lotId/image', requireUuidParams('lotId'), canWatch, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auction_lot_images')
    .select('image_b64').eq('lot_id', req.params.lotId).eq('club_id', req.params.clubId)
    .order('position').limit(1).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'That lot has no picture');
  sendImage(res, data.image_b64, 60);
}));

// Add one. The body limit for this path is raised in src/index.js; MAX_IMAGE below is the real
// guard, and the two have to stay in step - they did not once, and lot photos silently 413'd.
router.post('/:clubId/lots/:lotId/images', requireUuidParams('lotId'), runsAuction, auctionLimiter, wrap(async (req, res) => {
  const l = await findLot(req.params.clubId, req.params.lotId);
  const raw = String(req.body?.imageB64 || '');
  if (!raw) throw new HttpError(400, 'No picture came through');
  if (raw.length > MAX_IMAGE) throw new HttpError(413, 'That picture is too large. Use one under about 380KB.');
  const img = readPicture(raw, MAX_IMAGE);
  if (!img) throw new HttpError(400, 'That is not a JPG, PNG, WebP or AVIF picture.');

  const { data: have, error: cErr } = await supabase.from('club_auction_lot_images')
    .select('position').eq('lot_id', l.id).order('position', { ascending: false }).limit(1);
  if (cErr) throw cErr;
  const { count, error: nErr } = await supabase.from('club_auction_lot_images')
    .select('id', { count: 'exact', head: true }).eq('lot_id', l.id);
  if (nErr) throw nErr;
  if ((count || 0) >= MAX_LOT_IMAGES) {
    throw new HttpError(409, `A lot may have ${MAX_LOT_IMAGES} pictures. Remove one first.`);
  }

  const { data, error } = await supabase.from('club_auction_lot_images')
    .insert({ lot_id: l.id, club_id: req.params.clubId, position: (have?.[0]?.position ?? -1) + 1, image_b64: img })
    .select('id, position').single();
  if (error) throw error;
  audit('AUCTION_LOT_IMAGE_ADD', { req, clubId: req.params.clubId, message: `Picture added to lot "${l.title}"` });
  res.status(201).json({ image: { id: data.id, position: data.position } });
}));

router.delete('/:clubId/lots/:lotId/images/:imageId', requireUuidParams('lotId', 'imageId'), runsAuction, wrap(async (req, res) => {
  const l = await findLot(req.params.clubId, req.params.lotId);
  const { error } = await supabase.from('club_auction_lot_images')
    .delete().eq('id', req.params.imageId).eq('lot_id', l.id).eq('club_id', req.params.clubId);
  if (error) throw error;
  audit('AUCTION_LOT_IMAGE_DELETE', { req, clubId: req.params.clubId, message: `Picture removed from lot "${l.title}"` });
  res.json({ ok: true });
}));

// ── Running it ─────────────────────────────────────────────────────────────
router.post('/:clubId/lots/:lotId/open', requireUuidParams('lotId'), runsAuction, auctionLimiter, wrap(async (req, res) => {
  await findLot(req.params.clubId, req.params.lotId);
  const n = Number(req.body?.seconds);
  if (!Number.isFinite(n) || n < 10 || n > 86400) {
    throw new HttpError(400, 'A bidding window is between 10 seconds and a day');
  }
  send(res, await openLot({
    req, user: req.user, clubId: req.params.clubId, lotId: req.params.lotId, seconds: Math.round(n),
  }));
}));

router.post('/:clubId/lots/:lotId/close', requireUuidParams('lotId'), runsAuction, auctionLimiter, wrap(async (req, res) => {
  await findLot(req.params.clubId, req.params.lotId);
  send(res, await closeLot({ req, user: req.user, clubId: req.params.clubId, lotId: req.params.lotId }));
}));

router.get('/:clubId/lots/:lotId/bids', requireUuidParams('lotId'), canWatch, wrap(async (req, res) => {
  await findLot(req.params.clubId, req.params.lotId);
  const { data, error } = await supabase.from('club_auction_bids')
    .select('id, amount_minor, status, guest_name, bidder_no, table_label, created_at, retract_reason')
    .eq('lot_id', req.params.lotId).order('created_at', { ascending: false }).limit(200);
  if (error) throw error;
  // The card code is deliberately absent: this feeds the big screen as well as the admin panel, and
  // a code on a screen anybody can photograph is the one thing that would make bidding as somebody
  // else easy. An admin who needs it has the CSV export below.
  res.json({
    bids: (data || []).map((b) => ({
      id: b.id, amountMinor: b.amount_minor, status: b.status, bidderNo: b.bidder_no,
      label: bidderLabel(b.guest_name, b.bidder_no),
      tableLabel: b.table_label, at: b.created_at, retractReason: b.retract_reason,
    })),
  });
}));

router.post('/:clubId/bids/:bidId/retract', requireUuidParams('bidId'), runsAuction, auctionLimiter, wrap(async (req, res) => {
  send(res, await retractBid({
    req, user: req.user, clubId: req.params.clubId, bidId: req.params.bidId,
    reason: String(req.body?.reason || '').trim().slice(0, 200),
  }));
}));

// ── Help and trouble at the tables ─────────────────────────────────────────
// What the auction team needs to see that the floor does not: tables asking for help with the
// auction, and anything that went wrong on a guest's phone. Both open to whoever may watch the
// auction (admin, auctioneer, viewer); answering a call needs the right to run it.

// GET /api/clubs/:clubId/auction/help - open "needs auction help" calls, oldest first.
router.get('/:clubId/auction/help', canWatch, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_service_calls')
    .select('*').eq('club_id', req.params.clubId).eq('status', 'open').order('created_at');
  if (error) throw error;
  res.json({
    calls: (data || []).filter((c) => c.kind === 'auction')
      .map((c) => ({ id: c.id, tableId: c.table_id, tableLabel: c.table_label, createdAt: c.created_at })),
  });
}));

// POST /api/clubs/:clubId/auction/help/:callId/ack - "on my way". Only auction-help calls: the
// auction team cannot clear a waiter's queue from here.
router.post('/:clubId/auction/help/:callId/ack', requireUuidParams('callId'), runsAuction, wrap(async (req, res) => {
  const { data: call, error } = await supabase.from('club_service_calls').select('*')
    .eq('id', req.params.callId).eq('club_id', req.params.clubId).maybeSingle();
  if (error) throw error;
  if (!call || call.kind !== 'auction') throw new HttpError(404, 'That call is not an auction-help call');
  const r = await rpc('club_service_ack', {
    p_club: req.params.clubId, p_call: req.params.callId,
    p_actor: req.user.id, p_actor_name: req.user.displayName || req.user.username || null,
  });
  if (r.outcome !== 'ok') throw new HttpError(404, 'That call has already been dealt with');
  audit('CLUB_AUCTION_HELP_ACK', {
    req, clubId: req.params.clubId, message: `Auction help at table ${r.call.tableLabel} answered`,
  });
  res.json({ ok: true, call: r.call });
}));

// GET /api/clubs/:clubId/auction/problems?since=ISO - what went wrong on guests' phones, newest
// first, from the audit log (AUCTION_GUEST_ERROR, written by POST /api/bid/problem).
router.get('/:clubId/auction/problems', canWatch, wrap(async (req, res) => {
  const since = new Date(String(req.query.since || ''));
  const from = Number.isNaN(since.getTime()) ? new Date(Date.now() - 12 * 3600_000) : since;
  const [found, done] = await Promise.all([
    supabase.from('audit_logs').select('id, ts, message, meta')
      .eq('club_id', req.params.clubId).eq('action', 'AUCTION_GUEST_ERROR')
      .gte('ts', from.toISOString()).order('ts', { ascending: false }).limit(50),
    supabase.from('audit_logs').select('meta')
      .eq('club_id', req.params.clubId).eq('action', 'AUCTION_GUEST_ERROR_RESOLVED')
      .gte('ts', from.toISOString()).limit(500),
  ]);
  if (found.error) throw found.error;
  if (done.error) throw done.error;
  const resolved = new Set((done.data || []).flatMap((r) => r.meta?.problemIds || []));
  res.json({
    problems: (found.data || []).filter((p) => !resolved.has(p.id)).map((p) => ({
      id: p.id, at: p.ts, message: p.message,
      where: p.meta?.where || null, tableLabel: p.meta?.tableLabel || null, who: p.meta?.who || null, status: p.meta?.status ?? null,
    })),
  });
}));

// POST /api/clubs/:clubId/auction/problems/resolve { ids } - "mark as resolved". The problem
// rows are audit entries and are never edited; the resolution is an audit entry of its own, which
// the list above reads to hide what has been dealt with. Written before replying (not the usual
// fire-and-forget audit), so the very next poll no longer shows the problem.
router.post('/:clubId/auction/problems/resolve', runsAuction, wrap(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number))]
    .filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 50);
  if (!ids.length) throw new HttpError(400, 'Which problems?');
  const { data, error } = await supabase.from('audit_logs').select('id')
    .eq('club_id', req.params.clubId).eq('action', 'AUCTION_GUEST_ERROR').in('id', ids);
  if (error) throw error;
  const problemIds = (data || []).map((p) => p.id);
  if (!problemIds.length) throw new HttpError(404, 'Those problems are not on this club');
  const actor = req.user;
  const { error: e2 } = await supabase.from('audit_logs').insert({
    level: 'info', action: 'AUCTION_GUEST_ERROR_RESOLVED', club_id: req.params.clubId,
    actor_id: actor.id, actor_name: actor.displayName || actor.username || null, ip: req.ip || null,
    message: problemIds.length === 1 ? 'Guest phone problem marked resolved' : `${problemIds.length} guest phone problems marked resolved`,
    meta: { problemIds },
  });
  if (e2) throw e2;
  res.json({ ok: true, resolved: problemIds });
}));

// ── The live stream ────────────────────────────────────────────────────────
// Same shape as the gate's stream in routes/events.js and the admin alert stream: flushed headers,
// a retry hint, a heartbeat so a proxy does not drop an idle connection, and a listener removed on
// close. The screen, the admin panel and every staff phone share this one endpoint.
router.get('/:clubId/auctions/:auctionId/live', requireUuidParams('auctionId'), canWatch, wrap(async (req, res) => {
  const a = await findAuction(req.params.clubId, req.params.auctionId);
  res.set({
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  // The clock in each browser is set from this, once, so the countdown needs no further traffic.
  res.write(`event: hello\ndata: ${JSON.stringify({ serverTime: new Date().toISOString() })}\n\n`);

  const push = (m) => res.write(`event: ${m.type}\ndata: ${JSON.stringify(m)}\n\n`);
  auctionBus.on(a.id, push);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); auctionBus.off(a.id, push); });
}));

// ── The money owed ─────────────────────────────────────────────────────────
router.get('/:clubId/auction/settlements', canSettle, wrap(async (req, res) => {
  let q = supabase.from('club_auction_settlements')
    .select('id, lot_id, amount_minor, status, method, card_code, guest_name, guest_phone, paid_at, taken_by_name, created_at, club_auction_lots(title)')
    .eq('club_id', req.params.clubId).order('created_at', { ascending: false }).limit(200);
  if (req.query.status) q = q.eq('status', String(req.query.status));
  const { data, error } = await q;
  if (error) throw error;
  res.json({
    settlements: (data || []).map((s) => ({
      id: s.id, lotId: s.lot_id, lotTitle: s.club_auction_lots?.title,
      amountMinor: s.amount_minor, status: s.status, method: s.method,
      cardCode: s.card_code, guestName: s.guest_name, guestPhone: s.guest_phone,
      paidAt: s.paid_at, takenByName: s.taken_by_name, createdAt: s.created_at,
    })),
  });
}));

router.post('/:clubId/auction/settlements/:id/pay', requireUuidParams('id'), canSettle, auctionLimiter, wrap(async (req, res) => {
  const r = await rpc('club_auction_settle', {
    p_club: req.params.clubId, p_settlement: req.params.id,
    p_method: String(req.body?.method || '').trim().slice(0, 30) || null,
    p_note: String(req.body?.note || '').trim().slice(0, 200) || null,
    p_actor: req.user.id, p_actor_name: req.user.displayName || req.user.username,
  });
  if (r.outcome === 'ok' && !r.retry) {
    audit('AUCTION_SETTLE', {
      req, clubId: req.params.clubId,
      message: `Auction payment of ${fmtMinor(r.amountMinor)} taken${req.body?.method ? ` by ${req.body.method}` : ''}`,
      meta: { settlementId: r.settlementId },
    });
  }
  send(res, r);
}));

// ── The table QR ───────────────────────────────────────────────
// The sticker on the table. Admin-only and NOT part of GET /tables, which a read-only viewer may
// call: the token is what puts a phone on the bidding page, so it is handed out only to the person
// who prints the stickers, and it is rotatable because a sticker gets photographed and posted.

router.get('/:clubId/table-qr', isAdmin, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_tables')
    .select('id, label, zone, active, sort, bid_token')
    .eq('club_id', req.params.clubId).order('sort').order('label');
  if (error) throw error;
  res.json({
    tables: (data || []).map((t) => ({
      id: t.id, label: t.label, zone: t.zone, active: t.active, token: t.bid_token,
    })),
  });
}));

router.post('/:clubId/table-qr/:tableId/rotate', requireUuidParams('tableId'), isAdmin, auctionLimiter, wrap(async (req, res) => {
  // Built here rather than by calling club_new_token(), which the migration revokes from every
  // role on purpose: the same 32 hex characters either way, and no execute grant to hand out for
  // the sake of one button.
  const fresh = randomUUID().replace(/-/g, '');
  const { data, error } = await supabase.from('club_tables').update({ bid_token: fresh })
    .eq('id', req.params.tableId).eq('club_id', req.params.clubId)
    .select('id, label, bid_token').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Table not found at this club');
  audit('CLUB_TABLE_QR_ROTATE', {
    level: 'warn', req, clubId: req.params.clubId,
    message: `Bidding QR for table ${data.label} rotated — the old sticker no longer works`,
    meta: { tableId: data.id },
  });
  res.json({ table: { id: data.id, label: data.label, token: data.bid_token } });
}));

// ── The figures ────────────────────────────────────────────────────────────
router.get('/:clubId/auction/report', canAudit, wrap(async (req, res) => {
  res.json({
    report: await rpc('club_auction_report', {
      p_club: req.params.clubId, p_session: req.query.sessionId || null,
    }),
  });
}));

router.get('/:clubId/auction/export/bids', canAudit, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_auction_bids')
    .select('created_at, amount_minor, status, card_code, guest_name, table_label, bidder_no, retract_reason, club_auction_lots(title)')
    .eq('club_id', req.params.clubId).order('created_at', { ascending: false }).limit(10000);
  if (error) throw error;
  audit('CLUB_EXPORT', { req, clubId: req.params.clubId, message: 'Auction bids exported' });
  sendCsv(res, 'club-auction-bids.csv', [
    { key: 'at', label: 'at' }, { key: 'lot', label: 'lot' }, { key: 'bidder', label: 'bidder' },
    { key: 'card', label: 'card' }, { key: 'table', label: 'table' },
    { key: 'amount', label: 'amount' }, { key: 'status', label: 'status' }, { key: 'reason', label: 'reason' },
  ], (data || []).map((b) => ({
    at: b.created_at, lot: b.club_auction_lots?.title || '', bidder: b.guest_name || `Bidder ${b.bidder_no}`,
    card: b.card_code || '', table: b.table_label || '', amount: fmtMinor(b.amount_minor),
    status: b.status, reason: b.retract_reason || '',
  })));
}));

export default router;
