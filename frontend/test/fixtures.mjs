// A whole club, in memory, served to the browser by intercepting /api/.
//
// Why fixtures instead of the real database:
//
//   1. A layout test must be repeatable. Against live data a screenshot changes every night, so a
//      regression and a busy Saturday look identical in a diff.
//   2. It needs no credentials and writes nothing. The DB-backed path in mobile-shots.mjs creates a
//      scratch account in the production project; this one cannot touch it even by accident.
//   3. It can hold data chosen to BREAK the layout, which real data mostly does not. Everything
//      below is deliberately awkward: a table label that is a sentence, a guest with a long name, a
//      cocktail with a longer one, six-figure sums, a zone nobody would type. A screen that survives
//      this survives a real floor.
//
// Keep the shapes honest. Each one below is what the backend route actually returns - see the
// `res.json` in backend/src/routes/club.js and clubs.js. If a route changes shape, this file is
// wrong and the screenshots will quietly stop meaning anything, so it is checked in next to the
// screens it feeds rather than hidden in a helper directory.

const uuid = (n) => `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;

export const CLUB_ID = uuid('1');
const CLUB2_ID = uuid('2');
const CARD_ID = uuid('3');
const SESSION_ID = uuid('4');

/** Minor units: ₹1,234.50 is 123450. */
const rs = (n) => Math.round(n * 100);

export const CLUBS = [
  {
    id: CLUB_ID,
    name: 'Skybar Lucknow',
    venue: 'Hazratganj',
    active: true,
    createdAt: '2026-01-04T12:00:00.000Z',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    dayCutoverHour: 6,
    canAdmin: true,
    canAudit: true,
  },
  {
    // A long name, because the club picker is a <select> inside a flex toolbar and that is where a
    // long option used to push the row sideways.
    id: CLUB2_ID,
    name: 'The Terrace & Lounge — Gomti Nagar Extension',
    venue: 'Vibhuti Khand',
    active: true,
    createdAt: '2026-03-18T12:00:00.000Z',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    dayCutoverHour: 6,
    canAdmin: true,
    canAudit: true,
  },
];

const SETTINGS = {
  clubId: CLUB_ID,
  currency: 'INR',
  lowBalanceMinor: rs(500),
  overdraftLimitMinor: rs(2000),
  allowCustomItems: true,
  maxBalanceMinor: rs(50000),
  silverLoadMinor: rs(1000),
  goldLoadMinor: rs(1500),
  listedCardsOnly: true,
};

// A silent auction mid-flight: one lot up with a minute left and a run of bids behind it, one lot
// already sold, two still queued. Fixed in the busiest state the screens can be in, because the
// crowded one is what has to fit - an auction with nothing up is a blank page and proves nothing.
//
// Every closesAt is computed at import time so the countdown is genuinely running while the audit
// measures it, rather than frozen at a string that would render as a negative clock.
export const AUCTION_ID = uuid('a1');
const LOT_IDS = ['b1', 'b2', 'b3', 'b4'].map(uuid);
const inSeconds = (n) => new Date(Date.now() + n * 1000).toISOString();

const LOTS = [
  {
    id: LOT_IDS[0], auctionId: AUCTION_ID, clubId: CLUB_ID, position: 1,
    title: 'Signed Mumbai Indians shirt, 2026 season',
    maker: 'Satyam Sharma',
    description: 'Framed, with a certificate of authenticity from the club shop',
    hasImage: true, imageIds: [uuid('e1'), uuid('e2'), uuid('e3')],
    startMinor: rs(5000), incrementMinor: rs(500),
    status: 'live', opensAt: inSeconds(-240), closesAt: inSeconds(64),
    highMinor: rs(18500), bidsCount: 9, nextMinor: rs(19000),
    highBidder: 'Aditi R.', highTable: 'T3', highCardId: uuid('c9'), serverTime: new Date().toISOString(),
  },
  {
    id: LOT_IDS[1], auctionId: AUCTION_ID, clubId: CLUB_ID, position: 2,
    title: 'Chef\u2019s table for six',
    description: 'Any Thursday, with wine pairing',
    hasImage: false, startMinor: rs(10000), incrementMinor: rs(1000),
    status: 'queued', opensAt: null, closesAt: null,
    highMinor: 0, bidsCount: 0, nextMinor: rs(10000), highBidder: null, highCardId: null,
  },
  {
    id: LOT_IDS[2], auctionId: AUCTION_ID, clubId: CLUB_ID, position: 3,
    title: 'Rooftop cabana, New Year',
    hasImage: false, startMinor: rs(25000), incrementMinor: rs(2500),
    status: 'queued', opensAt: null, closesAt: null,
    highMinor: 0, bidsCount: 0, nextMinor: rs(25000), highBidder: null, highCardId: null,
  },
  {
    id: LOT_IDS[3], auctionId: AUCTION_ID, clubId: CLUB_ID, position: 4,
    title: 'Magnum of champagne',
    hasImage: false, startMinor: rs(8000), incrementMinor: rs(1000),
    status: 'sold', opensAt: inSeconds(-900), closesAt: inSeconds(-600),
    highMinor: rs(14000), bidsCount: 5, nextMinor: rs(15000),
    highBidder: 'Rohit S.', highCardId: uuid('c1'),
  },
];

// A stand-in for a lot's photograph. Deliberately 4:3 and not square: the screen has to cope with
// a shape it did not choose, because a venue photographs the prize on a phone five minutes before
// the auction starts.
const LOT_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#13324a"/><stop offset="1" stop-color="#061018"/></linearGradient></defs>
  <rect width="800" height="600" fill="url(#g)"/>
  <rect x="150" y="90" width="500" height="420" rx="14" fill="#0b2133" stroke="#2b5f87" stroke-width="6"/>
  <circle cx="400" cy="250" r="96" fill="#14405f"/>
  <text x="400" y="268" font-family="sans-serif" font-size="78" font-weight="700"
        fill="#9fd8f7" text-anchor="middle">45</text>
  <rect x="250" y="390" width="300" height="22" rx="11" fill="#1d4d6f"/>
  <rect x="300" y="430" width="200" height="18" rx="9" fill="#17405d"/>
</svg>`;

