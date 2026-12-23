import { createHash } from 'node:crypto';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../middleware/auth.js';
import { canViewClub, canTopUpClub, canOrderClub, canBillClub, canAdminClub, canAuditClub, canSeatClub } from '../lib/access.js';
import { wrap, isUuid, HttpError, requireUuidParams } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { mirrorConfig } from '../lib/mirror.js';
import { sendCsv } from '../lib/csv.js';
import {
  readAmount, normalizeCardCode, findCard, cardState, clubSettings, statusFor, failure,
  topUp, addOrder, voidOrder, billCard, billTable, rpc, fmtMinor, readTier, issueTier,
} from '../lib/club.js';

// Mounted at /api/clubs, so every path starts with the club the work belongs to. A club has nothing
// to do with an event: it is a venue that runs night after night, with its own tables, cards, menu
// and staff. Roles come from club_members, never from event membership.
const router = express.Router();

const SILVER_NO_TABLE = 'Silver cards are bar cards and cannot sit at a table. Seat a Gold card instead.';
const NOT_LISTED = 'This card is not on the club\'s card list. It may be a copy or from another venue - do not take money on it. Ask an admin to check the list.';

/**
 * With "only listed cards" on, a card that does not exist yet must be on the club's card list to be
 * created. A card that already exists passed this when it was made. The database trigger
 * club_cards_listed holds the same rule; this is the check that can say so in words.
 */
async function assertListed(clubId, code, existing) {
  if (existing) return;
  const settings = await clubSettings(clubId);
  if (!settings.listed_cards_only) return;
  const { data, error } = await supabase.from('club_card_list').select('id').eq('club_id', clubId).eq('card_code', code).maybeSingle();
  if (error) throw error;
  if (!data) throw Object.assign(new HttpError(409, NOT_LISTED), { code: 'card_not_listed' });
}

// ── Gates ──────────────────────────────────────────────────────────────────
// Each job on the floor gets exactly the money power it needs and no more:
//   till -> put value on a card, and seat it at a table
//   waiter -> assign items to a card that is already there
//   biller -> settle one card or a whole table
//   viewer -> read the club's whole record and change nothing
// A club admin and the master admin may do all of it.
const gate = (allowed, what) => (req, res, next) => {
  if (!allowed(req.user, req.params.clubId)) {
    return res.status(403).json({ error: `Forbidden: you may not ${what} at this club` });
  }
  next();
};
const canView = gate(canViewClub, 'see the club floor');
const canTopUp = gate(canTopUpClub, 'top up cards');
const canOrder = gate(canOrderClub, 'assign items to cards');
const canBill = gate(canBillClub, 'bill cards');
const isAdmin = gate(canAdminClub, 'manage this club');
// Reading the club's whole record, as opposed to doing a job in it. Every route behind this gate is
// a GET: a viewer must come back 403 from anything that writes.
const canAudit = gate(canAuditClub, 'see this club\'s records');
const canSeat = gate(canSeatClub, 'seat a card at a table');
// The till screen is also how an owner checks what has been taken, so audit reaches it too.
const canSeeTill = gate((u, c) => canTopUpClub(u, c) || canAuditClub(u, c), 'see the till');
// The guest list carries every guest's phone number, so it goes to the jobs that need it: the
// counter that took it, the biller who looks a guest up, and whoever is auditing. Not a waiter -
// they work from the table in front of them and have no use for the room's phone book.
const canSeeGuests = gate(
  (u, c) => canAuditClub(u, c) || canTopUpClub(u, c) || canBillClub(u, c),
  'see the guest list',
);

router.use('/:clubId', requireAuth, requireUuidParams('clubId'));

// Anything that is not a read changes the floor, so the cached overview is dropped once the write
// has finished. Dropping it afterwards rather than before means a poll that lands mid-write cannot
// repopulate the cache with the old numbers.
router.use('/:clubId', (req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => dropOverview(req.params.clubId));
  next();
});

