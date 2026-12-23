import { api } from './api';

// Every call that moves money carries a requestId so the server can recognise a retry and not
// charge a guest twice. Minting it is deliberately NOT done here: an id handed out per call is a
// new id on every re-tap, which defeats the whole mechanism. See hooks/useRequestId.js, which holds
// one id per *intent* and only clears it once the money has actually moved.

const base = (clubId) => `/api/clubs/${clubId}`;

/** The clubs themselves (venues), as opposed to the floor inside one. */
export const clubs = {
  list: (opts) => api.get('/api/clubs', opts),
  create: (body) => api.post('/api/clubs', body),
  update: (clubId, body) => api.patch(`/api/clubs/${clubId}`, body),
  remove: (clubId) => api.del(`/api/clubs/${clubId}`),
  members: (clubId, opts) => api.get(`/api/clubs/${clubId}/members`, opts),
};

export const club = {
  overview: (clubId, opts) => api.get(`${base(clubId)}/overview`, opts),
  menu: (clubId, { all = false, ...opts } = {}) => api.get(`${base(clubId)}/menu${all ? '?all=1' : ''}`, opts),

  /** Look a card up by the barcode that was scanned (or typed). */
  byCode: (clubId, code, opts) => api.get(`${base(clubId)}/card?code=${encodeURIComponent(code)}`, opts),
  byId: (clubId, id, opts) => api.get(`${base(clubId)}/card?id=${encodeURIComponent(id)}`, opts),
  history: (clubId, cardId, opts) => api.get(`${base(clubId)}/cards/${cardId}/history`, opts),
  orders: (clubId, { status, mine, limit = 50 } = {}, opts) => api.get(
    `${base(clubId)}/orders?limit=${limit}${status ? `&status=${status}` : ''}${mine ? '&mine=1' : ''}`, opts),
  /**
   * Every card the club has issued, with who holds it - the guest list. Searchable by name, phone,
   * card code or table. `seated` true/false narrows it to cards on a table, or off one.
   */
  guests: (clubId, { q, status, seated, limit = 100, offset = 0 } = {}, opts) => api.get(
    `${base(clubId)}/guests?limit=${limit}&offset=${offset}`
    + `${q ? `&q=${encodeURIComponent(q)}` : ''}`
    + `${status ? `&status=${status}` : ''}`
    + `${seated === true ? '&seated=1' : seated === false ? '&seated=0' : ''}`, opts),

  /** Top-ups taken at this club, newest first. `mine` limits them to the signed-in person's own till. */
  topups: (clubId, { mine, limit = 20 } = {}, opts) => api.get(
    `${base(clubId)}/topups?limit=${limit}${mine ? '&mine=1' : ''}`, opts),

  // ── money ────────────────────────────────────────────────────────────────
  topUp: (clubId, body) => api.post(`${base(clubId)}/topup`, body),
  addOrder: (clubId, body) => api.post(`${base(clubId)}/orders`, body),
  voidOrder: (clubId, orderId, reason) => api.post(`${base(clubId)}/orders/${orderId}/void`, { reason }),
  bill: (clubId, body) => api.post(`${base(clubId)}/bill`, body),
  /**
   * Settle every open order at one table in a single bill.
   * `allocations`: [{ cardId, amountMinor }] - how much comes off each card. They must add up to the
   * table's open-order total; the server refuses the bill otherwise rather than guessing.
   */
  billTable: (clubId, tableId, body) => api.post(`${base(clubId)}/tables/${tableId}/bill`, body),
  close: (clubId, body) => api.post(`${base(clubId)}/close`, body),
  adjust: (clubId, body) => api.post(`${base(clubId)}/adjust`, body),

  // ── admin ────────────────────────────────────────────────────────────────
  tables: (clubId, opts) => api.get(`${base(clubId)}/tables`, opts),

  /** Tables waiting on a waiter. Raised by a guest from the table QR; cleared by whoever goes. */
  serviceCalls: (clubId, opts) => api.get(`${base(clubId)}/service-calls`, opts),
  ackServiceCall: (clubId, callId) => api.post(`${base(clubId)}/service-calls/${callId}/ack`, {}),
  createTable: (clubId, body) => api.post(`${base(clubId)}/tables`, body),
  seedTables: (clubId, groups) => api.post(`${base(clubId)}/tables/seed`, { groups }),
  updateTable: (clubId, tableId, body) => api.patch(`${base(clubId)}/tables/${tableId}`, body),
  deleteTable: (clubId, tableId) => api.del(`${base(clubId)}/tables/${tableId}`),
  assignCard: (clubId, tableId, body) => api.post(`${base(clubId)}/tables/${tableId}/card`, body),
  /** Register a card that sits at no table - a bar card for the standing audience. */
  registerCard: (clubId, body) => api.post(`${base(clubId)}/cards`, body),
  updateCard: (clubId, cardId, body) => api.patch(`${base(clubId)}/cards/${cardId}`, body),
  /** Silver to Gold at the till. { load: false } is a comp: the tier changes, no money moves. */
  upgradeCard: (clubId, cardId, body) => api.post(`${base(clubId)}/cards/${cardId}/upgrade`, body || {}),
  /** Take one card off its table without closing it: a guest leaves, their friends stay. */
  unseatCard: (clubId, cardId, body) => api.post(`${base(clubId)}/cards/${cardId}/unseat`, body || {}),

  createMenuItem: (clubId, body) => api.post(`${base(clubId)}/menu`, body),
  updateMenuItem: (clubId, itemId, body) => api.patch(`${base(clubId)}/menu/${itemId}`, body),
  deleteMenuItem: (clubId, itemId) => api.del(`${base(clubId)}/menu/${itemId}`),

  /**
   * Health of the off-site copy of the night (see backend/src/lib/mirror.js). Read-only, and safe to
   * poll: it is two counts and a timestamp, not the rows themselves.
   */
  mirror: (clubId, opts) => api.get(`${base(clubId)}/mirror`, opts),

  settings: (clubId, opts) => api.get(`${base(clubId)}/settings`, opts),
  saveSettings: (clubId, body) => api.patch(`${base(clubId)}/settings`, body),

  // ── the trading night ────────────────────────────────────────────────────
  // A night opens itself on the first movement of money, so nothing on the floor waits on these.
  // Closing is the deliberate act: it freezes the z-report.
  sessions: (clubId, opts) => api.get(`${base(clubId)}/sessions`, opts),
  openSession: (clubId, body) => api.post(`${base(clubId)}/sessions/open`, body || {}),
  closeSession: (clubId, sessionId, body) => api.post(`${base(clubId)}/sessions/${sessionId}/close`, body || {}),
  sessionReport: (clubId, sessionId, opts) => api.get(`${base(clubId)}/sessions/${sessionId}/report`, opts),

  // `sessionId` narrows the report and the exports to one night; leaving it out means every night.
  report: (clubId, { sessionId } = {}, opts) => api.get(
    `${base(clubId)}/report${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`, opts),
  exportLedger: (clubId, sessionId) => api.download(
    `${base(clubId)}/export/ledger${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  exportBills: (clubId, sessionId) => api.download(
    `${base(clubId)}/export/bills${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),

  // ── the card list: the only QR codes this club accepts ─────────────────
  cardList: (clubId, { q, limit = 50, offset = 0 } = {}, opts) => api.get(
    `${base(clubId)}/card-list?limit=${limit}&offset=${offset}${q ? `&q=${encodeURIComponent(q)}` : ''}`, opts),
  /** `dryRun` true: say what would happen, change nothing. */
  addCardList: (clubId, codes, { dryRun = false } = {}) => api.post(`${base(clubId)}/card-list`, { codes, dryRun }, { timeout: 60000 }),
  removeCardList: (clubId, body) => api.post(`${base(clubId)}/card-list/remove`, body),
  exportCardList: (clubId) => api.download(`${base(clubId)}/card-list/export`),
};

/**
 * How a table is doing, for the colour of its tile.
 *
 * A table now carries several cards, so the tile reports the WORST of them: one guest over their
 * balance is the thing that needs attention, and averaging it away behind three healthy cards is
 * exactly the kind of quiet that costs money. `lowCards` / `negativeCards` are counted by
 * club_overview against the club's own low-balance threshold, so the rule lives in one place.
 */
/**
 * The two lounges - the floor's two levels - and the layout the venue opens with. A lounge is the
 * table's `zone`; the counts are only where the layout screen starts, and can be raised at any time.
 */
export const LOUNGES = [
  { zone: 'Infiniti lounge', prefix: 'I', short: 'Infiniti' },
  { zone: 'Mercedes lounge', prefix: 'M', short: 'Mercedes' },
];
export const VENUE_LAYOUT = {
  'Infiniti lounge': { 2: 10, 4: 11 },
  'Mercedes lounge': { 2: 8, 4: 18 },
};
/** Every lounge worth a tab: the two named ones, then any other zone a table actually has. */
export function loungesOf(tables) {
  const names = LOUNGES.map((l) => l.zone);
  for (const t of tables || []) if (t?.zone && !names.includes(t.zone)) names.push(t.zone);
  return names;
}

/** Silver and Gold. The money each comes loaded with is a club setting (silverLoadMinor / goldLoadMinor). */
export const TIERS = [
  { id: 'silver', name: 'Silver' },
  { id: 'gold', name: 'Gold' },
];
export const tierName = (t) => TIERS.find((x) => x.id === t)?.name || null;

/** The club's standard tables. Any other size (1-50) can still be made on the night. */
export const STANDARD_SEATS = [2, 4];
export const MIN_SEATS = 1;
export const MAX_SEATS = 50;
export const validSeats = (n) => Number.isInteger(n) && n >= MIN_SEATS && n <= MAX_SEATS;

/** The sizes worth a filter chip: the standard two, plus any other size a table actually has. */
export function seatSizes(tables) {
  const set = new Set(STANDARD_SEATS);
  for (const t of tables || []) if (t?.seats) set.add(t.seats);
  return [...set].sort((a, b) => a - b);
}

export function tableState(t, lowBalanceMinor = 0) {
  if (!t.cardCount) return 'free';
  if (t.negativeCards > 0) return 'over';
  if (lowBalanceMinor > 0 && t.lowCards > 0) return 'low';
  if (t.heldMinor > 0) return 'running';
  return 'open';
}

export const STATE_LABELS = {
  free: 'No card', open: 'Cards on table', running: 'Items pending', low: 'Balance low', over: 'Over balance',
};

/**
 * Split a table total equally across cards, in minor units, with the remainder on the first card.
 *
 * Never `Math.round` per card: three ways on 1000 paise gives 333+333+333 = 999, and the server
 * refuses a split that does not add up to the penny. Here the first card absorbs the remainder, so
 * the pre-fill always sums to exactly `totalMinor`.
 */
export function equalSplit(totalMinor, count) {
  if (count <= 0) return [];
  const sign = totalMinor < 0 ? -1 : 1;
  const abs = Math.abs(totalMinor);
  const each = Math.floor(abs / count);
  const extra = abs - each * count;
  return Array.from({ length: count }, (_, i) => sign * (each + (i < extra ? 1 : 0)));
}