const AUCTION = {
  id: AUCTION_ID, clubId: CLUB_ID, title: 'Midnight auction',
  status: 'live', snipeSeconds: 30, createdAt: '2026-12-05T17:00:00.000Z',
  createdByName: 'Asha', closedAt: null, serverTime: new Date().toISOString(),
  lots: LOTS, bidders: 11, hammerMinor: rs(14000),
};

// Long names and a retracted line, because those are the two rows that break a layout.
const AUCTION_BIDS = [
  { id: uuid('d1'), amountMinor: rs(18500), status: 'placed', bidderNo: 4, label: 'Aditi R.', tableLabel: 'T5', at: inSeconds(-20), retractReason: null },
  { id: uuid('d2'), amountMinor: rs(18000), status: 'placed', bidderNo: 1, label: 'Rohit S.', tableLabel: 'Rooftop 1', at: inSeconds(-48), retractReason: null },
  { id: uuid('d3'), amountMinor: rs(17500), status: 'retracted', bidderNo: 7, label: 'Bidder 7', tableLabel: 'T5', at: inSeconds(-70), retractReason: 'bid in error' },
  { id: uuid('d4'), amountMinor: rs(17000), status: 'placed', bidderNo: 4, label: 'Aditi R.', tableLabel: 'T5', at: inSeconds(-95), retractReason: null },
  { id: uuid('d5'), amountMinor: rs(16000), status: 'placed', bidderNo: 2, label: 'Meera I.', tableLabel: 'T2', at: inSeconds(-130), retractReason: null },
];

const SETTLEMENTS = [
  { id: uuid('e1'), lotId: LOT_IDS[3], lotTitle: 'Magnum of champagne', amountMinor: rs(14000), status: 'owed', method: null, cardCode: 'CARD-0007', guestName: 'Rohit Sharma', guestPhone: '9876500001', paidAt: null, takenByName: null, createdAt: inSeconds(-600) },
  { id: uuid('e2'), lotId: LOT_IDS[0], lotTitle: 'Hamper', amountMinor: rs(6500), status: 'paid', method: 'upi', cardCode: 'CARD-0012', guestName: 'Meera Iyer', guestPhone: '9876500002', paidAt: inSeconds(-1800), takenByName: 'Asha', createdAt: inSeconds(-2000) },
];

// The auction's block in the Report and in a night's z-report. Money still owed is the state
// worth measuring: it is the figure a manager chases at the end of the night, and it is the one
// that must never be mistaken for bar takings.
const AUCTION_REPORT = {
  lots: 4, sold: 2, unsold: 1, hammerMinor: rs(20500),
  bids: 23, bidders: 11,
  paidMinor: rs(6500), owedMinor: rs(14000), writtenOffMinor: 0,
  settlements: SETTLEMENTS,
};

// What the guest's phone is handed: the lot in front of them and nothing else of the queue.
// The guest half, and deliberately not just `LOTS[0]`: the server strips `highCardId` from every
// lot a guest is handed (see guestLot in backend/src/routes/bid.js), so the fixture strips it too.
// A fixture that is more generous than the server is a fixture that hides the day somebody starts
// reading a field the real page never receives.
const GUEST_LOT = { ...LOTS[0], highCardId: undefined };
const BID_STATE = {
  auction: { id: AUCTION_ID, title: 'Midnight auction', serverTime: new Date().toISOString() },
  lot: GUEST_LOT,
  winning: false,
  serverTime: new Date().toISOString(),
  mine: [
    { id: uuid('f1'), amountMinor: rs(17000), status: 'placed', at: inSeconds(-95) },
    { id: uuid('f2'), amountMinor: rs(15500), status: 'placed', at: inSeconds(-180) },
  ],
  guest: { cardId: uuid('c1'), name: 'Rohit Sharma', label: 'Rohit S.', tableLabel: 'T5' },
};

// The off-site mirror's health light, fixed in its worst legible state: on, behind, and with a real
// Google error to show. The clean "all sent" state is a single short line; this one is the longest
// copy the panel can produce, so measuring it is what proves the panel fits on a phone.
const MIRROR = {
  enabled: true,
  tab: 'Ledger',
  serviceAccountEmail: 'dan-mirror@dan-club-mirror.iam.gserviceaccount.com',
  sheetUrl: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit',
  configError: '',
  intervalMs: 15_000,
  pending: 7,
  sent: 2841,
  failing: 7,
  oldestPendingAt: '2026-12-05T18:02:00.000Z',
  lastSentAt: '2026-12-05T18:01:12.000Z',
  lastError: 'The caller does not have permission (403)',
};