// The app-wide limiter allows 300 requests a minute per user, which is right for scanning but far
// more than any human moves money at. A tighter bucket on the routes that actually move it bounds
// what a careless or stolen account can do before anyone reads the audit log - the same reasoning
// as the separate limiter on the public ticket route.
const moneyLimiter = rateLimit({
  windowMs: 60_000,
  limit: 40,
  // Every one of these routes is behind requireAuth, so the id is what actually keys the bucket.
  // The IP arm goes through ipKeyGenerator anyway: a raw IPv6 address is one key per address, which
  // would let a whole /64 share no limit at all - and express-rate-limit says so on startup.
  keyGenerator: (req) => `${req.user?.id || ipKeyGenerator(req.ip)}:${req.params.clubId}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many money operations in a minute. Slow down and check the last one landed.' },
});

// Going past a card's balance is never the server's decision to make quietly, and never a waiter's
// to make alone: `force` is honoured only for an admin of this club.
const mayForce = (req) => req.body?.force === true && canAdminClub(req.user, req.params.clubId);
const reqId = (req) => (isUuid(req.body?.requestId) ? req.body.requestId : null);

/** The card a request works on: `cardId`, or the code that was scanned. */
const cardFrom = (req) => findCard(req.params.clubId, { cardId: req.body?.cardId, cardCode: req.body?.cardCode });

/** Answer a club function's result: 200 with the new card state, or the outcome as an error. */
const reply = (res, r) => (r.outcome === 'ok' ? res.json(r) : res.status(statusFor(r.outcome)).json(failure(r)));

// ═══ Reading the floor ═════════════════════════════════════════════════════

// GET /api/clubs/:clubId/overview - every table with its card, balance and lien, in one call.
//
// Every phone on the floor polls this, so share one database round per club for a second and let
// simultaneous callers wait on the same computation instead of each running the aggregate (the same
// cache-stampede guard the gate dashboard uses). The window is short because the number a waiter
// reads here decides whether they serve the next round. Any write invalidates it immediately.
const overviewCache = new Map();
const overviewInflight = new Map();
const OVERVIEW_TTL = 1000;
const dropOverview = (clubId) => overviewCache.delete(clubId);

router.get('/:clubId/overview', canView, wrap(async (req, res) => {
  const { clubId } = req.params;
  const hit = overviewCache.get(clubId);
  if (hit && hit.exp > Date.now()) return res.json(hit.body);

  let pending = overviewInflight.get(clubId);
  if (!pending) {
    pending = Promise.all([
      rpc('club_overview', { p_club: clubId }),
      // How long each table's oldest unbilled round has been waiting, so the floor can see a table
      // that ate an hour ago and was never brought the bill. Open orders only: a small set.
      // By the card, not the order's own table_id: an order follows its card when the card moves,
      // exactly as club_bill_table bills it.
      supabase.from('club_orders').select('card_id, created_at')
        .eq('club_id', clubId).eq('status', 'open'),
    ]).then(([body, open]) => {
      if (open.error) throw open.error;
      const tableOf = new Map();
      for (const t of body?.tables || []) for (const c of t.cards || []) tableOf.set(c.id, t.id);
      const oldest = new Map();
      for (const o of open.data || []) {
        const tid = tableOf.get(o.card_id);
        if (!tid) continue;
        const was = oldest.get(tid);
        if (!was || o.created_at < was) oldest.set(tid, o.created_at);
      }
      if (Array.isArray(body?.tables)) {
        body.tables = body.tables.map((t) => ({ ...t, oldestOpenAt: oldest.get(t.id) || null }));
      }
      return body;
    }).finally(() => overviewInflight.delete(clubId));
    overviewInflight.set(clubId, pending);
  }
  const body = await pending;
  overviewCache.set(clubId, { exp: Date.now() + OVERVIEW_TTL, body });
  if (overviewCache.size > 200) overviewCache.clear();
  res.json(body);
}));

// GET /api/clubs/:clubId/menu - what a waiter may add (?all=1 includes retired items, admin)
router.get('/:clubId/menu', canView, wrap(async (req, res) => {
  const all = req.query.all === '1' && canAuditClub(req.user, req.params.clubId);
  let q = supabase.from('club_menu_items').select('id, name, category, price_minor, active')
    .eq('club_id', req.params.clubId).order('category', { nullsFirst: true }).order('name');
  if (!all) q = q.eq('active', true);
  const { data, error } = await q;
  if (error) throw error;
  res.json({ items: data.map((i) => ({ id: i.id, name: i.name, category: i.category, priceMinor: i.price_minor, active: i.active })) });
}));

// GET /api/clubs/:clubId/card?code=...  (or ?id=...) - what the scanner shows after a scan:
// the table, the guest, how much has been billed so far and what is still spendable.
router.get('/:clubId/card', canView, wrap(async (req, res) => {
  const card = await findCard(req.params.clubId, { cardId: req.query.id, cardCode: req.query.code });
  res.json({ card: await cardState(card.id) });
}));

// GET /api/clubs/:clubId/cards/:cardId/history - the card's money history and its orders.
router.get('/:clubId/cards/:cardId/history', requireUuidParams('cardId'), canView, wrap(async (req, res) => {
  const { clubId, cardId } = req.params;
  const card = await findCard(clubId, { cardId });
  const [state, ledger, orders, bills] = await Promise.all([
    cardState(card.id),
    supabase.from('club_ledger')
      .select('id, kind, amount_minor, balance_after_minor, available_after_minor, method, note, actor_name, created_at, bill_id')
      .eq('card_id', cardId).order('id', { ascending: false }).limit(200),
    supabase.from('club_orders')
      .select('id, status, total_minor, over_limit, note, created_by_name, created_at, billed_at, voided_by_name, void_reason, club_order_items(name, qty, unit_price_minor, line_minor)')
      .eq('card_id', cardId).order('created_at', { ascending: false }).limit(200),
    // Through the allocations, not club_bills.card_id: a table bill belongs to no single card, and
    // this card's share of it is the number the guest cares about.
    supabase.from('club_bill_allocations')
      .select('amount_minor, created_at, club_bills(id, amount_minor, orders_count, over_limit, note, billed_by_name, created_at, table_id, club_tables(label))')
      .eq('card_id', cardId).order('created_at', { ascending: false }).limit(100),
  ]);
  for (const r of [ledger, orders, bills]) if (r.error) throw r.error;
  res.json({
    card: state,
    ledger: ledger.data.map((l) => ({
      id: l.id, kind: l.kind, amountMinor: l.amount_minor, balanceAfterMinor: l.balance_after_minor,
      availableAfterMinor: l.available_after_minor, method: l.method, note: l.note,
      actorName: l.actor_name, createdAt: l.created_at, billId: l.bill_id,
    })),
    orders: orders.data.map(shapeOrder),
    bills: bills.data.map((a) => ({
      id: a.club_bills?.id,
      // What came off THIS card, and what the whole bill was - the two differ on a clubbed bill.
      amountMinor: a.amount_minor,
      billTotalMinor: a.club_bills?.amount_minor,
      shared: a.club_bills?.amount_minor !== a.amount_minor,
      tableLabel: a.club_bills?.club_tables?.label,
      ordersCount: a.club_bills?.orders_count, overLimit: a.club_bills?.over_limit,
      note: a.club_bills?.note, billedByName: a.club_bills?.billed_by_name,
      createdAt: a.club_bills?.created_at || a.created_at,
    })),
  });
}));

const shapeOrder = (o) => ({
  id: o.id, status: o.status, totalMinor: o.total_minor, overLimit: o.over_limit, note: o.note,
  createdByName: o.created_by_name, createdAt: o.created_at, billedAt: o.billed_at,
  voidedByName: o.voided_by_name, voidReason: o.void_reason,
  items: (o.club_order_items || []).map((i) => ({ name: i.name, qty: i.qty, unitPriceMinor: i.unit_price_minor, lineMinor: i.line_minor })),
});

// GET /api/clubs/:clubId/guests - every card the club has issued, with who holds it.
//
// The floor view answers "what is happening at table 12". This answers "where is this guest, what is
// on their card, and what is their number" - one row per card, searchable by name, phone, card code
// or table.  ?q=&status=&seated=1|0&limit=&offset=
router.get('/:clubId/guests', canSeeGuests, wrap(async (req, res) => {
  const status = ['active', 'blocked', 'lost', 'closed'].includes(req.query.status) ? req.query.status : null;
  const seated = req.query.seated === '1' ? true : req.query.seated === '0' ? false : null;
  const body = await rpc('club_guests', {
    p_club: req.params.clubId,
    p_q: str(req.query.q, 80) || null,
    p_status: status,
    p_seated: seated,
    p_limit: Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100)),
    p_offset: Math.max(0, parseInt(req.query.offset, 10) || 0),
  });
  res.json(body);
}));

// GET /api/clubs/:clubId/orders - the floor's order feed (?status=open&mine=1)
router.get('/:clubId/orders', canView, wrap(async (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  let q = supabase.from('club_orders')
    .select('id, status, total_minor, over_limit, note, created_by_name, created_at, billed_at, voided_by_name, void_reason, card_id, club_cards(card_code), club_tables(label), club_order_items(name, qty, unit_price_minor, line_minor)')
    .eq('club_id', req.params.clubId).order('created_at', { ascending: false }).limit(limit);
  if (['open', 'billed', 'void'].includes(req.query.status)) q = q.eq('status', req.query.status);
  // A waiter sees their own round of orders by default; an admin or a viewer sees the whole floor.
  if (req.query.mine === '1' || !canAuditClub(req.user, req.params.clubId)) q = q.eq('created_by', req.user.id);
  const { data, error } = await q;
  if (error) throw error;
  res.json({ orders: data.map((o) => ({ ...shapeOrder(o), cardCode: o.club_cards?.card_code, tableLabel: o.club_tables?.label })) });
}));

// GET /api/clubs/:clubId/topups - the top-ups this person has taken (?mine=1), newest first.
// The till screen runs on this: what they have loaded tonight, and onto which cards.
router.get('/:clubId/topups', canSeeTill, wrap(async (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
  let q = supabase.from('club_ledger')
    .select('id, amount_minor, balance_after_minor, method, note, actor_name, created_at, club_cards(card_code, club_tables(label))')
    .eq('club_id', req.params.clubId).eq('kind', 'topup')
    .order('id', { ascending: false }).limit(limit);
  // A till sees their own counter by default; an admin or a viewer may look at the whole night.
  if (req.query.mine === '1' || !canAuditClub(req.user, req.params.clubId)) q = q.eq('actor_id', req.user.id);
  const { data, error } = await q;
  if (error) throw error;

  // This person's running total for the club, all time. Not a shift: there is no session
  // boundary yet, so it cannot be scoped to tonight (see the club session work).
  let tq = supabase.from('club_ledger').select('amount_minor')
    .eq('club_id', req.params.clubId).eq('kind', 'topup');
  if (req.query.mine === '1' || !canAuditClub(req.user, req.params.clubId)) tq = tq.eq('actor_id', req.user.id);
  const { data: all, error: tErr } = await tq;
  if (tErr) throw tErr;

  res.json({
    topups: data.map((l) => ({
      id: l.id, amountMinor: l.amount_minor, balanceAfterMinor: l.balance_after_minor,
      method: l.method, note: l.note, actorName: l.actor_name, createdAt: l.created_at,
      cardCode: l.club_cards?.card_code, tableLabel: l.club_cards?.club_tables?.label,
    })),
    totalMinor: all.reduce((sum, r) => sum + r.amount_minor, 0),
    count: all.length,
  });
}));

// ═══ Money ═════════════════════════════════════════════════════════════════

// POST /api/clubs/:clubId/topup - till / admin
router.post('/:clubId/topup', canTopUp, moneyLimiter, wrap(async (req, res) => {
  const amountMinor = readAmount(req.body, { field: 'amount' });
  if (amountMinor === 0) throw new HttpError(400, 'Top-up amount must be more than zero');
  const method = ['cash', 'card', 'upi', 'comp', 'other'].includes(req.body?.method) ? req.body.method : null;
  const card = await cardFrom(req);
  reply(res, await topUp({
    req, user: req.user, clubId: req.params.clubId, card, amountMinor, method,
    note: str(req.body?.note, 200), requestId: reqId(req),
  }));
}));

// POST /api/clubs/:clubId/orders - waiter / admin.
// Body: { cardId | cardCode, items: [{ menuItemId } | { name, unitPriceMinor }, qty], note, requestId }
// The total becomes a lien on the card immediately, so the money cannot be promised twice.
router.post('/:clubId/orders', canOrder, moneyLimiter, wrap(async (req, res) => {
  const items = readItems(req.body?.items);
  const card = await cardFrom(req);
  reply(res, await addOrder({
    req, user: req.user, clubId: req.params.clubId, card, items,
    note: str(req.body?.note, 200), force: mayForce(req), requestId: reqId(req),
  }));
}));

/** Validate the order lines. Prices for menu items are ignored here - the database uses the menu's own. */
function readItems(items) {
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Add at least one item');
  if (items.length > 100) throw new HttpError(400, 'At most 100 lines in one order');
  return items.map((i) => {
    const qty = Number(i?.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new HttpError(400, 'Each line needs a quantity between 1 and 999');
    if (isUuid(i?.menuItemId)) return { menuItemId: i.menuItemId, qty };
    const name = str(i?.name, 120);
    if (!name) throw new HttpError(400, 'A custom line needs a name');
    return { menuItemId: null, name, qty, unitPriceMinor: readAmount(i, { field: 'unitPrice' }) };
  });
}

// POST /api/clubs/:clubId/orders/:orderId/void - releases the lien.
// A waiter may take back their own order; an admin may cancel anyone's.
router.post('/:clubId/orders/:orderId/void', requireUuidParams('orderId'), canOrder, wrap(async (req, res) => {
  const { clubId, orderId } = req.params;
  const { data: o, error } = await supabase.from('club_orders').select('created_by, status').eq('id', orderId).eq('club_id', clubId).maybeSingle();
  if (error) throw error;
  if (!o) throw new HttpError(404, 'Order not found at this club');
  if (o.created_by !== req.user.id && !canAdminClub(req.user, clubId)) {
    throw new HttpError(403, 'Only the waiter who added these items, or an admin, can cancel them');
  }
  reply(res, await voidOrder({ req, user: req.user, clubId, orderId, reason: str(req.body?.reason, 200) }));
}));

// POST /api/clubs/:clubId/bill - biller / admin. Turns the lien into a real deduction.
// Body: { cardId | cardCode, orderIds?: [...], note, requestId }. No orderIds = settle everything open.
router.post('/:clubId/bill', canBill, moneyLimiter, wrap(async (req, res) => {
  const orderIds = req.body?.orderIds;
  if (orderIds !== undefined && (!Array.isArray(orderIds) || orderIds.some((id) => !isUuid(id)))) {
    throw new HttpError(400, 'orderIds must be a list of order ids');
  }
  const card = await cardFrom(req);
  reply(res, await billCard({
    req, user: req.user, clubId: req.params.clubId, card, orderIds,
    note: str(req.body?.note, 200), force: mayForce(req), requestId: reqId(req),
  }));
}));

// POST /api/clubs/:clubId/tables/:tableId/bill - settle the whole table in one bill.
//
// Every open order on every card at the table is settled together, and `allocations` says how much
// comes off each card. The split is the biller's call; the only rule is that it adds up, which the
// database enforces. Each card releases the lien on its own orders and is charged what it was
// allocated, so a guest can cover the table or four can share it and the money still reconciles.
// Body: { allocations: [{ cardId, amountMinor | amount }], note?, force?, requestId? }
router.post('/:clubId/tables/:tableId/bill', requireUuidParams('tableId'), canBill, moneyLimiter, wrap(async (req, res) => {
  const { clubId, tableId } = req.params;
  const table = await findTable(clubId, tableId);

  const list = req.body?.allocations;
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'Say how much comes off each card');
  if (list.length > 64) throw new HttpError(400, 'Too many cards on one bill');
  const allocations = list.map((a) => {
    if (!isUuid(a?.cardId)) throw new HttpError(400, 'Each line of the split needs a cardId');
    return { cardId: a.cardId, amountMinor: readAmount(a, { field: 'amount' }) };
  });

  reply(res, await billTable({
    req, user: req.user, clubId, table, allocations,
    note: str(req.body?.note, 200), force: mayForce(req), requestId: reqId(req),
  }));
}));

/** A table at this club, or a 404. */
async function findTable(clubId, tableId) {
  const { data, error } = await supabase.from('club_tables').select('id, label, seats')
    .eq('club_id', clubId).eq('id', tableId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Table not found at this club');
  return data;
}

// ═══ Cards: who is at the table ════════════════════════════════════════════

// POST /api/clubs/:clubId/tables/:tableId/card - seat a card at a table, registering it if new.
//
// A table holds as many cards as there are people on it. Cards beyond the table's seat count come
// back marked `standing`, which is a statement of fact rather than a refusal.
// Body: { cardCode, guestName?, guestPhone?, force? }
router.post('/:clubId/tables/:tableId/card', requireUuidParams('tableId'), canSeat, wrap(async (req, res) => {
  const code = normalizeCardCode(req.body?.cardCode);
  if (!code) throw new HttpError(400, 'Scan or type the card number');
  // Silver cards are bar cards: they never sit at a table, by any route - seating, moving or joining
  // tables all come through here. The database holds the same rule (club_cards_silver_no_table);
  // this says it in words the counter can act on.
  if (readTier(req.body?.tier) === 'silver') throw new HttpError(400, SILVER_NO_TABLE);
  const { data: existing, error: exErr } = await supabase.from('club_cards').select('tier, status')
    .eq('club_id', req.params.clubId).eq('card_code', code).maybeSingle();
  if (exErr) throw exErr;
  if (existing?.tier === 'silver' && existing.status !== 'closed') {
    return res.status(409).json({ outcome: 'silver_card', code: 'silver_card', error: SILVER_NO_TABLE });
  }
  try { await assertListed(req.params.clubId, code, existing); } catch (e) {
    if (e.code === 'card_not_listed') return res.status(409).json({ outcome: 'card_not_listed', code: 'card_not_listed', error: e.message });
    throw e;
  }
  // A settled Silver card handed out again at a table starts a new tab as Gold: clear the old tier
  // first, or seating it would trip the constraint before the new tier is written.
  if (existing?.tier === 'silver' && existing.status === 'closed') {
    const { error } = await supabase.from('club_cards').update({ tier: null })
      .eq('club_id', req.params.clubId).eq('card_code', code).eq('status', 'closed');
    if (error) throw error;
  }
  const r = await rpc('club_card_assign', {
    p_club: req.params.clubId, p_table: req.params.tableId, p_code: code,
    p_force: req.body?.force === true, p_actor_name: req.user.displayName || req.user.username,
  });
  if (r.outcome === 'ok') {
    // Taken at the counter, with the card in hand - which is the only moment anybody actually knows
    // whose card it is. Written after the seating so a reopened card does not inherit the last
    // guest's name from the row it reuses.
    const guest = guestPatch(req.body);
    if (r.card?.id && Object.keys(guest).length) {
      const { error } = await supabase.from('club_cards').update(guest).eq('id', r.card.id)
        .eq('club_id', req.params.clubId);
      if (error) throw error;
      r.card = await cardState(r.card.id);
    }
    // Every table card is Gold. A fresh tab gets the Gold amount loaded with it.
    const tier = 'gold';
    if (r.card?.id) {
      r.issued = await issueTier({ req, clubId: req.params.clubId, cardId: r.card.id, tier });
      r.card = await cardState(r.card.id);
    }
    audit('CLUB_CARD_ASSIGN', {
      req, clubId: req.params.clubId, ticketCode: code,
      message: `Card ${code} ${r.created ? 'registered on' : 'moved to'} table ${r.card?.tableLabel}${r.card?.standing ? ' (standing)' : ''}${r.card?.guestName ? ` for ${r.card.guestName}` : ''}`,
      meta: { cardId: r.card?.id, tableId: req.params.tableId, created: r.created, standing: r.card?.standing },
    });
  }
  reply(res, r);
}));

// POST /api/clubs/:clubId/cards - register a card that sits at no table: a bar card.
//
// The standing audience never sits down, so their (silver) cards are never seated, and seating was
// the only way a card got registered. The till registers one at the moment the guest pays, then
// tops it up; from there the bar serves and bills it on the floor screen like any other card.
// Same rules as seating: a new code is created, a closed card coming back is reopened with a clean
// tab, a blocked or lost card stays refused, and an active card is simply returned.
// Body: { cardCode, guestName?, guestPhone? }
router.post('/:clubId/cards', canTopUp, wrap(async (req, res) => {
  const { clubId } = req.params;
  const code = normalizeCardCode(req.body?.cardCode);
  if (!code) throw new HttpError(400, 'Scan or type the card number');

  const read = async () => {
    const { data, error } = await supabase.from('club_cards').select('id, status')
      .eq('club_id', clubId).eq('card_code', code).maybeSingle();
    if (error) throw error;
    return data;
  };

  let c = await read();
  let created = false;
  let reopened = false;
  try { await assertListed(clubId, code, c); } catch (e) {
    if (e.code === 'card_not_listed') return res.status(409).json({ outcome: 'card_not_listed', code: 'card_not_listed', error: e.message });
    throw e;
  }
  if (!c) {
    const { data, error } = await supabase.from('club_cards').insert({ club_id: clubId, card_code: code })
      .select('id, status').single();
    // Two tills scanning the same new card at once: the loser reads the winner's row.
    if (error && error.code !== '23505') throw error;
    c = data || await read();
    created = !!data;
  } else if (c.status === 'closed') {
    // Closing guaranteed nothing is held and nothing is left on it, so zeroing the tab loses
    // nothing - the ledger keeps every movement. Conditional on still being closed, so two tills
    // cannot both reopen it.
    const { data, error } = await supabase.from('club_cards')
      .update({
        status: 'active', loaded_minor: 0, billed_minor: 0, held_minor: 0,
        guest_name: null, guest_phone: null, opened_at: new Date().toISOString(), closed_at: null, table_id: null,
      })
      .eq('id', c.id).eq('status', 'closed').select('id, status').maybeSingle();
    if (error) throw error;
    reopened = !!data;
    c = data || await read();
  }
  if (c.status !== 'active') {
    return res.status(409).json({ outcome: 'card_inactive', status: c.status, error: `Card ${code} is ${c.status} and cannot be used` });
  }

  const guest = guestPatch(req.body);
  if ((created || reopened) && Object.keys(guest).length) {
    const { error } = await supabase.from('club_cards').update(guest).eq('id', c.id).eq('club_id', clubId);
    if (error) throw error;
  }
  const tier = readTier(req.body?.tier);
  const issued = tier ? await issueTier({ req, clubId, cardId: c.id, tier }) : null;
  if (created || reopened) {
    audit('CLUB_CARD_REGISTER', {
      req, clubId, ticketCode: code,
      message: `Card ${code} ${created ? 'registered' : 'reopened'} as a bar card (no table)`,
      meta: { cardId: c.id, created, reopened },
    });
  }
  res.status(created ? 201 : 200).json({ outcome: 'ok', created, reopened, issued, card: await cardState(c.id) });
}));

// POST /api/clubs/:clubId/cards/:cardId/upgrade - Silver to Gold, at the till.
//
// From that moment the card has every Gold privilege: it may sit at a table and take part in the
// auction (both read the tier live, so nothing needs re-issuing). The guest pays the difference
// between the two tier amounts and it goes onto the card as a top-up - Rs 500 at the defaults - so a
// Silver card upgraded tonight ends up where a Gold card issued tonight starts. { load: false } skips
// the money for a comp upgrade. Loaded once per tab, like the tier amount itself.
router.post('/:clubId/cards/:cardId/upgrade', requireUuidParams('cardId'), canTopUp, moneyLimiter, wrap(async (req, res) => {
  const { clubId, cardId } = req.params;
  const { data: card, error } = await supabase.from('club_cards')
    .select('id, card_code, tier, status, opened_at').eq('id', cardId).eq('club_id', clubId).maybeSingle();
  if (error) throw error;
  if (!card) throw new HttpError(404, 'Card not found at this club');
  if (card.status !== 'active') throw new HttpError(409, `Card ${card.card_code} is ${card.status} and cannot be upgraded`);
  if (card.tier === 'gold') return res.json({ outcome: 'ok', already: true, loadedMinor: 0, card: await cardState(card.id) });

  const { error: upErr } = await supabase.from('club_cards').update({ tier: 'gold' }).eq('id', card.id).eq('club_id', clubId);
  if (upErr) throw upErr;

  const settings = await clubSettings(clubId);
  const diff = Number(settings.gold_load_minor ?? 150_000) - Number(settings.silver_load_minor ?? 100_000);
  let loadedMinor = 0;
  if (req.body?.load !== false && diff > 0) {
    const h = createHash('sha1').update(`upgrade:${card.id}:${card.opened_at}`).digest('hex');
    const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
    const r = await topUp({ req, user: req.user, clubId, card, amountMinor: diff, method: 'tier', note: 'Upgraded to Gold', requestId });
    if (r.outcome === 'ok') loadedMinor = r.retry ? 0 : diff;
    else if (r.outcome === 'over_cap') {
      // The upgrade stands; the money would take the card over the club's cap, so say how much fits.
      audit('CLUB_CARD_UPGRADE', { req, clubId, ticketCode: card.card_code, level: 'warn',
        message: `Card ${card.card_code} upgraded to Gold; the ${fmtMinor(diff)} difference was not loaded (over the cap)` });
      return res.json({ outcome: 'ok', loadedMinor: 0, overCap: true, allowedMinor: r.allowedMinor, card: await cardState(card.id) });
    }
  }
  audit('CLUB_CARD_UPGRADE', {
    req, clubId, ticketCode: card.card_code,
    message: `Card ${card.card_code} upgraded from ${card.tier || 'no tier'} to Gold${loadedMinor ? `, ${fmtMinor(loadedMinor)} loaded` : ''}`,
    meta: { cardId: card.id, from: card.tier, loadedMinor },
  });
  res.json({ outcome: 'ok', loadedMinor, card: await cardState(card.id) });
}));

/** The guest's details off a request body: only the keys that were actually sent. */
function guestPatch(body) {
  const patch = {};
  if (body?.guestName !== undefined) patch.guest_name = str(body.guestName, 80) || null;
  if (body?.guestPhone !== undefined) patch.guest_phone = str(body.guestPhone, 30) || null;
  return patch;
}

// POST /api/clubs/:clubId/cards/:cardId/unseat - take one card off its table, leaving the rest.
// With one card per table this never came up: seating the next card displaced the old one. With
// several it does - one guest leaves and their friends stay.
router.post('/:clubId/cards/:cardId/unseat', requireUuidParams('cardId'), canSeat, wrap(async (req, res) => {
  const { clubId, cardId } = req.params;
  const card = await findCard(clubId, { cardId });
  const r = await rpc('club_card_unseat', {
    p_club: clubId, p_card: card.id, p_force: mayForce(req),
    p_actor_name: req.user.displayName || req.user.username,
  });
  if (r.outcome === 'ok') {
    audit('CLUB_CARD_UNSEAT', {
      req, clubId, ticketCode: card.card_code,
      message: `Card ${card.card_code} taken off its table`,
      meta: { cardId: card.id, heldMinor: r.card?.heldMinor },
    });
  }
  reply(res, r);
}));

// PATCH /api/clubs/:clubId/cards/:cardId - guest details, or block a lost card.
// PATCH /api/clubs/:clubId/cards/:cardId - guest details, or block a lost card.
// The till may correct a name or a phone number: they took them, so they are the ones who find the
// typo. Withdrawing a card is a different kind of act and stays with an admin.
router.patch('/:clubId/cards/:cardId', requireUuidParams('cardId'), canSeat, wrap(async (req, res) => {
  const patch = guestPatch(req.body);
  // Changing a card's tier changes its colour and nothing else: no money moves. Upgrading a guest
  // from Silver to Gold is a top-up at the till, recorded as one.
  if (req.body?.tier !== undefined) {
    if (!canTopUpClub(req.user, req.params.clubId) && !canAdminClub(req.user, req.params.clubId)) {
      throw new HttpError(403, 'Forbidden: only the till or an admin may change a card\'s tier');
    }
    const tier = readTier(req.body.tier);
    if (!tier) throw new HttpError(400, 'tier must be silver or gold');
    if (tier === 'silver') {
      const { data: c, error: e } = await supabase.from('club_cards').select('table_id')
        .eq('id', req.params.cardId).eq('club_id', req.params.clubId).maybeSingle();
      if (e) throw e;
      if (c?.table_id) throw new HttpError(409, `${SILVER_NO_TABLE} Take it off its table first.`);
    }
    patch.tier = tier;
  }
  if (req.body?.status !== undefined) {
    if (!canAdminClub(req.user, req.params.clubId)) {
      throw new HttpError(403, 'Forbidden: only a club admin may block or release a card');
    }
    if (!['active', 'blocked', 'lost'].includes(req.body.status)) throw new HttpError(400, 'status must be active, blocked or lost');
    patch.status = req.body.status;
  }
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change');
  const { data, error } = await supabase.from('club_cards').update(patch).eq('id', req.params.cardId)
    .eq('club_id', req.params.clubId).select('id, card_code').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Card not found at this club');
  audit('CLUB_CARD_UPDATE', { req, clubId: req.params.clubId, ticketCode: data.card_code, message: `Card ${data.card_code} updated`, meta: patch });
  res.json({ card: await cardState(data.id) });
}));

// POST /api/clubs/:clubId/close - settle up: clear any unused balance (never paid out) and free the card for reuse.
router.post('/:clubId/close', isAdmin, moneyLimiter, wrap(async (req, res) => {
  const card = await cardFrom(req);
  const r = await rpc('club_card_close', {
    p_club: req.params.clubId, p_card: card.id, p_note: str(req.body?.note, 200),
    p_request: reqId(req), p_actor: req.user.id, p_actor_name: req.user.displayName || req.user.username,
  }, { retryable: !!reqId(req) });
  if (r.outcome === 'ok' && !r.retry) {
    audit('CLUB_CARD_CLOSE', {
      req, clubId: req.params.clubId, ticketCode: card.card_code,
      message: `Card ${card.card_code} closed, ${fmtMinor(r.refundMinor)} unused`,
      meta: { cardId: card.id, refundMinor: r.refundMinor },
    });
  }
  reply(res, r);
}));

// POST /api/clubs/:clubId/adjust - correct a balance by hand. Admin only, always in the log.
router.post('/:clubId/adjust', isAdmin, moneyLimiter, wrap(async (req, res) => {
  const amountMinor = readAmount(req.body, { field: 'amount', allowNegative: true });
  if (amountMinor === 0) throw new HttpError(400, 'Enter an amount to add or remove');
  const note = str(req.body?.note, 200);
  if (!note) throw new HttpError(400, 'A correction needs a reason');
  const card = await cardFrom(req);
  const r = await rpc('club_card_adjust', {
    p_club: req.params.clubId, p_card: card.id, p_amount: amountMinor, p_note: note,
    p_request: reqId(req), p_actor: req.user.id, p_actor_name: req.user.displayName || req.user.username,
  }, { retryable: !!reqId(req) });
  if (r.outcome === 'ok' && !r.retry) {
    audit('CLUB_ADJUST', {
      level: 'warn', req, clubId: req.params.clubId, ticketCode: card.card_code,
      message: `Card ${card.card_code} corrected by ${fmtMinor(amountMinor)} - ${note}`,
      meta: { cardId: card.id, amountMinor, note },
    });
  }
  reply(res, r);
}));

// ═══ Admin: tables ═════════════════════════════════════════════════════════

// 2 and 4 are the club's standard tables; a table for any party (1-50) can still be made on the
// night. The database holds the same range (club_tables_seats_check).
const validSeats = (n) => Number.isInteger(n) && n >= 1 && n <= 50;
const SEATS_MSG = 'Seats must be a whole number from 1 to 50';

// ── Calling for service ────────────────────────────────────────────────────
// Raised by a guest from the table QR (see POST /api/bid/service), ticked off here. Anyone who can
// see the floor can clear one: the person who walks over to table 5 is whoever is nearest, not
// whoever has the right job title.
router.get('/:clubId/service-calls', canView, wrap(async (req, res) => {
  // `*` rather than a column list so this reads the same before and after `kind` was added; a row
  // without a kind is a service call. Auction-help calls belong to the auction panel, not the floor;
  // a waiter, the bill and a top-up at the table are all the floor's (the till watches for top-ups).
  const { data, error } = await supabase.from('club_service_calls')
    .select('*')
    .eq('club_id', req.params.clubId).eq('status', 'open')
    .order('created_at');
  if (error) throw error;
  res.json({
    calls: (data || []).filter((c) => (c.kind || 'service') !== 'auction').map((c) => ({
      id: c.id, tableId: c.table_id, tableLabel: c.table_label, createdAt: c.created_at, kind: c.kind || 'service',
    })),
  });
}));

router.post('/:clubId/service-calls/:callId/ack', requireUuidParams('callId'), canView, wrap(async (req, res) => {
  const r = await rpc('club_service_ack', {
    p_club: req.params.clubId, p_call: req.params.callId,
    // displayName / username, matching every other actor column in this codebase. `name` and
    // `email` are not fields on the public user, so this read undefined - and supabase-js drops an
    // undefined key, which made the call arrive as a three-argument function that does not exist.
    p_actor: req.user.id, p_actor_name: req.user.displayName || req.user.username || null,
  });
  if (r.outcome !== 'ok') throw new HttpError(404, 'That call has already been dealt with');
  audit('CLUB_SERVICE_ACK', {
    req, clubId: req.params.clubId, message: `Service call at table ${r.call.tableLabel} answered`,
  });
  res.json({ ok: true, call: r.call });
}));

// GET - the floor plan as the admin edits it
router.get('/:clubId/tables', canAudit, wrap(async (req, res) => {
  const { data, error } = await supabase.from('club_tables')
    .select('id, label, seats, zone, active, sort, club_cards(id, card_code, status, guest_name, guest_phone, balance_minor, available_minor, seated_at)')
    .eq('club_id', req.params.clubId).order('sort').order('label');
  if (error) throw error;
  res.json({
    tables: data.map((t) => {
      // Seating order, so "standing" means the same thing here as it does on the floor: whoever was
      // put on the table past its seat count. PostgREST gives no order inside an embed, so it is
      // sorted here against the same key club_overview partitions by.
      const cards = (t.club_cards || [])
        .slice()
        .sort((a, b) => String(a.seated_at || '').localeCompare(String(b.seated_at || '')) || String(a.id).localeCompare(String(b.id)))
        .map((c, i) => ({
          id: c.id, cardCode: c.card_code, status: c.status,
          guestName: c.guest_name, guestPhone: c.guest_phone,
          balanceMinor: c.balance_minor, availableMinor: c.available_minor,
          seatedAt: c.seated_at, seatNo: i + 1, standing: i + 1 > t.seats,
        }));
      return {
        id: t.id, label: t.label, seats: t.seats, zone: t.zone, active: t.active, sort: t.sort,
        cards, cardCount: cards.length, standing: cards.filter((c) => c.standing).length,
      };
    }),
  });
}));

router.post('/:clubId/tables', isAdmin, wrap(async (req, res) => {
  const label = str(req.body?.label, 20);
  const seats = Number(req.body?.seats);
  if (!label) throw new HttpError(400, 'The table needs a name');
  if (!validSeats(seats)) throw new HttpError(400, SEATS_MSG);
  const { data, error } = await supabase.from('club_tables').insert({
    club_id: req.params.clubId, label, seats, zone: str(req.body?.zone, 40) || null,
    sort: Number.isInteger(Number(req.body?.sort)) ? Number(req.body.sort) : 0,
  }).select('id, label, seats, zone, active, sort').maybeSingle();
  if (error) throw error.code === '23505' ? new HttpError(409, `Table ${label} already exists`) : error;
  audit('CLUB_TABLE_CREATE', { req, clubId: req.params.clubId, message: `Table ${label} created (${seats} seats)`, meta: { tableId: data.id, seats } });
  res.status(201).json({ table: data });
}));

// POST .../tables/seed - lay out the floor in one go: [{ seats, count, prefix, zone }]
router.post('/:clubId/tables/seed', isAdmin, wrap(async (req, res) => {
  const spec = req.body?.groups;
  if (!Array.isArray(spec) || !spec.length) throw new HttpError(400, 'Give at least one group of tables');
  if (spec.length > 10) throw new HttpError(400, 'At most 10 groups at a time');
  const clean = spec.map((g) => {
    const seats = Number(g?.seats);
    const count = Number(g?.count);
    if (!validSeats(seats)) throw new HttpError(400, SEATS_MSG);
    if (!Number.isInteger(count) || count < 1 || count > 200) throw new HttpError(400, 'Each group needs a count between 1 and 200');
    return { seats, count, prefix: str(g?.prefix, 6) || 'T', zone: str(g?.zone, 40) || null };
  });
  const r = await rpc('club_tables_seed', { p_club: req.params.clubId, p_spec: clean });
  if (r.outcome === 'ok') {
    audit('CLUB_TABLES_SEED', { req, clubId: req.params.clubId, message: `${r.created} tables created`, meta: { groups: clean } });
  }
  reply(res, r);
}));

router.patch('/:clubId/tables/:tableId', requireUuidParams('tableId'), isAdmin, wrap(async (req, res) => {
  const patch = {};
  if (req.body?.label !== undefined) {
    patch.label = str(req.body.label, 20);
    if (!patch.label) throw new HttpError(400, 'The table needs a name');
  }
  if (req.body?.seats !== undefined) {
    if (!validSeats(Number(req.body.seats))) throw new HttpError(400, SEATS_MSG);
    patch.seats = Number(req.body.seats);
  }
  if (req.body?.zone !== undefined) patch.zone = str(req.body.zone, 40) || null;
  if (req.body?.active !== undefined) patch.active = req.body.active === true;
  if (req.body?.sort !== undefined && Number.isInteger(Number(req.body.sort))) patch.sort = Number(req.body.sort);
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change');
  const { data, error } = await supabase.from('club_tables').update(patch).eq('id', req.params.tableId)
    .eq('club_id', req.params.clubId).select('id, label, seats, zone, active, sort').maybeSingle();
  if (error) throw error.code === '23505' ? new HttpError(409, 'Another table already has that name') : error;
  if (!data) throw new HttpError(404, 'Table not found at this club');
  audit('CLUB_TABLE_UPDATE', { req, clubId: req.params.clubId, message: `Table ${data.label} updated`, meta: { tableId: data.id, ...patch } });
  res.json({ table: data });
}));

// A table with money still on its card must not disappear - the ledger would lose its subject.
router.delete('/:clubId/tables/:tableId', requireUuidParams('tableId'), isAdmin, wrap(async (req, res) => {
  // Scoped to this club, not just the table id: the refusal below quotes the card's code, so an
  // unscoped read would tell one club's admin about another club's card if they guessed a table id.
  const { data: card, error: cErr } = await supabase.from('club_cards')
    .select('card_code, held_minor, balance_minor')
    .eq('table_id', req.params.tableId).eq('club_id', req.params.clubId).maybeSingle();
  if (cErr) throw cErr;
  if (card && (card.held_minor > 0 || card.balance_minor !== 0)) {
    throw new HttpError(409, `Card ${card.card_code} on this table still has an open tab. Bill it and close the card first.`);
  }
  const { data, error } = await supabase.from('club_tables').delete().eq('id', req.params.tableId)
    .eq('club_id', req.params.clubId).select('label').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Table not found at this club');
  audit('CLUB_TABLE_DELETE', { level: 'warn', req, clubId: req.params.clubId, message: `Table ${data.label} deleted`, meta: { tableId: req.params.tableId } });
  res.json({ ok: true });
}));

// ═══ Admin: menu ═══════════════════════════════════════════════════════════

router.post('/:clubId/menu', isAdmin, wrap(async (req, res) => {
  const name = str(req.body?.name, 120);
  if (!name) throw new HttpError(400, 'The item needs a name');
  const priceMinor = readAmount(req.body, { field: 'price' });
  const { data, error } = await supabase.from('club_menu_items').insert({
    club_id: req.params.clubId, name, category: str(req.body?.category, 40) || null, price_minor: priceMinor,
  }).select('id, name, category, price_minor, active').maybeSingle();
  if (error) throw error.code === '23505' ? new HttpError(409, `${name} is already on the menu`) : error;
  audit('CLUB_MENU_CREATE', { req, clubId: req.params.clubId, message: `Menu item ${name} added at ${fmtMinor(priceMinor)}`, meta: { itemId: data.id, priceMinor } });
  res.status(201).json({ item: { id: data.id, name: data.name, category: data.category, priceMinor: data.price_minor, active: data.active } });
}));

// A price change applies to orders placed from now on. Orders already taken keep the price the
// guest was quoted, because club_order_items stores the price it charged.
router.patch('/:clubId/menu/:itemId', requireUuidParams('itemId'), isAdmin, wrap(async (req, res) => {
  const patch = {};
  if (req.body?.name !== undefined) {
    patch.name = str(req.body.name, 120);
    if (!patch.name) throw new HttpError(400, 'The item needs a name');
  }
  if (req.body?.category !== undefined) patch.category = str(req.body.category, 40) || null;
  if (req.body?.price !== undefined || req.body?.priceMinor !== undefined) patch.price_minor = readAmount(req.body, { field: 'price' });
  if (req.body?.active !== undefined) patch.active = req.body.active === true;
  if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to change');
  const { data, error } = await supabase.from('club_menu_items').update(patch).eq('id', req.params.itemId)
    .eq('club_id', req.params.clubId).select('id, name, category, price_minor, active').maybeSingle();
  if (error) throw error.code === '23505' ? new HttpError(409, 'Another menu item already has that name') : error;
  if (!data) throw new HttpError(404, 'Menu item not found at this club');
  audit('CLUB_MENU_UPDATE', { req, clubId: req.params.clubId, message: `Menu item ${data.name} updated`, meta: { itemId: data.id, ...patch } });
  res.json({ item: { id: data.id, name: data.name, category: data.category, priceMinor: data.price_minor, active: data.active } });
}));

// Retiring keeps history intact; deleting is only offered for an item nothing was ever ordered from.
router.delete('/:clubId/menu/:itemId', requireUuidParams('itemId'), isAdmin, wrap(async (req, res) => {
  // The item must belong to this club before anything is reported about it.
  const { data: own, error: oErr } = await supabase.from('club_menu_items')
    .select('id').eq('id', req.params.itemId).eq('club_id', req.params.clubId).maybeSingle();
  if (oErr) throw oErr;
  if (!own) throw new HttpError(404, 'Menu item not found at this club');
  const { count, error: cErr } = await supabase.from('club_order_items')
    .select('id', { count: 'exact', head: true }).eq('menu_item_id', req.params.itemId);
  if (cErr) throw cErr;
  if (count > 0) throw new HttpError(409, 'This item has been ordered. Turn it off instead of deleting it, so the bills keep their history.');
  const { data, error } = await supabase.from('club_menu_items').delete().eq('id', req.params.itemId)
    .eq('club_id', req.params.clubId).select('name').maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Menu item not found at this club');
  audit('CLUB_MENU_DELETE', { req, clubId: req.params.clubId, message: `Menu item ${data.name} deleted`, meta: { itemId: req.params.itemId } });
  res.json({ ok: true });
}));

// ═══ Admin: nightly sessions ═══════════════════════════════════════════════
// A club's night crosses midnight, so the trading day is the venue's local date shifted back by
// its cutover hour - see the migration for why a calendar date gets this wrong every night.
//
// Nothing here is required for the floor to work: the first movement of money opens the night by
// itself, through a database trigger. Only closing is an act of admin, because only a person can
// say the night is over. That asymmetry is deliberate - a session that had to be opened by hand
// would mean that the one night somebody forgot, every top-up on the floor failed.

const shapeSession = (s) => ({
  id: s.id, businessDate: s.business_date, seq: s.seq, status: s.status,
  openedAt: s.opened_at, openedByName: s.opened_by_name,
  closedAt: s.closed_at, closedByName: s.closed_by_name,
  note: s.note, frozen: s.report != null,
  // The totals the list needs, lifted out of the frozen z-report so the list is one query.
  loadedMinor: s.report?.loadedMinor ?? null,
  billedMinor: s.report?.billedMinor ?? null,
  bills: s.report?.bills ?? null,
});

// GET .../sessions - the nights, newest first. An unclosed older night shows up here for the
// manager to settle; that is the point of not auto-closing.
router.get('/:clubId/sessions', canAudit, wrap(async (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
  const { data, error } = await supabase.from('club_sessions')
    .select('id, business_date, seq, status, opened_at, opened_by_name, closed_at, closed_by_name, note, report')
    .eq('club_id', req.params.clubId)
    .order('business_date', { ascending: false }).order('seq', { ascending: false })
    .limit(limit);
  if (error) throw error;
  res.json({ sessions: data.map(shapeSession) });
}));

// POST .../sessions/open - start the night before service, so the floor screen has a date on it
// from the first scan rather than from the first rupee.
router.post('/:clubId/sessions/open', isAdmin, wrap(async (req, res) => {
  const r = await rpc('club_session_open', {
    p_club: req.params.clubId, p_actor: req.user.id,
    p_actor_name: req.user.displayName || req.user.username, p_note: str(req.body?.note, 200) || null,
  });
  if (r.outcome !== 'ok') return res.status(statusFor(r.outcome)).json(failure(r));
  if (!r.already) {
    audit('CLUB_SESSION_OPEN', {
      req, clubId: req.params.clubId,
      message: `Night of ${r.session.businessDate} opened`, meta: { sessionId: r.session.id },
    });
  }
  res.json(r);
}));

// POST .../sessions/:sessionId/close - the z-report. Freezes the night's figures, so a correction
// made two days later lands in whatever night is open then instead of rewriting a signed-off one.
router.post('/:clubId/sessions/:sessionId/close', requireUuidParams('sessionId'), isAdmin, moneyLimiter,
  wrap(async (req, res) => {
    const { clubId, sessionId } = req.params;
    const r = await rpc('club_session_close', {
      p_club: clubId, p_session: sessionId, p_force: req.body?.force === true,
      p_actor: req.user.id, p_actor_name: req.user.displayName || req.user.username,
      p_note: str(req.body?.note, 200) || null,
    });

    // Closing over unsettled tabs is legitimate - a guest may leave value on a card for next week -
    // so say exactly what is outstanding and let an admin decide, rather than just refusing.
    if (r.outcome === 'unsettled') {
      const bits = [];
      if (r.openOrders) bits.push(`${r.openOrders} round${r.openOrders === 1 ? '' : 's'} not yet billed`);
      if (r.cards) bits.push(`${r.cards} card${r.cards === 1 ? '' : 's'} still holding ₹${fmtMinor(r.balanceMinor)}`);
      return res.status(409).json({
        ...failure(r),
        error: `The night is not settled: ${bits.join(' and ')}. Close it anyway to freeze the z-report as it stands.`,
      });
    }
    if (r.outcome !== 'ok') return res.status(statusFor(r.outcome)).json(failure(r));

    const z = r.report || {};
    audit('CLUB_SESSION_CLOSE', {
      req, clubId, message: `Night of ${z.session?.businessDate} closed: loaded ₹${fmtMinor(z.loadedMinor || 0)}, billed ₹${fmtMinor(z.billedMinor || 0)}`,
      meta: { sessionId, forced: req.body?.force === true, closedUnsettled: z.closedUnsettled === true },
    });
    res.json(r);
  }));

// GET .../sessions/:sessionId/report - one night's z-report: frozen if the night is closed,
// computed live while it is still running so the manager can watch it build.
router.get('/:clubId/sessions/:sessionId/report', requireUuidParams('sessionId'), canAudit, wrap(async (req, res) => {
  const r = await rpc('club_session_report', { p_club: req.params.clubId, p_session: req.params.sessionId });
  if (r?.outcome === 'not_found') throw new HttpError(404, 'That night is not one of this club\'s');
  res.json({ report: r });
}));

// ═══ Admin: settings, report, export ═══════════════════════════════════════

router.get('/:clubId/settings', canAudit, wrap(async (req, res) => {
  const s = await clubSettings(req.params.clubId);
  res.json({ settings: shapeSettings(s) });
}));

// Is the off-site copy of tonight keeping up? Behind canAudit because a stalled mirror is an
// owner's problem, not a waiter's - and because the answer names the service account's address,
// which is the one credential-adjacent string in the whole response.
router.get('/:clubId/mirror', canAudit, wrap(async (req, res) => {
  const cfg = mirrorConfig();
  const out = {
    enabled: cfg.enabled,
    tab: cfg.tab,
    serviceAccountEmail: cfg.serviceAccountEmail,
    sheetUrl: cfg.sheetId ? `https://docs.google.com/spreadsheets/d/${cfg.sheetId}/edit` : '',
    configError: cfg.error || '',
    intervalMs: cfg.intervalMs,
  };
  // The queue is reported whether or not shipping is switched on: the triggers fill it regardless,
  // so a club that turns the mirror on later still has the whole history waiting to go.
  const { data, error } = await supabase.rpc('club_mirror_status', { p_club: req.params.clubId });
  if (error) throw error;
  res.json({ mirror: { ...out, ...(data || {}) } });
}));

