import { createHash } from 'node:crypto';
import { supabase } from './supabase.js';
import { HttpError, isUuid, normalizeCode } from './http.js';
import { audit } from './audit.js';
import { emitClubAlert } from './alerts.js';

// ── Money ──────────────────────────────────────────────────────────────────
// Everything on the wire and in the database is an integer count of minor units (paise / cents).
// Floats are never used for money: ten rounds of 33.33 must add up to exactly 333.30.
const MAX_MINOR = 100_000_000_00; // 100 crore in paise - a sanity ceiling, not a business rule

/**
 * Reads an amount from a request. Accepts `amountMinor` (an integer, preferred) or `amount`
 * (a major-unit string/number such as "1500.50", which is rounded to the nearest minor unit).
 */
export function readAmount(body, { field = 'amount', allowNegative = false } = {}) {
  const minorKey = `${field}Minor`;
  let minor;
  if (body?.[minorKey] !== undefined) {
    minor = Number(body[minorKey]);
    if (!Number.isInteger(minor)) throw new HttpError(400, `${minorKey} must be a whole number of paise`);
  } else if (body?.[field] !== undefined) {
    const major = Number(body[field]);
    if (!Number.isFinite(major)) throw new HttpError(400, `${field} must be a number`);
    minor = Math.round(major * 100);
  } else {
    throw new HttpError(400, `${field} is required`);
  }
  if (!allowNegative && minor < 0) throw new HttpError(400, `${field} cannot be negative`);
  if (Math.abs(minor) > MAX_MINOR) throw new HttpError(400, `${field} is too large`);
  return minor;
}

export const fmtMinor = (m) => (m / 100).toFixed(2);

// ── Card codes ─────────────────────────────────────────────────────────────
// Table cards carry a QR code, but the normalisation is still the gate's (trim, upper-case, strip
// Code39 asterisks) so that a card typed by hand and a card read by the camera resolve to one row.
// Note what the upper-casing means for whoever prints the cards: codes are matched case-INSENSITIVELY,
// so `a7kx` and `A7KX` are the same card. Generate them from an alphabet that assumes that - don't
// rely on case for uniqueness. The asterisk strip is a Code39 leftover and harmless to a QR payload.
export const normalizeCardCode = (v) => normalizeCode(v).slice(0, 60);

// ── RPC plumbing ───────────────────────────────────────────────────────────
const isNetworkError = (e) => /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|network/i.test(String(e?.message || ''));

/**
 * Call a club function. Retried only when the caller supplied a requestId: the function is then
 * idempotent for that id, so a lost response can safely be asked for again. Without one a retry
 * could charge a guest twice, so a single attempt is made.
 */
async function rpc(name, args, { retryable = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await supabase.rpc(name, args);
    if (!res.error || !retryable || attempt >= 2 || !isNetworkError(res.error)) {
      if (res.error) throw res.error;
      return res.data;
    }
    await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
  }
}

/** Turns an `outcome` from a club function into the HTTP status the route should answer with. */
const STATUS = {
  ok: 200,
  invalid: 400,
  not_found: 404,
  no_table: 404,
  card_inactive: 409,
  insufficient: 409,
  nothing_to_bill: 409,
  has_open_orders: 409,
  overdrawn: 409,
  over_cap: 409,
  table_inactive: 409,
  not_open: 409,
  table_taken: 409,
  card_taken: 409,
  table_busy: 409,
  unsettled: 409,
  already_closed: 409,
  mismatch: 409,
  not_on_table: 409,
};
export const statusFor = (outcome) => STATUS[outcome] ?? 500;

const MESSAGES = {
  not_found: 'Card not found at this club',
  no_table: 'Table not found at this club',
  card_inactive: 'This card is not active',
  nothing_to_bill: 'Nothing to bill - no open items on this card',
  has_open_orders: 'Bill the open items before closing this card',
  overdrawn: 'This card is overdrawn. Record a correction for the shortfall before closing it.',
  table_inactive: 'That table is out of service.',
  not_open: 'That order has already been billed or cancelled',
  table_taken: 'Another card is already on this table',
  card_taken: 'That card is already on another table',
  already_closed: 'That night has already been closed',
  mismatch: 'The amounts taken off the cards must add up to the table total',
  not_on_table: 'One of those cards is no longer at this table',
};