// ── The floor ──────────────────────────────────────────────────────────────
// Fifteen tables: enough to fill a phone screen and scroll, with every tile state represented
// (free, cards on, items pending, low balance, over balance) so one screenshot shows them all.
//
// Each guest carries their own card, so a table holds a LIST of them. T5 deliberately carries six
// cards on four seats - two of them standing - because that is the case the tile, the table sheet
// and the split-bill screen all have to survive, and it is the one a one-card fixture hid.
const TABLES = [
  { label: 'T1', seats: 4, zone: 'Main floor', cards: [{ code: 'ABCD1234', guest: 'Rohit', phone: '9811000001', balance: 8500, open: 0, orders: 0 }] },
  { label: 'T2', seats: 2, zone: 'Main floor', cards: [{ code: 'ABCD1235', guest: '', balance: 240, open: 0, orders: 0 }] },
  { label: 'T3', seats: 4, zone: 'Main floor', cards: [{ code: 'ABCD1236', guest: 'Priyanka Srivastava', phone: '9811000003', balance: 12400, open: 3850, orders: 3 }] },
  { label: 'T4', seats: 4, zone: 'Main floor', cards: [] },
  // Four seats, six cards, two of them standing - and one of those is over their balance.
  {
    label: 'T5',
    seats: 4,
    zone: 'Main floor',
    cards: [
      { code: 'GRP-01', guest: 'Ananya Deshmukh', phone: '9820000001', balance: 9600, open: 2400, orders: 2 },
      { code: 'GRP-02', guest: 'Farhan', phone: '9820000002', balance: 4200, open: 1150, orders: 1 },
      { code: 'GRP-03', guest: '', balance: 7000, open: 0, orders: 0 },
      { code: 'GRP-04', guest: 'Meera Raghunathan', phone: '9820000004', balance: 300, open: 0, orders: 0 },
      { code: 'GRP-05', guest: 'Siddharth', phone: '9820000005', balance: 15000, open: 3600, orders: 3 },
      { code: 'GRP-06', guest: 'Tanvi', phone: '9820000006', balance: 800, open: 2200, orders: 1 },
    ],
  },
  // The one that breaks things: a label someone typed as a description, and a guest name to match.
  {
    label: 'Rooftop corner banquette 12',
    seats: 9,      // a custom size, made on the night for one party
    zone: 'Rooftop — east',
    cards: [
      { code: 'ROOF-0001-LONG-CODE', guest: 'Mr & Mrs Vishwakarma (anniversary)', phone: '9839000001', balance: 184300, open: 42750, orders: 5 },
      { code: 'ROOF-0002-LONG-CODE', guest: 'Dr. Anantharaman Venkataraghavan', phone: '9839000002', balance: 61200, open: 8400, orders: 2 },
    ],
  },
  { label: 'T6', seats: 4, zone: 'Rooftop — east', cards: [{ code: 'ABCD1238', guest: 'Aman', balance: -1650, open: 0, orders: 1 }] },
  { label: 'T7', seats: 4, zone: 'Rooftop — east', cards: [] },
  { label: 'T8', seats: 2, zone: 'Bar', cards: [{ code: 'ABCD1240', guest: '', balance: 1500, open: 500, orders: 1 }] },
  { label: 'T9', seats: 4, zone: 'Bar', cards: [] },
  { label: 'T10', seats: 4, zone: 'Cabana', cards: [{ code: 'ABCD1242', guest: 'Sneha', phone: '9811000010', balance: 32000, open: 0, orders: 0 }] },
  { label: 'T11', seats: 4, zone: 'Cabana', cards: [] },
  { label: 'T12', seats: 2, zone: 'Smoking deck', cards: [] },
  { label: 'T13', seats: 4, zone: 'Smoking deck', cards: [{ code: 'ABCD1245', guest: 'Karan', balance: 450, open: 300, orders: 2 }] },
  { label: 'T14', seats: 4, zone: 'Smoking deck', cards: [] },
];

/** One card as the overview nests it under its table. `n` is its seat number, from 1. */
const shapeCard = (c, n, seats, tableIndex, cardIndex) => ({
  // T3's single card is the one every card-level screen opens, so it keeps the shared id.
  id: tableIndex === 2 && cardIndex === 0 ? CARD_ID : `card-${tableIndex}-${cardIndex}`,
  cardCode: c.code,
  cardStatus: c.status || 'active',
  guestName: c.guest || null,
  guestPhone: c.phone || null,
  loadedMinor: rs((c.balance < 0 ? 0 : c.balance) + 5000),
  billedMinor: rs(5000),
  balanceMinor: rs(c.balance),
  heldMinor: rs(c.open),
  availableMinor: rs(c.balance - c.open),
  openOrders: c.orders || 0,
  openMinor: rs(c.open),
  seatNo: n,
  standing: n > seats,
});

const sum = (xs, f) => xs.reduce((acc, x) => acc + f(x), 0);

const floorTables = TABLES.map((t, i) => {
  const cards = t.cards.map((c, j) => shapeCard(c, j + 1, t.seats, i, j));
  const low = SETTINGS.lowBalanceMinor;
  return {
    // A genuinely unique id per table. It used to be uuid(i % 9), which gave fifteen tables nine
    // ids: React saw duplicate keys, quietly dropped tiles, and a search that should have left one
    // table on screen left seven. Duplicate keys are "unsupported behaviour", not a warning to live
    // with - they made a whole screen unreachable from a tap.
    id: `t${String(i + 1).padStart(2, '0')}11111-1111-4111-8111-111111111111`.slice(0, 36),
    label: t.label,
    seats: t.seats,
    zone: t.zone,
    active: t.label !== 'T12',          // one table out of service, to prove it is honoured
    cards,
    cardCount: cards.length,
    standing: cards.filter((c) => c.standing).length,
    openOrders: sum(cards, (c) => c.openOrders),
    openMinor: sum(cards, (c) => c.openMinor),
    loadedMinor: sum(cards, (c) => c.loadedMinor),
    billedMinor: sum(cards, (c) => c.billedMinor),
    heldMinor: sum(cards, (c) => c.heldMinor),
    balanceMinor: sum(cards, (c) => c.balanceMinor),
    availableMinor: sum(cards, (c) => c.availableMinor),
    lowCards: cards.filter((c) => c.availableMinor < low).length,
    negativeCards: cards.filter((c) => c.availableMinor < 0).length,
  };
});

const live = floorTables.filter((t) => t.active);
const busy = live.filter((t) => t.cardCount > 0);
const allCards = live.flatMap((t) => t.cards.map((c) => ({ ...c, table: t })));
const OVERVIEW = {
  settings: SETTINGS,
  businessDate: '2026-12-05',
  session: { id: SESSION_ID, businessDate: '2026-12-05', seq: 1, status: 'open', openedAt: '2026-12-05T15:40:00.000Z' },
  totals: {
    // The room: one row per table however many cards are on it. Getting this wrong was the whole
    // hazard of the change - the old overview counted the joined rows and multiplied both.
    tables: live.length,
    occupied: busy.length,
    seats: sum(live, (t) => t.seats),
    seatsOccupied: sum(busy, (t) => t.seats),
    // The money: one row per card.
    cards: allCards.length,
    standing: allCards.filter((c) => c.standing).length,
    loadedMinor: sum(allCards, (c) => c.loadedMinor),
    billedMinor: sum(allCards, (c) => c.billedMinor),
    heldMinor: sum(allCards, (c) => c.heldMinor),
    openMinor: sum(allCards, (c) => c.openMinor),
    balanceMinor: sum(allCards, (c) => c.balanceMinor),
    lowCards: allCards.filter((c) => c.availableMinor < SETTINGS.lowBalanceMinor).length,
    negativeCards: allCards.filter((c) => c.availableMinor < 0).length,
  },
  tonight: { loadedMinor: rs(486500), billedMinor: rs(312750), refundedMinor: rs(4200), bills: 23, tabsOpened: 31 },
  tables: floorTables,
};