const shapeSettings = (s) => ({
  currency: s.currency, lowBalanceMinor: s.low_balance_minor,
  overdraftLimitMinor: s.overdraft_limit_minor, allowCustomItems: s.allow_custom_items,
  maxBalanceMinor: s.max_balance_minor ?? 0,
  silverLoadMinor: s.silver_load_minor ?? 100_000, goldLoadMinor: s.gold_load_minor ?? 150_000,
  listedCardsOnly: s.listed_cards_only === true,
});

router.patch('/:clubId/settings', isAdmin, wrap(async (req, res) => {
  const row = { club_id: req.params.clubId, updated_at: new Date().toISOString() };
  const current = await clubSettings(req.params.clubId);
  row.currency = req.body?.currency !== undefined ? (str(req.body.currency, 8) || 'INR') : current.currency;
  row.low_balance_minor = req.body?.lowBalance !== undefined || req.body?.lowBalanceMinor !== undefined
    ? readAmount(req.body, { field: 'lowBalance' }) : current.low_balance_minor;
  row.overdraft_limit_minor = req.body?.overdraftLimit !== undefined || req.body?.overdraftLimitMinor !== undefined
    ? readAmount(req.body, { field: 'overdraftLimit' }) : current.overdraft_limit_minor;
  row.allow_custom_items = req.body?.allowCustomItems !== undefined ? req.body.allowCustomItems === true : current.allow_custom_items;
  row.max_balance_minor = req.body?.maxBalance !== undefined || req.body?.maxBalanceMinor !== undefined
    ? readAmount(req.body, { field: 'maxBalance' }) : (current.max_balance_minor ?? 0);
  // What a Silver and a Gold card come loaded with. Applies to cards issued from now on.
  row.silver_load_minor = req.body?.silverLoad !== undefined || req.body?.silverLoadMinor !== undefined
    ? readAmount(req.body, { field: 'silverLoad' }) : (current.silver_load_minor ?? 100_000);
  row.gold_load_minor = req.body?.goldLoad !== undefined || req.body?.goldLoadMinor !== undefined
    ? readAmount(req.body, { field: 'goldLoad' }) : (current.gold_load_minor ?? 150_000);
  // Only cards on the club's list. Written only when the column exists or is being set, so this route
  // keeps working on a database that has not had the card-list migration yet.
  if (req.body?.listedCardsOnly !== undefined) {
    row.listed_cards_only = req.body.listedCardsOnly === true;
    if (row.listed_cards_only) {
      const { count, error: cErr } = await supabase.from('club_card_list').select('id', { count: 'exact', head: true }).eq('club_id', req.params.clubId);
      if (cErr) throw cErr;
      // Switching it on with an empty list would refuse every card in the building.
      if (!count) throw new HttpError(409, 'Upload the card list first - with an empty list every card would be refused.');
    }
  } else if ('listed_cards_only' in current) row.listed_cards_only = current.listed_cards_only;

  const { data, error } = await supabase.from('club_settings').upsert(row, { onConflict: 'club_id' }).select('*').maybeSingle();
  if (error) throw error;
  audit('CLUB_SETTINGS', { req, clubId: req.params.clubId, message: 'Club settings changed', meta: shapeSettings(data) });
  res.json({ settings: shapeSettings(data) });
}));