/** A uniform { error } body for a non-ok outcome, keeping whatever detail the function returned. */
export function failure(r) {
  const { outcome, message, card, ...rest } = r || {};
  return { error: message || MESSAGES[outcome] || 'The request could not be completed', code: outcome, card, ...rest };
}

// ── Card lookup ────────────────────────────────────────────────────────────
/** Resolve a card by id or by scanned/typed code, at one club. Throws 404 when there is none. */
export async function findCard(clubId, { cardId, cardCode }) {
  let q = supabase.from('club_cards').select('id, card_code, status, table_id').eq('club_id', clubId);
  if (isUuid(cardId)) q = q.eq('id', cardId);
  else {
    const code = normalizeCardCode(cardCode);
    if (!code) throw new HttpError(400, 'Scan a card or give a card id');
    q = q.eq('card_code', code);
  }
  const { data, error } = await q.maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, 'Card not found at this club');
  return data;
}

/** The full state of one card: identity, table, the four money numbers and its open orders. */
export async function cardState(cardId) {
  return rpc('club_card_json', { p_card: cardId });
}

export async function clubSettings(clubId) {
  const { data, error } = await supabase.from('club_settings').select('*').eq('club_id', clubId).maybeSingle();
  if (error) throw error;
  // Must match the defaults in club_settings_for(), or a club with no saved settings row would be
  // described differently depending on which side answered.
  return data || {
    club_id: clubId, currency: 'INR', low_balance_minor: 50_000,
    overdraft_limit_minor: 0, allow_custom_items: true, max_balance_minor: 0,
    silver_load_minor: 100_000, gold_load_minor: 150_000,
  };
}

// ── Silver and Gold ────────────────────────────────────────────────────────
export const TIERS = ['silver', 'gold'];
export const readTier = (v) => (TIERS.includes(String(v || '').toLowerCase()) ? String(v).toLowerCase() : null);

/**
 * Give a card its tier and, on a fresh tab, the money that comes with it - Silver Rs 1,000 and Gold
 * Rs 1,500 by default, both club settings an admin can change at any time.
 *
 * The money is an ordinary top-up (method 'tier'), so the cap, the lien and the statement treat it
 * exactly like cash at the till. It is loaded once per tab: the request id is derived from the card
 * and the moment its tab opened, so a retried request or a second tap cannot load it twice, and a
 * card that already has money on this tab is given its tier and nothing else.
 */