// ── The guest list ─────────────────────────────────────────────────────────
// Everyone on the floor, plus a few cards that have come off a table - a settled tab and a card
// reported lost - so the status filters have something to filter.
const GUESTS = [
  ...allCards.map((c) => ({
    id: c.id,
    cardCode: c.cardCode,
    status: c.cardStatus,
    guestName: c.guestName,
    guestPhone: c.guestPhone,
    tableId: c.table.id,
    tableLabel: c.table.label,
    seats: c.table.seats,
    zone: c.table.zone,
    seatNo: c.seatNo,
    standing: c.standing,
    loadedMinor: c.loadedMinor,
    billedMinor: c.billedMinor,
    heldMinor: c.heldMinor,
    balanceMinor: c.balanceMinor,
    availableMinor: c.availableMinor,
    openOrders: c.openOrders,
    openedAt: '2026-12-05T17:30:00.000Z',
    seatedAt: '2026-12-05T17:30:00.000Z',
    lastMovementAt: '2026-12-05T19:05:00.000Z',
  })),
  {
    id: 'card-gone-1', cardCode: 'ABCD1199', status: 'closed',
    guestName: 'Harshvardhan Chaturvedi', guestPhone: '9811000099',
    tableId: null, tableLabel: null, seats: null, zone: null, seatNo: null, standing: false,
    loadedMinor: rs(20000), billedMinor: rs(20000), heldMinor: 0, balanceMinor: 0, availableMinor: 0,
    openOrders: 0, openedAt: '2026-12-05T16:05:00.000Z', closedAt: '2026-12-05T18:20:00.000Z',
    seatedAt: null, lastMovementAt: '2026-12-05T18:20:00.000Z',
  },
  {
    id: 'card-gone-2', cardCode: 'ABCD1177', status: 'lost',
    guestName: 'Zoya', guestPhone: null,
    tableId: null, tableLabel: null, seats: null, zone: null, seatNo: null, standing: false,
    loadedMinor: rs(3000), billedMinor: rs(500), heldMinor: 0, balanceMinor: rs(2500), availableMinor: rs(2500),
    openOrders: 0, openedAt: '2026-12-04T22:10:00.000Z', seatedAt: null, lastMovementAt: '2026-12-04T23:40:00.000Z',
  },
];

const GUEST_LIST = {
  total: GUESTS.length,
  guests: GUESTS,
  totals: {
    cards: GUESTS.length,
    seated: GUESTS.filter((g) => g.tableId).length,
    standing: GUESTS.filter((g) => g.standing).length,
    loadedMinor: sum(GUESTS, (g) => g.loadedMinor),
    billedMinor: sum(GUESTS, (g) => g.billedMinor),
    heldMinor: sum(GUESTS, (g) => g.heldMinor),
    balanceMinor: sum(GUESTS, (g) => g.balanceMinor),
  },
};

// ── The menu ───────────────────────────────────────────────────────────────
const MENU = [
  ['Old Monk & Coke', 'Spirits', 320],
  ['Jameson Irish Whiskey (30ml)', 'Spirits', 540],
  ['Glenlivet 12 Year Old Single Malt (30ml)', 'Spirits', 1250],
  ['Grey Goose Vodka (30ml)', 'Spirits', 680],
  ['Tanqueray Gin (30ml)', 'Spirits', 590],
  ['Kingfisher Ultra (pint)', 'Beer', 290],
  ['Bira 91 White', 'Beer', 310],
  ['Corona Extra', 'Beer', 450],
  ['Heineken Silver (650ml)', 'Beer', 520],
  ['Espresso Martini', 'Cocktails', 650],
  ['Old Fashioned', 'Cocktails', 720],
  ['Negroni', 'Cocktails', 690],
  // The long one. A menu tile is a flex item and this is what used to push the grid sideways.
  ['Smoked Rosemary & Guava Margarita (served in a copper coupe)', 'Cocktails', 780],
  ['Aperol Spritz', 'Cocktails', 710],
  ['Virgin Mojito', 'Mocktails', 280],
  ['Fresh Lime Soda', 'Mocktails', 180],
  ['Cranberry Cooler', 'Mocktails', 240],
  ['Paneer Tikka', 'Food', 420],
  ['Chicken Seekh Kebab', 'Food', 480],
  ['Galouti Kebab with Ulte Tawe Ka Paratha', 'Food', 560],
  ['Peri Peri Fries', 'Food', 290],
  ['Cheese Garlic Bread', 'Food', 310],
  ['Mixed Nuts', 'Food', 220],
  ['Red Bull', 'Mixers', 220],
  ['Soda (per bottle)', 'Mixers', 60],
  ['Table booking — minimum spend adjustment', 'Other', 5000],
].map(([name, category, price], i) => ({
  id: `menu-${i}`, name, category, priceMinor: rs(price), active: name !== 'Mixed Nuts',
}));

// ── One card, open on T3 ───────────────────────────────────────────────────
const OPEN_ORDERS = [
  {
    id: 'order-1', totalMinor: rs(2140), status: 'open', createdByName: 'Deepak (waiter)',
    createdAt: '2026-12-05T18:12:00.000Z', overLimit: false, note: '',
    items: [{ qty: 2, name: 'Espresso Martini' }, { qty: 1, name: 'Peri Peri Fries' }, { qty: 2, name: 'Soda (per bottle)' }],
  },
  {
    id: 'order-2', totalMinor: rs(1150), status: 'open', createdByName: 'Shalini',
    createdAt: '2026-12-05T18:44:00.000Z', overLimit: false,
    note: 'No ice in the second one, guest asked twice',
    items: [{ qty: 1, name: 'Galouti Kebab with Ulte Tawe Ka Paratha' }, { qty: 2, name: 'Fresh Lime Soda' }],
  },
  {
    id: 'order-3', totalMinor: rs(560), status: 'open', createdByName: 'Deepak (waiter)',
    createdAt: '2026-12-05T19:05:00.000Z', overLimit: true, note: '',
    items: [{ qty: 1, name: 'Smoked Rosemary & Guava Margarita (served in a copper coupe)' }],
  },
];