/**
 * ?sessionId=... narrows a report or an export to one night. Checked against this club rather than
 * passed straight through: every query below also filters by club_id, so a foreign id would come
 * back as zeros, and silently empty is a worse answer than "not this club's".
 */
async function sessionScope(req) {
  const id = req.query.sessionId;
  if (id === undefined || id === '' || id === 'all') return null;
  if (!isUuid(id)) throw new HttpError(400, 'sessionId must be a session id, or "all"');
  const { data, error } = await supabase.from('club_sessions')
    .select('id, business_date').eq('id', id).eq('club_id', req.params.clubId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'That night is not one of this club\'s');
  return data;
}

router.get('/:clubId/report', canAudit, wrap(async (req, res) => {
  const sess = await sessionScope(req);
  res.json({ report: await rpc('club_report', { p_club: req.params.clubId, p_session: sess?.id ?? null }) });
}));

/** Page through a club table, optionally narrowed to one night. */
async function allRows(table, select, clubId, orderBy, sessionId) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select(select).eq('club_id', clubId);
    if (sessionId) q = q.eq('session_id', sessionId);
    const { data, error } = await q.order(orderBy).range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

// A filename that says which night it is, so a folder of exports is still readable in a month.
const csvName = (what, sess) => `club-${what}${sess ? `-${sess.business_date}` : ''}.csv`;

