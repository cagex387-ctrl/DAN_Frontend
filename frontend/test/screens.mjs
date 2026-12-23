import { AUCTION_ID } from './fixtures.mjs';

// Every club screen, and how to get to one.
//
// Shared by mobile-shots.mjs (photographs them) and mobile-audit.mjs (measures them), so the two
// can never drift apart and report on different sets of screens.
//
// A screen is reached the way a person reaches it. The card sheet is opened by searching the floor
// and tapping a tile, not by poking state into React - a route that cannot be reached by tapping is
// a route no waiter will ever see, and faking the tap would only test the fake.

/** Open the sheet on table T3, the fixture's busy tab (three open rounds, a lien, a long guest name). */
const openSheet = async (page) => {
  await page.getByLabel('Find a table').fill('T3');
  await page.waitForTimeout(400);
  await page.locator('.table-tile').first().click();
  await page.waitForSelector('.club-card-sheet', { timeout: 15000 });
  await page.waitForTimeout(600);
};

/**
 * Open the TABLE sheet on T5: four seats, six cards, two of them standing. A tap on a table with
 * several cards is about the group rather than one guest, so it opens this instead of a card.
 */
const openTable = async (page) => {
  await page.getByLabel('Find a table').fill('T5');
  await page.waitForTimeout(400);
  await page.locator('.table-tile').first().click();
  await page.waitForSelector('.table-cards', { timeout: 15000 });
  await page.waitForTimeout(600);
};

/** Open the sheet, then switch to one of its tabs. */
const sheetTab = (name) => async (page) => {
  await openSheet(page);
  await page.locator('.club-card-sheet [role="tab"]', { hasText: name }).first().click();
  await page.waitForTimeout(500);
};

/**
 * Each entry: { name, path, waitFor, act, role }
 *   path   relative to the base URL; `club` is the fixture club's id
 *   act    extra taps needed after the page settles
 *   role   the club role to sign in as; omitted means admin, who sees everything
 */