const CARD = {
  id: CARD_ID,
  cardCode: 'ABCD1236',
  guestName: 'Priyanka Srivastava',
  status: 'active',
  tableId: floorTables[2].id,
  tableLabel: 'T3',
  seats: 6,
  guestPhone: '9811000003',
  seatNo: 1,
  standing: false,
  tableCards: 1,
  loadedMinor: rs(25000),
  billedMinor: rs(12600),
  balanceMinor: rs(12400),
  heldMinor: rs(3850),
  availableMinor: rs(8550),
  openedAt: '2026-12-05T17:30:00.000Z',
  openOrders: OPEN_ORDERS,
};

const HISTORY = {
  ledger: [
    { id: 'l1', kind: 'topup', amountMinor: rs(10000), method: 'upi', actorName: 'Nisha (till)', note: '', createdAt: '2026-12-05T17:31:00.000Z', balanceAfterMinor: rs(10000) },
    { id: 'l2', kind: 'topup', amountMinor: rs(15000), method: 'cash', actorName: 'Nisha (till)', note: 'Second instalment, receipt 4471', createdAt: '2026-12-05T18:02:00.000Z', balanceAfterMinor: rs(25000) },
    { id: 'l3', kind: 'bill', amountMinor: -rs(8400), method: null, actorName: 'Vikram (biller)', note: '', createdAt: '2026-12-05T18:30:00.000Z', balanceAfterMinor: rs(16600) },
    { id: 'l4', kind: 'bill', amountMinor: -rs(4200), method: null, actorName: 'Vikram (biller)', note: '10% off — regular guest, approved by the floor manager', createdAt: '2026-12-05T18:55:00.000Z', balanceAfterMinor: rs(12400) },
    { id: 'l5', kind: 'adjust', amountMinor: rs(0), method: null, actorName: 'Arjun (admin)', note: 'No change — logged to correct the note on bill 4471', createdAt: '2026-12-05T19:00:00.000Z', balanceAfterMinor: rs(12400) },
  ],
  orders: [
    ...OPEN_ORDERS,
    {
      id: 'order-0', totalMinor: rs(8400), status: 'billed', createdByName: 'Deepak (waiter)',
      createdAt: '2026-12-05T17:40:00.000Z',
      items: [{ qty: 4, name: 'Old Fashioned' }, { qty: 2, name: 'Paneer Tikka' }],
    },
    {
      id: 'order-v', totalMinor: rs(720), status: 'void', createdByName: 'Shalini',
      voidedByName: 'Arjun (admin)', voidReason: 'Rung up on the wrong table — belonged to the rooftop banquette',
      createdAt: '2026-12-05T17:55:00.000Z',
      items: [{ qty: 1, name: 'Old Fashioned' }],
    },
  ],
};

// ── The till's own feed ────────────────────────────────────────────────────
const TOPUPS = {
  count: 9,
  totalMinor: rs(74500),
  topups: [
    { id: 'tu1', amountMinor: rs(15000), method: 'cash', cardCode: 'ABCD1236', tableLabel: 'T3', note: 'Second instalment, receipt 4471', createdAt: '2026-12-05T18:02:00.000Z', balanceAfterMinor: rs(25000) },
    { id: 'tu2', amountMinor: rs(10000), method: 'upi', cardCode: 'ABCD1236', tableLabel: 'T3', note: '', createdAt: '2026-12-05T17:31:00.000Z', balanceAfterMinor: rs(10000) },
    { id: 'tu3', amountMinor: rs(25000), method: 'card', cardCode: 'ROOF-0001-LONG-CODE', tableLabel: 'Rooftop corner banquette 12', note: 'Anniversary package, pre-paid at the desk', createdAt: '2026-12-05T17:20:00.000Z', balanceAfterMinor: rs(25000) },
    { id: 'tu4', amountMinor: rs(5000), method: 'cash', cardCode: 'ABCD1245', tableLabel: 'T13', note: '', createdAt: '2026-12-05T17:05:00.000Z', balanceAfterMinor: rs(5000) },
    { id: 'tu5', amountMinor: rs(2000), method: 'comp', cardCode: 'ABCD1240', tableLabel: 'T8', note: 'Management comp', createdAt: '2026-12-05T16:50:00.000Z', balanceAfterMinor: rs(2000) },
    { id: 'tu6', amountMinor: rs(8500), method: 'upi', cardCode: 'ABCD1234', tableLabel: 'T1', note: '', createdAt: '2026-12-05T16:30:00.000Z', balanceAfterMinor: rs(8500) },
    { id: 'tu7', amountMinor: rs(3000), method: 'cash', cardCode: 'ABCD1235', tableLabel: 'T2', note: '', createdAt: '2026-12-05T16:12:00.000Z', balanceAfterMinor: rs(3000) },
    { id: 'tu8', amountMinor: rs(4000), method: 'other', cardCode: 'ABCD1238', tableLabel: 'T6', note: 'Voucher 2211', createdAt: '2026-12-05T15:58:00.000Z', balanceAfterMinor: rs(4000) },
    { id: 'tu9', amountMinor: rs(2000), method: 'cash', cardCode: 'ABCD1242', tableLabel: 'T10', note: '', createdAt: '2026-12-05T15:45:00.000Z', balanceAfterMinor: rs(2000) },
  ],
};

// ── Nights ─────────────────────────────────────────────────────────────────
const SESSIONS = [
  { id: SESSION_ID, businessDate: '2026-12-05', seq: 1, status: 'open', openedAt: '2026-12-05T15:40:00.000Z', openedByName: null, closedAt: null, closedByName: null, frozen: false, billedMinor: rs(312750) },
  { id: 'sess-2', businessDate: '2026-11-29', seq: 1, status: 'open', openedAt: '2026-11-29T15:10:00.000Z', openedByName: 'Arjun (admin)', closedAt: null, closedByName: null, frozen: false, billedMinor: rs(402100) },
  { id: 'sess-3', businessDate: '2026-11-28', seq: 2, status: 'closed', openedAt: '2026-11-28T22:00:00.000Z', openedByName: 'Arjun (admin)', closedAt: '2026-11-29T04:30:00.000Z', closedByName: 'Arjun (admin)', frozen: true, billedMinor: rs(88400) },
  { id: 'sess-4', businessDate: '2026-11-28', seq: 1, status: 'closed', openedAt: '2026-11-28T15:30:00.000Z', openedByName: null, closedAt: '2026-11-28T21:40:00.000Z', closedByName: 'Shalini', frozen: true, billedMinor: rs(265900) },
];