// GET .../club/export/ledger - every movement of money, for the accounts. ?sessionId= for one night.
router.get('/:clubId/export/ledger', canAudit, wrap(async (req, res) => {
  const sess = await sessionScope(req);
  const rows = await allRows('club_ledger',
    'created_at, kind, amount_minor, balance_after_minor, method, note, actor_name, club_sessions(business_date), club_cards(card_code, club_tables(label))',
    req.params.clubId, 'id', sess?.id);
  audit('CLUB_EXPORT', {
    req, clubId: req.params.clubId,
    message: `Exported club ledger (${rows.length} rows${sess ? `, night of ${sess.business_date}` : ', all nights'})`,
  });
  sendCsv(res, csvName('ledger', sess),
    ['at', 'night', 'table', 'card', 'kind', 'amount', 'balance_after', 'method', 'by', 'note'],
    rows.map((r) => [r.created_at, r.club_sessions?.business_date, r.club_cards?.club_tables?.label,
      r.club_cards?.card_code, r.kind, fmtMinor(r.amount_minor), fmtMinor(r.balance_after_minor),
      r.method, r.actor_name, r.note]));
}));

// GET .../club/export/bills - one row per bill. ?sessionId= for one night.
router.get('/:clubId/export/bills', canAudit, wrap(async (req, res) => {
  const sess = await sessionScope(req);
  const rows = await allRows('club_bills',
    'created_at, amount_minor, orders_count, over_limit, note, billed_by_name, club_sessions(business_date), club_tables(label), club_bill_allocations(amount_minor, club_cards(card_code, guest_name))',
    req.params.clubId, 'created_at', sess?.id);
  audit('CLUB_EXPORT', {
    req, clubId: req.params.clubId,
    message: `Exported club bills (${rows.length} rows${sess ? `, night of ${sess.business_date}` : ', all nights'})`,
  });
  // One row per bill, with the split spelled out in two columns: which cards paid, and how much
  // each. An accountant reading this must be able to see a clubbed bill without a second file.
  sendCsv(res, csvName('bills', sess),
    ['at', 'night', 'table', 'cards', 'split', 'amount', 'orders', 'past_balance', 'billed_by', 'note'],
    rows.map((r) => {
      const allocs = r.club_bill_allocations || [];
      return [r.created_at, r.club_sessions?.business_date, r.club_tables?.label,
        allocs.map((a) => a.club_cards?.card_code).filter(Boolean).join(' + '),
        allocs.map((a) => `${a.club_cards?.card_code || '?'}=${fmtMinor(a.amount_minor)}`).join(' + '),
        fmtMinor(r.amount_minor), r.orders_count,
        r.over_limit ? 'yes' : 'no', r.billed_by_name, r.note];
    }));
}));