export const SCREENS = [
  { name: 'floor', path: (c) => `/club?club=${c}`, waitFor: '.table-grid' },

  // The till is a different screen, not a variant of the floor: someone who can only top up has no
  // floor plan at all. The only way to see it is to be one.
  { name: 'till', path: (c) => `/club?club=${c}`, waitFor: '.till', role: 'till' },
  {
    name: 'till-form',
    path: (c) => `/club?club=${c}`,
    waitFor: '.till',
    role: 'till',
    act: async (page) => {
      await page.getByRole('button', { name: /Scan a card/i }).click();
      await page.waitForSelector('.club-scan-sheet', { timeout: 15000 });
      // No camera decode in a headless run, so the code is typed - which is also the fallback a
      // waiter uses when a card is too scratched to read.
      await page.getByLabel('Or type the card number').fill('ABCD1236');
      await page.locator('.club-scan-sheet').getByRole('button', { name: 'Open' }).click();
      await page.waitForSelector('.till-form', { timeout: 15000 });
      await page.waitForTimeout(400);
    },
  },

  // The scan sheet itself, with the viewfinder running on a fake camera.
  {
    name: 'scan-sheet',
    path: (c) => `/club?club=${c}`,
    waitFor: '.table-grid',
    act: async (page) => {
      await page.getByRole('button', { name: /Scan card/i }).click();
      await page.waitForSelector('.club-scan-sheet', { timeout: 15000 });
      await page.waitForTimeout(1200);              // let the viewfinder come up
    },
  },

  { name: 'card-items', path: (c) => `/club?club=${c}`, waitFor: '.table-grid', act: openSheet },
  { name: 'card-topup', path: (c) => `/club?club=${c}`, waitFor: '.table-grid', act: sheetTab('Top up') },
  { name: 'card-bill', path: (c) => `/club?club=${c}`, waitFor: '.table-grid', act: sheetTab('Bill') },
  { name: 'card-history', path: (c) => `/club?club=${c}`, waitFor: '.table-grid', act: sheetTab('History') },
  {
    name: 'order-composer',
    path: (c) => `/club?club=${c}`,
    waitFor: '.table-grid',
    act: async (page) => {
      await openSheet(page);
      await page.getByRole('button', { name: /Assign items to this card/i }).click();
      await page.waitForSelector('.order-composer', { timeout: 15000 });
      await page.waitForTimeout(500);
    },
  },
  {
    // The composer with a round built: the totals, the shortfall warning and the send button only
    // exist once something has been tapped, and they are the part that overflows.
    name: 'order-round',
    path: (c) => `/club?club=${c}`,
    waitFor: '.table-grid',
    act: async (page) => {
      await openSheet(page);
      await page.getByRole('button', { name: /Assign items to this card/i }).click();
      await page.waitForSelector('.order-composer', { timeout: 15000 });
      for (const n of ['Smoked Rosemary', 'Glenlivet 12', 'Galouti Kebab']) {
        await page.locator('.oc-item', { hasText: n }).first().click();
      }
      await page.waitForTimeout(400);
    },
  },

  // A table as a group of people: six cards on four seats, the standing divider, and the row of
  // actions under it. This is the screen the whole change exists for.
  { name: 'table-sheet', path: (c) => `/club?club=${c}`, waitFor: '.table-grid', act: openTable },
  {
    // Splitting one bill across six cards. Six amount boxes, six names of real length and the
    // running "left to allocate" line - the densest money screen in the app.
    name: 'table-bill',
    path: (c) => `/club?club=${c}`,
    waitFor: '.table-grid',
    act: async (page) => {
      await openTable(page);
      await page.getByRole('button', { name: /Bill the table/i }).click();
      await page.waitForSelector('.bt-rows', { timeout: 15000 });
      await page.waitForTimeout(500);
    },
  },
  {
    // Seating a card with the guest's name and number, which is where those are taken.
    name: 'table-seat',
    path: (c) => `/club?club=${c}`,
    waitFor: '.table-grid',
    act: async (page) => {
      await openTable(page);
      await page.getByRole('button', { name: /Seat another card/i }).click();
      await page.waitForSelector('.club-scan-sheet', { timeout: 15000 });
      await page.waitForTimeout(1200);              // let the viewfinder come up
    },
  },

  // ── the silent auction ──────────────────────────────────────────────────
  // Running it: the lot that is up with its clock, the bid feed behind it, the rest of the queue,
  // and what is still owed. The busiest state the panel has.
  { name: 'auction-manage', path: (c) => `/club/manage/auction?club=${c}`, waitFor: '.live-lot' },
  {
    // The screen in the room. Measured like any other, because a television is also what somebody
    // sets up on a laptop beforehand - and the countdown and the price must not collide at any width.
    name: 'auction-screen',
    path: (c) => `/club/${c}/auction/${AUCTION_ID}/screen`,
    waitFor: '.screen-lot',
  },
  {
    // A guest arriving: the camera, and the way in for a card that will not scan.
    name: 'bid-scan',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    act: async (page) => { await page.waitForTimeout(1200); },   // let the viewfinder come up
  },
  {
    // The same guest, bidding. Reached by typing a card number rather than by poking a token into
    // storage: the way in has to work, and faking it would only test the fake.
    name: 'bid-live',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.waitForSelector('.bid-lot', { timeout: 15000 });
      await page.waitForTimeout(500);
    },
  },

  {
    // The moment the clock runs out and a lot sells. Driven by a real close event on the stream,
    // because that is what drives it in the room; a lot list alone would never show this screen.
    name: 'auction-sold',
    path: (c) => `/club/${c}/auction/${AUCTION_ID}/screen`,
    waitFor: '.screen-sold',
    fixtures: { auctionState: 'sold' },
    // The picture is fetched with the staff token after the screen is up, then animates in.
    act: async (page) => { await page.waitForSelector('.screen-sold-img'); await page.waitForTimeout(1800); },
  },
  {
    // The lot this guest bid on just sold to them.
    name: 'bid-won',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    fixtures: { auctionState: 'won' },
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.waitForSelector('.bid-result', { timeout: 15000 });
      await page.waitForTimeout(1600);
    },
  },
  {
    // The lot sold to somebody else: a thank-you, not a commiseration.
    name: 'bid-lost',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    fixtures: { auctionState: 'lost' },
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.waitForSelector('.bid-result', { timeout: 15000 });
      await page.waitForTimeout(1600);
    },
  },
  {
    // Signed in, but nothing is up: a slim note, and calling for service is what is in reach.
    name: 'bid-idle',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    fixtures: { auctionState: 'idle' },
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.waitForSelector('.bid-idle', { timeout: 15000 });
      await page.waitForTimeout(400);
    },
  },
  {
    // The auction is running with lots waiting: the bell, and the gold "Call for service".
    name: 'bid-soon',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    fixtures: { auctionState: 'soon' },
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.waitForSelector('.bid-idle.is-soon', { timeout: 15000 });
      await page.waitForTimeout(400);
    },
  },
  {
    // The guest's own bill, from the tab next to the auction.
    name: 'bid-bill',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    fixtures: { auctionState: 'live' },
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.getByRole('tab', { name: /my bill/i }).click();
      await page.waitForSelector('.bill-tab', { timeout: 15000 });
      await page.getByRole('button', { name: 'Whole table' }).click();
      await page.waitForTimeout(400);
    },
  },
  { name: 'manage-tables', path: (c) => `/club/manage/tables?club=${c}`, waitFor: '#club-panel' },
  {
    // The Floor layout window: tables per lounge and size, in one go.
    name: 'manage-floor-layout',
    path: (c) => `/club/manage/tables?club=${c}`,
    waitFor: '#club-panel',
    act: async (page) => {
      await page.getByRole('button', { name: 'Floor layout' }).click();
      await page.waitForSelector('[role="dialog"]', { timeout: 15000 });
      await page.waitForTimeout(500);
    },
  },
  {
    // A guest has called for service: the settled "on their way" state.
    name: 'bid-service-sent',
    path: () => `/bid/${'a'.repeat(32)}`,
    waitFor: '.bid-manual',
    fixtures: { auctionState: 'idle' },
    act: async (page) => {
      await page.getByLabel(/type the number on your card/i).fill('CARD-0007');
      await page.getByRole('button', { name: 'Go' }).click();
      await page.getByRole('button', { name: 'Call for service' }).click();
      await page.getByRole('button', { name: 'Yes, call a waiter' }).click();
      await page.waitForSelector('.bid-service.is-sent', { timeout: 15000 });
      await page.waitForTimeout(400);
    },
  },
  {
    // The print sheet open. It is a grid of fixed-size squares, which is the one layout that
    // cannot reflow its way out of trouble on a narrow screen - so it is measured like the rest.
    name: 'manage-tables-qr',
    path: (c) => `/club/manage/tables?club=${c}`,
    waitFor: '#club-panel',
    act: async (page) => {
      await page.getByRole('button', { name: /table qr codes/i }).click();
      // Wait for a drawn code, not just the tiles: an empty grid measures the wrong thing.
      await page.waitForSelector('.qr-tile img', { timeout: 20000 });
      await page.waitForTimeout(400);
    },
  },
  { name: 'manage-guests', path: (c) => `/club/manage/guests?club=${c}`, waitFor: '#club-panel' },
  { name: 'manage-cardlist', path: (c) => `/club/manage/cards?club=${c}`, waitFor: '.cl-list' },
  {
    name: 'manage-cardlist-preview',
    path: (c) => `/club/manage/cards?club=${c}`,
    waitFor: '.cl-list',
    act: async (page) => {
      await page.getByRole('button', { name: 'Add more cards to the list' }).click();
      await page.locator('#cl-paste').fill('card_code\nDAN-0241\nDAN-0242\nDAN-0242\nTOTAL');
      await page.getByRole('button', { name: 'Check these numbers' }).click();
      await page.locator('.cl-counts').waitFor();
    },
  },
  {
    // The Clubs card opened. It starts shut on a phone, so its contents - a club name long enough
    // to wrap, next to rename and delete - would otherwise never be measured at this width.
    name: 'manage-clubs-open',
    path: (c) => `/club/manage/tables?club=${c}`,
    waitFor: '#club-panel',
    act: async (page) => {
      await page.locator('.disclosure').first().click();
      await page.waitForSelector('#club-list-body .club-list', { timeout: 10000 });
      await page.waitForTimeout(400);
    },
  },
  { name: 'manage-menu', path: (c) => `/club/manage/menu?club=${c}`, waitFor: '#club-panel' },
  { name: 'manage-staff', path: (c) => `/club/manage/staff?club=${c}`, waitFor: '#club-panel' },
  // Waits on the mirror panel, not the page: it loads after the settings form, and it carries the
  // longest copy on the screen. Snapshotting before it arrives would measure the easy half.
  { name: 'manage-settings', path: (c) => `/club/manage/settings?club=${c}`, waitFor: '.mirror-status' },
  // Both wait on the auction block rather than on the panel: it loads after the main figures, and
  // waiting on the panel measured these two screens before the auction's rows were on them.
  { name: 'manage-nights', path: (c) => `/club/manage/night?club=${c}`, waitFor: '.auction-figures' },
  { name: 'manage-report', path: (c) => `/club/manage/report?club=${c}`, waitFor: '.auction-figures' },

  // The read-only club role. Worth its own screens because what a viewer sees is a DIFFERENT layout,
  // not the admin's with buttons greyed out: whole toolbars and the Staff tab are absent, and a row
  // of actions that collapses to nothing is its own way to break a table.
  { name: 'viewer-tables', path: (c) => `/club/manage/tables?club=${c}`, waitFor: '#club-panel', role: 'viewer' },
  { name: 'viewer-guests', path: (c) => `/club/manage/guests?club=${c}`, waitFor: '#club-panel', role: 'viewer' },
  { name: 'viewer-settings', path: (c) => `/club/manage/settings?club=${c}`, waitFor: '.mirror-status', role: 'viewer' },

  // ── The club palette ────────────────────────────────────────────────────
  // The same screens again in the venue's colours. The palette is only a block of tokens, so this is
  // not really testing layout twice - it is the record of what the room actually sees, and it is the
  // one way a token the palette forgot to restate shows up as something other than a hex in a diff.
  {
    // The add-lot form, opened. The picture picker and the maker field are the two newest things on
    // it and the two easiest to leave half-wired, so the form is measured with them on screen.
    name: 'auction-add-lot',
    path: (c) => `/club/manage/auction?club=${c}`,
    waitFor: '.live-lot',
    act: async (page) => {
      await page.getByRole('button', { name: 'Add a lot' }).click();
      await page.waitForSelector('.lot-photo-pick');
    },
  },

  {
    // Whose card is this. The one form that replaced two prompt boxes, measured open.
    name: 'guest-details',
    path: (c) => `/club/manage/guests?club=${c}`,
    waitFor: '#club-panel',
    act: async (page) => {
      await page.getByRole('button', { name: /Edit the guest details/ }).first().click();
      await page.waitForSelector('.guest-details');
    },
  },

  { name: 'club-palette-floor', path: (c) => `/club?club=${c}`, waitFor: '.table-grid', fixtures: { palette: 'club' } },
  { name: 'club-palette-auction', path: (c) => `/club/manage/auction?club=${c}`, waitFor: '.live-lot', fixtures: { palette: 'club' } },
  { name: 'club-palette-screen', path: (c) => `/club/${c}/auction/${AUCTION_ID}/screen`, waitFor: '.screen-lot', fixtures: { palette: 'club' } },
  { name: 'club-palette-settings', path: (c) => `/club/manage/settings?club=${c}`, waitFor: '.look-row', fixtures: { palette: 'club' } },
];

export const screenNames = () => SCREENS.map((s) => s.name).join(', ');

/** The subset named on the command line, or all of them. */
export function pick(only) {
  if (!only.length) return SCREENS;
  return SCREENS.filter((s) => only.includes(s.name));
}

/** Chromium needs these for the scan sheet: a camera that exists and grants itself. */
export const CAMERA_ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'];