const zReport = (id) => {
  const s = SESSIONS.find((x) => x.id === id) || SESSIONS[0];
  return {
    session: s,
    loadedMinor: rs(486500), billedMinor: s.billedMinor, refundedMinor: rs(4200), adjustedMinor: -rs(1250),
    bills: 23, tabsOpened: 31, tabsClosed: 24, voidOrders: 3, overLimitOrders: 2,
    closedUnsettled: s.id === 'sess-3',
    unsettledOpenOrders: 2, unsettledCards: 3, unsettledBalanceMinor: rs(18400),
  };
};

const REPORT = {
  loadedMinor: rs(2841500), billedMinor: rs(2104750), refundedMinor: rs(96300), heldMinor: rs(47350),
  bills: 184, openOrders: 12, voidOrders: 27, overLimitOrders: 9,
  byWaiter: [
    { name: 'Deepak (waiter)', orders: 312, amountMinor: rs(884300) },
    { name: 'Shalini', orders: 268, amountMinor: rs(712400) },
    { name: 'Mohd Faisal Ansari', orders: 141, amountMinor: rs(398200) },
    { name: 'Arjun (admin)', orders: 22, amountMinor: rs(109850) },
  ],
  byBiller: [
    { name: 'Vikram (biller)', bills: 121, amountMinor: rs(1402300) },
    { name: 'Arjun (admin)', bills: 63, amountMinor: rs(702450) },
  ],
  byTopupMethod: [
    { method: 'upi', count: 214, amountMinor: rs(1284000) },
    { method: 'cash', count: 168, amountMinor: rs(982500) },
    { method: 'card', count: 91, amountMinor: rs(520000) },
    { method: 'comp', count: 11, amountMinor: rs(43000) },
    { method: 'other', count: 4, amountMinor: rs(12000) },
  ],
  topItems: [
    { name: 'Kingfisher Ultra (pint)', qty: 842, amountMinor: rs(244180) },
    { name: 'Espresso Martini', qty: 391, amountMinor: rs(254150) },
    { name: 'Smoked Rosemary & Guava Margarita (served in a copper coupe)', qty: 204, amountMinor: rs(159120) },
    { name: 'Galouti Kebab with Ulte Tawe Ka Paratha', qty: 188, amountMinor: rs(105280) },
  ],
};

// ── Staff ──────────────────────────────────────────────────────────────────
const staff = (id, username, displayName, roles, extra = {}) => ({
  id, username, displayName, isMaster: false, globalRoles: [], memberships: [],
  clubMemberships: roles.map((role) => ({ clubId: CLUB_ID, role })),
  mustChangePassword: false, ...extra,
});
const USERS = {
  total: 6,
  users: [
    staff('u1', 'arjun', 'Arjun (admin)', ['admin']),
    staff('u2', 'nisha', 'Nisha (till)', ['till'], { mustChangePassword: true }),
    staff('u3', 'deepak', 'Deepak (waiter)', ['waiter']),
    staff('u4', 'vikram', 'Vikram (biller)', ['biller']),
    staff('u5', 'shalini', 'Shalini', ['waiter', 'biller']),
    // A long display name and two roles: the badge row is what wraps badly on a phone.
    staff('u6', 'mohd.faisal.ansari', 'Mohd Faisal Ansari', ['till', 'waiter']),
  ],
};

// ── Who is signed in ───────────────────────────────────────────────────────
/** A club account holding exactly `roles` at the fixture club, and nothing on the events side. */
export const userWith = (...roles) => ({
  id: 'me', username: 'audit', displayName: 'Audit User', isMaster: false,
  globalRoles: [], memberships: [],
  clubMemberships: roles.map((role) => ({ clubId: CLUB_ID, role })),
  mustChangePassword: false,
});

// ── Serving it ─────────────────────────────────────────────────────────────

const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

/**
 * Answers every /api/ call the club screens make. Anything not listed gets an empty object rather
 * than a 404, so a new endpoint shows up as a blank panel instead of a red error wall - the screen
 * still renders and the layout can still be judged.
 *
 * A write (POST/PATCH/DELETE) is answered as if it worked but changes nothing: this harness is for
 * looking at screens, and a half-applied mutation across a fixture would be a lie either way.
 */
// The "My bill" tab: a table of three, one long name, an unbilled round, a settled one, a top-up
// and an auction win still owed - every row the tab can draw.
// The card list: a handful of the club's printed codes, some already in use tonight.
const CARD_LIST = {
  total: 240, matching: 240, enforced: true,
  codes: [
    { code: 'DAN-0001', addedAt: '2026-12-21T10:00:00Z', addedBy: 'Asha', card: { status: 'active', tier: 'gold' } },
    { code: 'DAN-0002', addedAt: '2026-12-21T10:00:00Z', addedBy: 'Asha', card: { status: 'active', tier: 'silver' } },
    { code: 'DAN-0003', addedAt: '2026-12-21T10:00:00Z', addedBy: 'Asha', card: { status: 'closed', tier: 'gold' } },
    { code: 'DAN-0004', addedAt: '2026-12-21T10:00:00Z', addedBy: 'Asha', card: null },
    { code: 'DAN-0005', addedAt: '2026-12-21T10:00:00Z', addedBy: 'Asha', card: null },
    { code: 'DAN-0006-VIP-LONG-CODE-THAT-WRAPS', addedAt: '2026-12-21T10:00:00Z', addedBy: 'Asha', card: null },
  ],
};