/** Trim a string from a request body to a maximum length; '' when it is absent or blank. */
function str(v, max) {
  return String(v ?? '').trim().slice(0, max);
}

// ═══ The card list: the only QR codes this club accepts ════════════════════
// Codes only - no guest, no money. See supabase/migrations/20261230000000_club_card_list.sql.
const canSeeList = gate((u, c) => canAdminClub(u, c) || canAuditClub(u, c), 'see the card list');
const MAX_LIST_UPLOAD = 5000;
// A printed card's code: letters, digits and the few separators a code ever has. Anything else is a
// stray cell from a spreadsheet, not a card.
const CODE_RE = /^[A-Z0-9][A-Z0-9._\-/]{0,59}$/;

/** Read an uploaded list: normalised, de-duplicated, each rejected line kept with its reason. */
function readCodeList(input) {
  if (!Array.isArray(input)) throw new HttpError(400, 'codes must be a list');
  if (input.length > MAX_LIST_UPLOAD) throw new HttpError(413, `At most ${MAX_LIST_UPLOAD} codes at a time - split the file`);
  const codes = []; const invalid = []; const seen = new Set(); let duplicates = 0;
  for (const raw of input) {
    const code = normalizeCardCode(raw);
    if (!code) continue;                                   // blank lines are not mistakes
    if (!CODE_RE.test(code)) { if (invalid.length < 50) invalid.push(String(raw).slice(0, 60)); continue; }
    if (seen.has(code)) { duplicates += 1; continue; }
    seen.add(code); codes.push(code);
  }
  return { codes, invalid, invalidCount: invalid.length, duplicates };
}