export async function issueTier({ req, clubId, cardId, tier }) {
  if (!tier) return null;
  const { data: card, error } = await supabase.from('club_cards')
    .update({ tier }).eq('id', cardId).eq('club_id', clubId)
    .select('id, card_code, opened_at, loaded_minor, status').maybeSingle();
  if (error) throw error;
  if (!card || card.status !== 'active' || card.loaded_minor > 0) return { tier, loadedMinor: 0 };
  const settings = await clubSettings(clubId);
  const amountMinor = Number(settings[`${tier}_load_minor`] ?? (tier === 'gold' ? 150_000 : 100_000));
  if (!(amountMinor > 0)) return { tier, loadedMinor: 0 };
  const h = createHash('sha1').update(`tier:${card.id}:${card.opened_at}`).digest('hex');
  const requestId = `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const r = await topUp({
    req, user: req.user, clubId, card, amountMinor, method: 'tier',
    note: `${tier === 'gold' ? 'Gold' : 'Silver'} card - loaded on issue`, requestId,
  });
  return { tier, loadedMinor: r.outcome === 'ok' ? amountMinor : 0, outcome: r.outcome };
}

// ── The four money operations ──────────────────────────────────────────────

export async function topUp({ req, user, clubId, card, amountMinor, method, note, requestId }) {
  const r = await rpc('club_topup', {
    p_club: clubId, p_card: card.id, p_amount: amountMinor,
    p_method: method || null, p_note: note || null,
    p_request: requestId || null, p_actor: user.id, p_actor_name: user.displayName || user.username,
  }, { retryable: !!requestId });

  // The cap exists to catch a zero too many at the till, so the refusal has to say the real numbers
  // rather than just "no" - otherwise the till cannot tell a typo from a policy they did not know.
  if (r.outcome === 'over_cap') {
    r.message = `That would take the card to ${fmtMinor(r.balanceMinor + amountMinor)}, over this club's ${fmtMinor(r.maxBalanceMinor)} limit. At most ${fmtMinor(r.allowedMinor)} can be added.`;
    audit('CLUB_TOPUP_REFUSED', {
      level: 'warn', req, user, clubId, ticketCode: card.card_code,
      message: `Top-up of ${fmtMinor(amountMinor)} on card ${card.card_code}${label(r.card)} refused: over the ${fmtMinor(r.maxBalanceMinor)} cap`,
      meta: { cardId: card.id, amountMinor, maxBalanceMinor: r.maxBalanceMinor, balanceMinor: r.balanceMinor },
    });
    return r;
  }

  if (r.outcome === 'ok' && !r.retry) {
    audit('CLUB_TOPUP', {
      req, user, clubId, ticketCode: card.card_code,
      message: `Card ${card.card_code}${label(r.card)} topped up by ${fmtMinor(amountMinor)}${method ? ` (${method})` : ''} - balance now ${fmtMinor(r.card.balanceMinor)}`,
      meta: { cardId: card.id, amountMinor, method: method || null, note: note || null, balanceMinor: r.card.balanceMinor, requestId: requestId || null },
    });
  }
  return r;
}

export async function addOrder({ req, user, clubId, card, items, note, force, requestId }) {
  const r = await rpc('club_order_add', {
    p_club: clubId, p_card: card.id, p_items: items, p_note: note || null, p_force: !!force,
    p_request: requestId || null, p_actor: user.id, p_actor_name: user.displayName || user.username,
  }, { retryable: !!requestId });

  const who = user.displayName || user.username;

  // The notification the floor actually needs: this card cannot cover what is about to be served.
  if (r.outcome === 'insufficient') {
    const msg = `Card ${card.card_code}${label(r.card)} cannot cover ${fmtMinor(r.totalMinor)} - short by ${fmtMinor(r.shortfallMinor)} (${who})`;
    audit('CLUB_INSUFFICIENT', {
      level: 'warn', req, user, clubId, ticketCode: card.card_code, message: msg,
      meta: { cardId: card.id, totalMinor: r.totalMinor, shortfallMinor: r.shortfallMinor, availableMinor: r.card?.availableMinor, stage: 'order' },
    });
    emitClubAlert('CLUB_INSUFFICIENT', { clubId, level: 'error', message: msg, club: clubAlert(r.card, { shortfallMinor: r.shortfallMinor, totalMinor: r.totalMinor, actor: who, stage: 'order' }) });
    return r;
  }

  if (r.outcome === 'ok' && !r.retry) {
    audit('CLUB_ORDER', {
      level: r.overLimit ? 'warn' : 'info', req, user, clubId, ticketCode: card.card_code,
      message: `${who} assigned ${fmtMinor(r.totalMinor)} to card ${card.card_code}${label(r.card)}${r.overLimit ? ' PAST its balance' : ''} - ${fmtMinor(r.card.availableMinor)} spendable, ${fmtMinor(r.card.heldMinor)} on hold`,
      meta: { cardId: card.id, orderId: r.orderId, totalMinor: r.totalMinor, overLimit: r.overLimit, items, note: note || null, availableMinor: r.card.availableMinor, heldMinor: r.card.heldMinor, requestId: requestId || null },
    });

    if (r.overLimit) {
      const msg = `Card ${card.card_code}${label(r.card)} was served ${fmtMinor(r.totalMinor)} past its balance by ${who} - ${fmtMinor(r.card.availableMinor)} spendable`;
      emitClubAlert('CLUB_OVER_LIMIT', { clubId, level: 'error', message: msg, club: clubAlert(r.card, { totalMinor: r.totalMinor, actor: who, stage: 'order' }) });
    } else if (r.lowBalance) {
      const msg = `Card ${card.card_code}${label(r.card)} is running low - ${fmtMinor(r.card.availableMinor)} left after ${fmtMinor(r.totalMinor)} of items`;
      audit('CLUB_LOW_BALANCE', { level: 'warn', req, user, clubId, ticketCode: card.card_code, message: msg, meta: { cardId: card.id, availableMinor: r.card.availableMinor, lowBalanceMinor: r.lowBalanceMinor } });
      emitClubAlert('CLUB_LOW_BALANCE', { clubId, level: 'warn', message: msg, club: clubAlert(r.card, { totalMinor: r.totalMinor, actor: who, stage: 'order' }) });
    }
  }
  return r;
}