const BID_BILL = {
  currency: 'INR',
  me: { label: 'Aditi R.', status: 'active', loadedMinor: 1500000, billedMinor: 420000, heldMinor: 286000,
    balanceMinor: 1080000, availableMinor: 794000, openedAt: '2026-12-21T19:02:00Z', closedAt: null },
  table: {
    label: 'T3', seats: 4, openMinor: 512000, billedMinor: 420000,
    guests: [
      { label: 'You', isMe: true, openMinor: 286000, billedMinor: 420000 },
      { label: 'Rohit S.', isMe: false, openMinor: 226000, billedMinor: 0 },
      { label: 'Guest 3', isMe: false, openMinor: 0, billedMinor: 0 },
    ],
  },
  orders: [
    { id: 'o1', who: 'You', isMine: true, status: 'open', totalMinor: 286000, at: '2026-12-21T21:40:00Z', billedAt: null,
      items: [{ name: 'Old Fashioned', qty: 2, unitMinor: 95000, lineMinor: 190000 }, { name: 'Truffle fries with parmesan and a very long description', qty: 1, unitMinor: 96000, lineMinor: 96000 }] },
    { id: 'o2', who: 'Rohit S.', isMine: false, status: 'open', totalMinor: 226000, at: '2026-12-21T21:12:00Z', billedAt: null,
      items: [{ name: 'Kingfisher Ultra', qty: 4, unitMinor: 56500, lineMinor: 226000 }] },
    { id: 'o3', who: 'You', isMine: true, status: 'billed', totalMinor: 420000, at: '2026-12-21T20:05:00Z', billedAt: '2026-12-21T20:50:00Z',
      items: [{ name: 'Mezze platter', qty: 1, unitMinor: 420000, lineMinor: 420000 }] },
  ],
  topups: [{ id: 1, amountMinor: 1500000, method: 'upi', at: '2026-12-21T19:02:00Z' }],
  bills: [{ id: 'b1', amountMinor: 420000, billTotalMinor: 420000, shared: false, items: 1, at: '2026-12-21T20:50:00Z' }],
  wins: [{ id: 'w1', title: 'Signed Mumbai Indians shirt, 2026 season', amountMinor: 1850000, status: 'owed', at: '2026-12-21T22:10:00Z', paidAt: null }],
};