async function listedAmong(clubId, codes) {
  const have = new Set();
  for (let i = 0; i < codes.length; i += 300) {
    const { data, error } = await supabase.from('club_card_list').select('card_code').eq('club_id', clubId).in('card_code', codes.slice(i, i + 300));
    if (error) throw error;
    for (const r of data || []) have.add(r.card_code);
  }
  return have;
}

// GET /api/clubs/:clubId/card-list?q=&limit=&offset= - the list, a page at a time, with whether each
// code has been used yet.
router.get('/:clubId/card-list', canSeeList, wrap(async (req, res) => {
  const { clubId } = req.params;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const q = normalizeCardCode(req.query.q);
  let query = supabase.from('club_card_list').select('card_code, added_at, added_by_name', { count: 'exact' })
    .eq('club_id', clubId).order('card_code').range(offset, offset + limit - 1);
  if (q) query = query.ilike('card_code', `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
  const { data, error, count } = await query;
  if (error) throw error;
  const codes = (data || []).map((r) => r.card_code);
  const used = new Map();
  if (codes.length) {
    const { data: cards, error: cErr } = await supabase.from('club_cards').select('card_code, status, tier').eq('club_id', clubId).in('card_code', codes);
    if (cErr) throw cErr;
    for (const c of cards || []) used.set(c.card_code, c);
  }
  const { count: total, error: tErr } = await supabase.from('club_card_list').select('id', { count: 'exact', head: true }).eq('club_id', clubId);
  if (tErr) throw tErr;
  const settings = await clubSettings(clubId);
  res.json({
    total: total || 0, matching: count || 0, enforced: settings.listed_cards_only === true,
    codes: (data || []).map((r) => ({
      code: r.card_code, addedAt: r.added_at, addedBy: r.added_by_name || null,
      card: used.has(r.card_code) ? { status: used.get(r.card_code).status, tier: used.get(r.card_code).tier || null } : null,
    })),
  });
}));

// POST /api/clubs/:clubId/card-list { codes: [...], dryRun } - add codes. dryRun says what would
// happen and writes nothing: the admin sees the counts before committing.
router.post('/:clubId/card-list', isAdmin, wrap(async (req, res) => {
  const { clubId } = req.params;
  const { codes, invalid, invalidCount, duplicates } = readCodeList(req.body?.codes);
  const have = await listedAmong(clubId, codes);
  const fresh = codes.filter((c) => !have.has(c));
  const summary = { received: codes.length + invalidCount + duplicates, new: fresh.length, already: have.size, duplicates, invalid, invalidCount, sample: fresh.slice(0, 10) };
  if (req.body?.dryRun === true || !fresh.length) return res.json({ ...summary, added: 0, dryRun: req.body?.dryRun === true });

  const who = req.user.displayName || req.user.username;
  for (let i = 0; i < fresh.length; i += 500) {
    const { error } = await supabase.from('club_card_list')
      .upsert(fresh.slice(i, i + 500).map((card_code) => ({ club_id: clubId, card_code, added_by_name: who })), { onConflict: 'club_id,card_code', ignoreDuplicates: true });
    if (error) throw error;
  }
  audit('CLUB_CARD_LIST_ADD', { req, clubId, message: `${fresh.length} card code${fresh.length === 1 ? '' : 's'} added to the card list`, meta: { added: fresh.length, already: have.size, invalidCount, duplicates } });
  res.json({ ...summary, added: fresh.length });
}));

// POST /api/clubs/:clubId/card-list/remove { codes } | { all: true } - take codes off the list. Cards
// already issued are untouched; the code simply cannot be used to make a new one.
router.post('/:clubId/card-list/remove', isAdmin, wrap(async (req, res) => {
  const { clubId } = req.params;
  let removed = 0;
  if (req.body?.all === true) {
    const settings = await clubSettings(clubId);
    if (settings.listed_cards_only) throw new HttpError(409, 'Turn off "Only accept cards on the list" before clearing it - an empty list would refuse every card.');
    const { count, error } = await supabase.from('club_card_list').delete({ count: 'exact' }).eq('club_id', clubId);
    if (error) throw error;
    removed = count || 0;
  } else {
    const { codes } = readCodeList(req.body?.codes);
    if (!codes.length) throw new HttpError(400, 'No codes to remove');
    for (let i = 0; i < codes.length; i += 300) {
      const { count, error } = await supabase.from('club_card_list').delete({ count: 'exact' }).eq('club_id', clubId).in('card_code', codes.slice(i, i + 300));
      if (error) throw error;
      removed += count || 0;
    }
  }
  audit('CLUB_CARD_LIST_REMOVE', { req, clubId, level: 'warn', message: `${removed} card code${removed === 1 ? '' : 's'} removed from the card list${req.body?.all ? ' (the whole list)' : ''}`, meta: { removed, all: req.body?.all === true } });
  res.json({ removed });
}));

// GET /api/clubs/:clubId/card-list/export - the whole list as CSV, with whether each code is in use.
router.get('/:clubId/card-list/export', canSeeList, wrap(async (req, res) => {
  const { clubId } = req.params;
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('club_card_list').select('card_code, added_at, added_by_name').eq('club_id', clubId).order('card_code').range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const used = new Map();
  for (let i = 0; i < rows.length; i += 300) {
    const { data, error } = await supabase.from('club_cards').select('card_code, status, tier').eq('club_id', clubId).in('card_code', rows.slice(i, i + 300).map((r) => r.card_code));
    if (error) throw error;
    for (const c of data || []) used.set(c.card_code, c);
  }
  sendCsv(res, 'card-list.csv', ['card_code', 'in_use', 'status', 'tier', 'added_at', 'added_by'],
    rows.map((r) => [r.card_code, used.has(r.card_code) ? 'yes' : 'no', used.get(r.card_code)?.status || '', used.get(r.card_code)?.tier || '', r.added_at, r.added_by_name || '']));
}));

// A database that has not had the card-list migration yet: say so in words an admin can act on,
// rather than PostgREST's "schema cache" message.
router.use((err, req, res, next) => {
  if (/club_card_list/.test(String(err?.message || '')) && (err.code === 'PGRST205' || err.code === '42P01')) {
    return res.status(503).json({ error: 'The card list is not switched on for this database yet. It needs a one-time update - ask whoever runs the system.', code: 'card_list_not_installed' });
  }
  next(err);
});

export default router;