export async function voidOrder({ req, user, clubId, orderId, reason }) {
  const who = user.displayName || user.username;
  const r = await rpc('club_order_void', { p_club: clubId, p_order: orderId, p_reason: reason || null, p_actor_name: who });
  if (r.outcome === 'ok') {
    audit('CLUB_ORDER_VOID', {
      level: 'warn', req, user, clubId, ticketCode: r.card?.cardCode,
      message: `${who} cancelled ${fmtMinor(r.releasedMinor)} of items on card ${r.card?.cardCode}${label(r.card)}${reason ? ` - ${reason}` : ''}`,
      meta: { orderId, releasedMinor: r.releasedMinor, reason: reason || null, availableMinor: r.card?.availableMinor },
    });
  }
  return r;
}

export async function billCard({ req, user, clubId, card, orderIds, note, force, requestId }) {
  const who = user.displayName || user.username;
  const r = await rpc('club_bill', {
    p_club: clubId, p_card: card.id, p_orders: orderIds?.length ? orderIds : null,
    p_note: note || null, p_force: !!force,
    p_request: requestId || null, p_actor: user.id, p_actor_name: who,
  }, { retryable: !!requestId });

  if (r.outcome === 'insufficient') {
    const msg = `Card ${card.card_code}${label(r.card)} cannot settle ${fmtMinor(r.amountMinor)} - short by ${fmtMinor(r.shortfallMinor)} (${who})`;
    audit('CLUB_INSUFFICIENT', {
      level: 'warn', req, user, clubId, ticketCode: card.card_code, message: msg,
      meta: { cardId: card.id, amountMinor: r.amountMinor, shortfallMinor: r.shortfallMinor, balanceMinor: r.card?.balanceMinor, stage: 'bill' },
    });
    emitClubAlert('CLUB_INSUFFICIENT', { clubId, level: 'error', message: msg, club: clubAlert(r.card, { shortfallMinor: r.shortfallMinor, totalMinor: r.amountMinor, actor: who, stage: 'bill' }) });
    return r;
  }

  if (r.outcome === 'ok' && !r.retry) {
    audit('CLUB_BILL', {
      level: r.overLimit ? 'warn' : 'info', req, user, clubId, ticketCode: card.card_code,
      message: `${who} billed ${fmtMinor(r.amountMinor)} on card ${card.card_code}${label(r.card)} (${r.ordersCount} order${r.ordersCount === 1 ? '' : 's'}) - ${fmtMinor(r.card.balanceMinor)} left`,
      meta: { cardId: card.id, billId: r.billId, amountMinor: r.amountMinor, ordersCount: r.ordersCount, overLimit: r.overLimit, note: note || null, balanceMinor: r.card.balanceMinor, requestId: requestId || null },
    });
    if (r.overLimit) {
      emitClubAlert('CLUB_OVER_LIMIT', {
        clubId, level: 'error',
        message: `Card ${card.card_code}${label(r.card)} was billed ${fmtMinor(r.amountMinor)} past its balance by ${who}`,
        club: clubAlert(r.card, { totalMinor: r.amountMinor, actor: who, stage: 'bill' }),
      });
    }
  }
  return r;
}