export async function installFixtures(page, { role = 'admin', auctionState = 'live', palette } = {}) {
  const me = userWith(...(Array.isArray(role) ? role : [role]));

  // The palette is read out of localStorage by a script in index.html before first paint, so it has
  // to be seeded before navigation rather than set on the page afterwards - set it afterwards and
  // the shot is of the default palette with a club-coloured flash we never see.
  if (palette) await page.addInitScript((p) => { try { localStorage.setItem('dan_palette', p); } catch { /* ignore */ } }, palette);

  // 'sold' is the moment after the clock runs out: no lot is live any more, and the stream
  // delivers the close. It is a separate state because the screen's celebration is driven by the
  // EVENT, not by the lot list - testing it any other way would test a mock of the thing.
  const soldLot = { ...LOTS[0], status: 'sold', closesAt: inSeconds(-1) };
  const lotsNow = auctionState === 'sold'
    ? [soldLot, ...LOTS.slice(1)]
    : LOTS;
  const auctionNow = { ...AUCTION, lots: lotsNow, serverTime: new Date().toISOString() };
  // 'idle': a guest signed in between lots - nothing is up, the page should say so and wait.
  // 'won' / 'lost': the lot this guest bid on has just sold - to them, or to somebody else.
  const RESULT = {
    lotId: LOTS[0].id, title: LOTS[0].title, amountMinor: LOTS[0].highMinor, winner: 'Aditi R.', table: 'T3',
    hasImage: true, imageIds: LOTS[0].imageIds, closedAt: new Date().toISOString(), bid: true,
  };
  // 'soon': the auction has been started and lots are waiting, but none is open yet.
  const bidState = auctionState === 'idle' ? { ...BID_STATE, lot: null, winning: false, queuedLots: 0 }
    : auctionState === 'soon' ? { ...BID_STATE, lot: null, winning: false, queuedLots: 3 }
    : auctionState === 'won' ? { ...BID_STATE, lot: null, winning: false, result: { ...RESULT, won: true } }
    : auctionState === 'lost' ? { ...BID_STATE, lot: null, winning: false, result: { ...RESULT, won: false } }
    : BID_STATE;
  const CLOSE_EVENT = [
    `event: hello\ndata: ${JSON.stringify({ serverTime: new Date().toISOString() })}`,
    `event: lot\ndata: ${JSON.stringify({
      closed: true,
      sold: true,
      lot: soldLot,
      // Exactly what the server puts on the bus: a public label and a figure. No card code, no
      // full name - see publicWinner in backend/src/lib/auction.js.
      winner: { label: 'Aditi R.', amountMinor: soldLot.highMinor },
    })}`,
  ].join('\n\n') + '\n\n';

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const p = url.pathname;

    // The notification stream: 403 makes lib/sse.js give up quietly instead of reconnecting on a
    // backoff for the whole run.
    if (p === '/api/alerts/stream') return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"no stream in fixtures"}' });

    // ── the guest's bidding page ─────────────────────────────────────────
    // Answered before the generic write handler below, because scanning a card has to hand back a
    // real session or the page never leaves its camera screen.
    if (p === '/api/bid/live') {
      return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"no stream in fixtures"}' });
    }
    if (p === '/api/bid/session') {
      return route.fulfill(json({ token: 'fixture-bid-token', ...bidState }));
    }
    if (p === '/api/bid/state') return route.fulfill(json(bidState));
    if (p === '/api/bid/bill') return route.fulfill(json(BID_BILL));
    if (/^\/api\/bid\/lot\/[^/]+\/image(\/[^/]+)?$/.test(p)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: LOT_IMAGE });
    }
    if (p === '/api/bid/service') return route.fulfill(json({ ok: true, already: false, tableLabel: 'T5' }));
    if (p === '/api/bid/place') {
      return route.fulfill(json({ outcome: 'ok', bidId: uuid('f9'), amountMinor: LOTS[0].nextMinor, bidderLabel: 'Rohit S.', lot: LOTS[0], winning: true }));
    }

    // The card list's preview has its own reply shape; every other write gets the generic one below.
    if (/^\/api\/clubs\/[^/]+\/card-list$/.test(p) && route.request().method() === 'POST') {
      const n = (JSON.parse(route.request().postData() || '{}').codes || []).length;
      return route.fulfill(json({ received: n, new: Math.max(0, n - 2), already: 1, duplicates: 1, invalid: ['TOTAL'], invalidCount: 1, sample: ['DAN-0241', 'DAN-0242'], added: 0, dryRun: true }));
    }
    if (route.request().method() !== 'GET') {
      return route.fulfill(json({ outcome: 'ok', card: CARD, amountMinor: 0, refundMinor: 0, totalMinor: 0 }));
    }

    if (p === '/api/auth/me') return route.fulfill(json({ user: me }));
    // The capability flags come from the signed-in role, the way the server derives them - a viewer
    // must get canAudit WITHOUT canAdmin, or the read-only screens are never reached.
    if (p === '/api/clubs') {
      const held = new Set(me.clubMemberships.filter((m) => m.clubId === CLUB_ID).map((m) => m.role));
      return route.fulfill(json({
        clubs: CLUBS.map((c) => (c.id === CLUB_ID ? {
          ...c,
          canAdmin: held.has('admin'),
          canAudit: held.has('admin') || held.has('viewer'),
        } : c)),
      }));
    }
    if (p === '/api/events') return route.fulfill(json({ events: [] }));
    if (p === '/api/conflicts') return route.fulfill(json({ conflicts: [], total: 0 }));
    if (p === '/api/users') return route.fulfill(json(USERS));

    const club = p.match(/^\/api\/clubs\/[^/]+(\/.*)?$/)?.[1] || '';
    if (club === '/overview') return route.fulfill(json(OVERVIEW));
    if (club === '/menu') return route.fulfill(json({ items: url.searchParams.get('all') ? MENU : MENU.filter((i) => i.active) }));
    if (club === '/card') return route.fulfill(json({ card: CARD }));
    if (club === '/settings') return route.fulfill(json({ settings: SETTINGS }));
    if (club === '/card-list' && route.request().method() === 'GET') return route.fulfill(json(CARD_LIST));
    // The off-site mirror's health light. Deliberately shown as "catching up with a failure" rather
    // than as a clean green: the warning copy is the part worth measuring at every width, because
    // it is the longest and it is the state nobody looks at until the night it matters.
    if (club === '/mirror') return route.fulfill(json({ mirror: MIRROR }));

    // The silent auction. The live stream is refused outright so lib/sse.js gives up quietly
    // instead of reconnecting on a backoff for the whole run - the screens are measured in the
    // state the fixtures put them in, not in one that keeps changing underneath the ruler.
    if (/\/auctions\/[^/]+\/live$/.test(p)) {
      if (auctionState === 'sold') {
        return route.fulfill({ status: 200, contentType: 'text/event-stream', body: CLOSE_EVENT });
      }
      return route.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"no stream in fixtures"}' });
    }
    if (club === '/auctions') return route.fulfill(json({ auctions: [auctionNow], serverTime: new Date().toISOString() }));
    if (/^\/auctions\/[^/]+$/.test(club)) return route.fulfill(json({ auction: auctionNow }));
    if (/^\/lots\/[^/]+\/images$/.test(club)) {
      return route.fulfill(json({ images: LOTS[0].imageIds.map((id, i) => ({ id, position: i })) }));
    }
    if (/^\/lots\/[^/]+\/image(s\/[^/]+)?$/.test(club)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: LOT_IMAGE });
    }
    // One table is waiting on a waiter, so the floor is measured with the badge showing - it is
    // the loudest thing on a tile and the most likely to push the rest of it out of shape.
    if (club === '/service-calls') {
      return route.fulfill(json({
        calls: [{ id: uuid('s1'), tableId: floorTables[1].id, tableLabel: floorTables[1].label, createdAt: inSeconds(-70) }],
      }));
    }
    if (/^\/lots\/[^/]+\/bids$/.test(club)) return route.fulfill(json({ bids: AUCTION_BIDS }));
    if (club === '/auction/report') return route.fulfill(json({ report: AUCTION_REPORT }));
    if (club === '/auction/settlements') {
      const want = url.searchParams.get('status');
      return route.fulfill(json({ settlements: want ? SETTLEMENTS.filter((x) => x.status === want) : SETTLEMENTS }));
    }
    if (club === '/tables') return route.fulfill(json({ tables: floorTables }));
    // The print sheet. A real 32-hex token per table, because the QR's density - and so the tile's
    // size on the page - depends entirely on how long the URL it encodes is.
    if (club === '/table-qr') {
      return route.fulfill(json({
        tables: floorTables.map((t, i) => ({
          id: t.id, label: t.label, zone: t.zone, active: t.active,
          token: String(i + 1).padStart(2, '0').repeat(16).slice(0, 32),
        })),
      }));
    }
    if (club === '/topups') return route.fulfill(json(TOPUPS));
    // The guest list, filtered the way the server filters it, so the panel's search and chips are
    // exercised rather than always being handed the same rows.
    if (club === '/guests') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const want = url.searchParams.get('status');
      const seated = url.searchParams.get('seated');
      const hit = GUESTS.filter((g) => (!want || g.status === want)
        && (seated === null || (seated === '1' ? !!g.tableId : !g.tableId))
        && (!q || [g.cardCode, g.guestName, g.guestPhone, g.tableLabel]
          .some((v) => (v || '').toLowerCase().includes(q))));
      return route.fulfill(json({ ...GUEST_LIST, total: hit.length, guests: hit }));
    }
    if (club === '/orders') return route.fulfill(json({ orders: OPEN_ORDERS }));
    if (club === '/sessions') return route.fulfill(json({ sessions: SESSIONS }));
    if (club === '/report') return route.fulfill(json({ report: REPORT }));
    if (club === '/members') return route.fulfill(json({ members: USERS.users }));
    if (/^\/cards\/[^/]+\/history$/.test(club)) return route.fulfill(json(HISTORY));
    if (/^\/sessions\/[^/]+\/report$/.test(club)) return route.fulfill(json({ report: zReport(club.split('/')[2]) }));

    return route.fulfill(json({}));
  });

  // A token is all the app needs to consider itself signed in; /api/auth/me above supplies the
  // person. This skips the login screen, which has nothing to do with the club layout.
  await page.addInitScript(() => {
    try {
      localStorage.setItem('token', 'fixture-token');
      localStorage.removeItem('dan_user');
    } catch { /* storage blocked */ }
  });
}