/**
 * Settle every open order at a table in one bill, taking `allocations` off the cards on it.
 *
 * The split is the biller's call, so the only thing enforced here is that it adds up: the function
 * refuses a set of allocations that does not equal the table total. What makes the per-card money
 * still honest is that each card releases the lien on its OWN orders and is charged what it was
 * ALLOCATED - see club_bill_table in 20261025000000_club_table_cards.sql.
 */
export async function billTable({ req, user, clubId, table, allocations, note, force, requestId }) {
  const who = user.displayName || user.username;
  const r = await rpc('club_bill_table', {
    p_club: clubId, p_table: table.id, p_allocs: allocations,
    p_note: note || null, p_force: !!force,
    p_request: requestId || null, p_actor: user.id, p_actor_name: who,
  }, { retryable: !!requestId });

  if (r.outcome === 'insufficient') {
    const names = (r.shortfalls || []).map((x) => x.guestName || x.cardCode).join(', ');
    const msg = `Table ${table.label} cannot settle ${fmtMinor(r.amountMinor)} - short by ${fmtMinor(r.shortfallMinor)} on ${names} (${who})`;
    audit('CLUB_INSUFFICIENT', {
      level: 'warn', req, user, clubId, message: msg,
      meta: { tableId: table.id, amountMinor: r.amountMinor, shortfallMinor: r.shortfallMinor, shortfalls: r.shortfalls, stage: 'bill_table' },
    });
    emitClubAlert('CLUB_INSUFFICIENT', {
      clubId, level: 'error', message: msg,
      club: { tableId: table.id, tableLabel: table.label, shortfallMinor: r.shortfallMinor, totalMinor: r.amountMinor, actor: who, stage: 'bill_table' },
    });
    return r;
  }

  if (r.outcome === 'ok' && !r.retry) {
    const split = (r.cards || []).map((x) => `${x.guestName || x.cardCode} ${fmtMinor(x.amountMinor)}`).join(', ');
    audit('CLUB_BILL', {
      level: r.overLimit ? 'warn' : 'info', req, user, clubId,
      message: `${who} billed ${fmtMinor(r.amountMinor)} on table ${table.label} across ${(r.cards || []).length} card${(r.cards || []).length === 1 ? '' : 's'} (${r.ordersCount} order${r.ordersCount === 1 ? '' : 's'})${r.overLimit ? ' PAST a balance' : ''} - ${split}`,
      meta: { tableId: table.id, billId: r.billId, amountMinor: r.amountMinor, ordersCount: r.ordersCount, overLimit: r.overLimit, cards: r.cards, note: note || null, requestId: requestId || null },
    });
    if (r.overLimit) {
      emitClubAlert('CLUB_OVER_LIMIT', {
        clubId, level: 'error',
        message: `Table ${table.label} was billed ${fmtMinor(r.amountMinor)} past a card's balance by ${who}`,
        club: { tableId: table.id, tableLabel: table.label, totalMinor: r.amountMinor, actor: who, stage: 'bill_table' },
      });
    }
  }
  return r;
}

// ── Helpers shared by the above ────────────────────────────────────────────
const label = (card) => (card?.tableLabel ? ` (table ${card.tableLabel})` : '');

const clubAlert = (card, extra) => ({
  cardId: card?.id, cardCode: card?.cardCode, tableLabel: card?.tableLabel, seats: card?.seats,
  guestName: card?.guestName, balanceMinor: card?.balanceMinor, availableMinor: card?.availableMinor,
  heldMinor: card?.heldMinor, ...extra,
});

export { rpc };
