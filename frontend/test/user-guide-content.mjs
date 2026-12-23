// The words of the user guides. One entry per PDF in "User Guide/", built by test/user-guide.mjs.
//
// Written for venue staff and guests, not developers: short sentences, the button names exactly as
// they appear on screen, one job per section. `shots` names screens from test/screens.mjs; the
// builder photographs them with the fixture data (no real guest, card or phone is ever pictured).

const CARD_TYPES = `
<table class="t">
  <tr><th></th><th>Silver</th><th>Gold</th></tr>
  <tr><td>Comes loaded with</td><td>₹1,000 <small>(changeable)</small></td><td>₹1,500 <small>(changeable)</small></td></tr>
  <tr><td>Can sit at a table</td><td><b>No</b> — bar only</td><td>Yes</td></tr>
  <tr><td>Can bid in the auction</td><td><b>No</b></td><td>Yes</td></tr>
  <tr><td>Can be upgraded</td><td>Yes, at the till</td><td>—</td></tr>
</table>`;

const TROUBLE = `
<table class="t">
  <tr><th>You see</th><th>What to do</th></tr>
  <tr><td><b>Red bar: “No internet — that did not go through”</b></td><td>Nothing was saved. Move nearer the wifi, wait for the green <b>Back online</b> bar, then do it again.</td></tr>
  <tr><td><b>Red bar: “No answer — it may not have gone through”</b></td><td>Open the card and check before repeating. A top-up is never added twice by repeating it.</td></tr>
  <tr><td><b>“This card is not on the club’s card list”</b></td><td>Do not take money on it. Give the guest another card and tell the manager.</td></tr>
  <tr><td><b>“Silver cards cannot sit at a table”</b></td><td>Upgrade it to Gold at the till, or give a Gold card.</td></tr>
  <tr><td><b>“Card is already at table …”</b></td><td>Press <b>Move here</b> if the guest changed tables.</td></tr>
  <tr><td><b>Not enough balance</b></td><td>The till tops up the card, or the guest presses <b>Top up my card at the table</b> on their phone.</td></tr>
  <tr><td><b>A card is lost</b></td><td>Manager opens the card and blocks it. Its bill can still be settled.</td></tr>
  <tr><td><b>“A new version is ready”</b></td><td>Press <b>Reload</b> when you are not in the middle of something.</td></tr>
</table>`;

const SIGN_IN = {
  title: 'Signing in',
  body: `
<ol>
  <li>Open the DAN link your manager gave you. On a phone, use <b>Install app</b> (the download icon at the top) to put it on your home screen.</li>
  <li>Type your username and password. The first time, you choose your own password (8 characters or more).</li>
  <li>DAN opens on the screen for your job. You only see the buttons your job needs.</li>
</ol>
<p class="tip">Never share your login. Everything you do is recorded under your name in the log.</p>`,
};

export const GUIDES = [
  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '00 Start Here - Every Staff Member',
    role: 'Every staff member',
    title: 'Start here',
    intro: 'What DAN is, how a night runs, and what to do when something goes wrong. Read this first, then the guide for your job.',
    sections: [
      {
        title: 'DAN in one minute',
        body: `
<ul>
  <li><b>Every guest gets a card</b> with a QR code. Money goes onto the card at the counter. Drinks are taken off it.</li>
  <li><b>Tables</b> are in two lounges, <b>Infiniti</b> and <b>Mercedes</b>, for 2 or for 4 guests. Bigger parties can have a custom table.</li>
  <li><b>Only the club’s own cards work.</b> The manager uploads the list of card QR codes. A copied card is refused.</li>
  <li><b>Guests use their own phones.</b> Each table has a QR code; a guest scans it to see their bill, call a waiter, ask for a top-up, and (Gold only) bid in the auction.</li>
</ul>
<h4>The two kinds of card</h4>${CARD_TYPES}`,
        shots: ['floor'],
        caption: 'The floor: every table, what is on it, and who is asking for something.',
      },
      {
        title: 'Which guide is mine?',
        body: `
<table class="t">
  <tr><th>Your job</th><th>What you do</th><th>Your guide</th></tr>
  <tr><td><b>Manager</b></td><td>Sets up tables, cards, menu, staff. Closes the night.</td><td>01 Manager</td></tr>
  <tr><td><b>Till</b></td><td>Hands out cards, tops them up, upgrades Silver to Gold, seats guests.</td><td>02 Till</td></tr>
  <tr><td><b>Waiter</b></td><td>Adds drinks and food to cards. Answers tables that call.</td><td>03 Waiter</td></tr>
  <tr><td><b>Biller</b></td><td>Settles bills and closes cards.</td><td>04 Biller</td></tr>
  <tr><td><b>Auctioneer</b></td><td>Runs the silent auction and the big screen.</td><td>05 Auctioneer</td></tr>
  <tr><td><b>Viewer</b></td><td>Owner or accountant: sees everything, changes nothing.</td><td>06 Viewer</td></tr>
  <tr><td><b>Door team</b></td><td>Checks tickets at the gate, sends tickets on WhatsApp.</td><td>07 Door Team</td></tr>
</table>
<p>One person can have several jobs — a bartender is usually <b>Waiter + Biller</b>. Your manager sets this in <b>Set up → Staff</b>.</p>`,
      },
      {
        title: 'The night at a glance',
        body: `
<h4>The day before — manager</h4>
<ol>
  <li>Tables: <b>Set up → Tables &amp; cards → Floor layout</b>.</li>
  <li>Card list: <b>Set up → Card list</b>, then switch protection on.</li>
  <li>Menu and prices: <b>Set up → Menu</b>. Silver and Gold amounts: <b>Set up → Settings</b>.</li>
  <li>Every staff member has an account: <b>Set up → Staff</b>.</li>
  <li>Auction lots and pictures: <b>Set up → Auction</b>.</li>
</ol>
<h4>Doors open</h4>
<ol><li>The till hands out cards — Gold for tables, Silver for the bar. The money loads by itself.</li>
<li>Guests sit down and scan the table QR with their phone camera.</li></ol>
<h4>During the night</h4>
<ol><li>Waiters add orders. Billers settle tables. The till tops up and upgrades cards.</li>
<li>Watch for <b>flashing table tiles</b> — a table is asking for something.</li></ol>
<h4>End of the night</h4>
<ol><li>Bill every table, then close every card so it is ready for the next night.</li>
<li>The manager closes the night: <b>Set up → Nights → Close the night</b>.</li></ol>`,
      },
      { ...SIGN_IN },
      {
        title: 'When the internet drops',
        body: `
<p>If your phone loses its connection, a <b>red bar</b> appears at the top <b>at once</b>, and tells you whether your last action went through:</p>
<ul>
  <li><b>“No internet — that did not go through. Nothing was changed.”</b> — do it again once the signal is back.</li>
  <li><b>“No answer — it may not have gone through.”</b> — check the card before repeating.</li>
</ul>
<p>When the connection returns, a <b>green “Back online”</b> bar shows for a moment. Money is never taken or added twice because you tapped again.</p>`,
      },
      { title: 'When something goes wrong', body: TROUBLE },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '01 Manager Guide',
    role: 'Manager / club admin',
    title: 'Manager guide',
    intro: 'Setting up the venue before the night, keeping an eye on it during, and closing it at the end. You can also do everything the till, waiter, biller and auctioneer can.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'Set up the tables',
        body: `
<ol>
  <li>Go to <b>Set up → Tables &amp; cards</b>.</li>
  <li>Press <b>Floor layout</b>. For each lounge (Infiniti, Mercedes) set how many tables for 2 and for 4 you want.</li>
  <li>Press <b>Apply</b>. DAN adds the tables that are missing. It never deletes a table.</li>
</ol>
<p>For one extra table press <b>Add a table</b> and choose the lounge and size — <b>Bigger party</b> lets you type any size up to 50.</p>
<p class="tip">Each row in the list lets you change a table’s lounge or size, or take it out of service for the night.</p>`,
        shots: ['manage-floor-layout', 'manage-tables'],
        caption: 'Floor layout (left) and the list of tables (right).',
      },
      {
        title: 'Print the table QR codes',
        body: `
<ol>
  <li>In <b>Set up → Tables &amp; cards</b>, press <b>Table QR codes</b>.</li>
  <li>Print the sheet and put each code on its table.</li>
</ol>
<p>Guests scan this code with their phone camera to see their bill, call a waiter, and bid. A table’s code never changes, so you only print it once.</p>`,
        shots: ['manage-tables-qr'],
      },
      {
        title: 'Upload the card list',
        body: `
<p>The card list is the list of QR codes on the cards you printed. Once it is uploaded and protection is on, <b>only those cards work</b> — a copy, or a card from another venue, is refused.</p>
<ol>
  <li>Go to <b>Set up → Card list</b>.</li>
  <li>Press <b>Choose a file</b> and pick the file from your card printer (CSV or text), <b>or paste</b> the card numbers, one per line. <b>Download a sample file</b> shows the format.</li>
  <li>Press <b>Check these numbers</b>. You see how many are new, already on the list, repeated, or not card numbers. Nothing is saved yet.</li>
  <li>Press <b>Add … cards</b>.</li>
  <li>When the list is complete, press <b>Switch protection on</b>.</li>
</ol>
<p class="tip">The list is card numbers only. The guest’s name and phone are taken at the counter on the night. Removing a code never stops a card that is already in use.</p>`,
        shots: ['manage-cardlist-preview', 'manage-cardlist'],
        caption: 'Checking a list before adding it (left). The list, with which cards are in use (right).',
      },
      {
        title: 'Menu',
        body: `
<p><b>Set up → Menu</b> — add items with their price and category, change prices, and switch off anything that has sold out. A switched-off item disappears from the waiters’ screens straight away.</p>`,
        shots: ['manage-menu'],
      },
      {
        title: 'Settings',
        body: `
<ul>
  <li><b>Silver / Gold amount</b> — what a new card comes loaded with. A change applies to cards handed out from then on.</li>
  <li><b>Low balance warning</b> — the floor warns when a card falls below this.</li>
  <li><b>Card limit</b> — the most one card can hold, to catch a typo like ₹50,000 instead of ₹5,000.</li>
  <li><b>Look</b> — the colours of the club screens.</li>
</ul>`,
        shots: ['manage-settings'],
      },
      {
        title: 'Staff',
        body: `
<ol>
  <li><b>Set up → Staff</b> → add a person: name, username and a temporary password.</li>
  <li>Give them their job(s) at this club: <b>Till, Waiter, Biller, Auctioneer, Viewer</b> or <b>Admin</b>.</li>
  <li>They choose their own password the first time they sign in.</li>
</ol>
<p class="tip">Sign the projector laptop in as an <b>Auctioneer</b>, never as a manager — an auctioneer account cannot see guests, cards or money.</p>`,
        shots: ['manage-staff'],
      },
      {
        title: 'During the night',
        body: `
<ul>
  <li>The <b>Floor</b> shows every table. Use the lounge tabs and the filters (seats, <b>Waiting for the bill</b>) to find tables quickly.</li>
  <li><b>Set up → Guests</b> lists every card handed out tonight with its holder. Scan a card there to add a missing name or phone.</li>
  <li><b>Admin → Logs</b> shows who did what and when — every top-up, bill, upgrade and change.</li>
</ul>`,
        shots: ['manage-guests'],
      },
      {
        title: 'Close the night',
        body: `
<ol>
  <li>Make sure every table is billed and every card closed.</li>
  <li>Go to <b>Set up → Nights</b> and press <b>Close the night</b>.</li>
  <li>If anything is still open, DAN lists it. Settle it, or close anyway if you mean to leave it for next time.</li>
</ol>
<p>Closing freezes the night’s report (the z-report). <b>Report</b> shows the figures for one night or all nights; <b>Ledger CSV</b> and <b>Bills CSV</b> download them for the accounts.</p>`,
        shots: ['manage-nights', 'manage-report'],
      },
      { title: 'When something goes wrong', body: TROUBLE },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '02 Till Guide',
    role: 'Till (counter)',
    title: 'Till guide',
    intro: 'Your screen is the till: scan a card, type the amount, confirm. You also hand out new cards, upgrade Silver to Gold, and seat guests at their tables.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'Hand out a new card',
        body: `
<ol>
  <li>On the till, under <b>New cards are issued as</b>, choose <b>Silver</b> (bar) or <b>Gold</b> (table).</li>
  <li>Press <b>Scan a card</b> and hold the card’s QR code in front of the camera.</li>
  <li>Confirm <b>Register</b>. The Silver or Gold amount loads by itself — you do not type it.</li>
</ol>
<p class="warn">If DAN says <b>“This card is not on the club’s card list”</b>, do not take money on it. Give a different card and tell the manager.</p>`,
        shots: ['till', 'scan-sheet'],
        caption: 'The till (left) and scanning a card (right). A scratched card can be typed in instead.',
      },
      {
        title: 'Top up a card',
        body: `
<ol>
  <li>Press <b>Scan a card</b> and scan it.</li>
  <li>Type the amount the guest is paying, or tap a quick amount (+₹500, +₹1,000 …).</li>
  <li>Choose how they paid: <b>Cash, Card, UPI, Comp</b> or <b>Other</b>. Add a note if you like (a receipt number).</li>
  <li>Press <b>Add ₹…</b>. The new balance is shown.</li>
</ol>
<p class="tip">Tapped twice by accident? The money is still only added once.</p>`,
        shots: ['till-form'],
      },
      {
        title: 'Upgrade Silver to Gold',
        body: `
<ol>
  <li>Scan the card. A Silver card shows <b>Upgrade to Gold · ₹500</b>.</li>
  <li>Take the difference from the guest (₹500 at the standard amounts) and press the button, then confirm.</li>
  <li>The money goes onto the card. From now on the card can <b>sit at a table</b> and <b>bid in the auction</b>.</li>
</ol>
<p><b>Free upgrade</b> does the same without adding money — only when the manager says so. It is recorded in the log.</p>`,
        shots: ['till-form'],
        caption: 'The Upgrade to Gold button sits above the amount.',
      },
      {
        title: 'Seat a guest at a table',
        body: `
<ol>
  <li>Open the table on the <b>Floor</b> and press <b>Seat a card</b>.</li>
  <li>Scan the guest’s card and type their name and phone number.</li>
</ol>
<ul>
  <li>Only <b>Gold</b> cards sit at tables. A Silver card is refused — upgrade it first.</li>
  <li>If the card is already at another table, DAN asks whether to <b>Move here</b>.</li>
</ul>`,
        shots: ['table-seat'],
      },
      {
        title: 'Tables asking for a top-up',
        body: `
<p>When a guest presses <b>Top up my card at the table</b> on their phone, the table appears at the top of your till under <b>Tables asking for a top-up</b>.</p>
<ol>
  <li>Press <b>I’m going</b> — this tells everyone else it is taken care of.</li>
  <li>Walk over with the card machine and top up as usual.</li>
</ol>`,
      },
      {
        title: 'Your totals',
        body: `<p>Under the till you see <b>You have loaded in total</b> and your recent top-ups, with how each was paid. Use it to count your cash at the end of your shift.</p>`,
      },
      { title: 'When something goes wrong', body: TROUBLE },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '03 Waiter Guide',
    role: 'Waiter',
    title: 'Waiter guide',
    intro: 'Adding orders to guests’ cards and answering tables that call. DAN checks the money before the order goes in, so you never serve a round nobody can pay for.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'The floor',
        body: `
<ul>
  <li>Each tile is a table: its name, seats, how much the guests can still spend, and the guests’ names.</li>
  <li>Use the <b>lounge tabs</b> (Infiniti / Mercedes) and <b>Find a table</b> to get to a table fast.</li>
  <li>An orange <b>“… unbilled · 45 min”</b> means the oldest unbilled order is over 30 minutes old — offer the bill.</li>
</ul>`,
        shots: ['floor'],
      },
      {
        title: 'Add an order',
        body: `
<ol>
  <li>Tap the table, then tap the guest whose card it goes on (or scan their card).</li>
  <li>Pick the items and quantities.</li>
  <li>Confirm. The order is now on the guest’s card as <b>unbilled</b>.</li>
</ol>
<p>If the guest does not have enough money, DAN says how much is missing — send them to the till, or they can press <b>Top up my card at the table</b> on their phone.</p>`,
        shots: ['table-sheet', 'order-composer'],
        caption: 'A table with its guests (left) and picking items (right).',
      },
      {
        title: 'Fix a mistake',
        body: `<p>Open the guest’s card. Next to a round that was entered by mistake, press <b>×</b> (<b>Cancel these items</b>). Once a round has been billed, only the manager can correct it.</p>`,
        shots: ['card-items'],
      },
      {
        title: 'Tables calling you',
        body: `
<p>When guests ask for something from their phone, the table tile flashes:</p>
<table class="t">
  <tr><th>Tile says</th><th>They want</th></tr>
  <tr><td><b>Service</b></td><td>a waiter</td></tr>
  <tr><td><b>Bill please</b></td><td>the bill</td></tr>
  <tr><td><b>Top-up at table</b></td><td>money on a card (the till goes)</td></tr>
</table>
<p><b>Tap the flashing banner as you go.</b> That clears it for everyone, so two people don’t walk to the same table.</p>`,
      },
      { title: 'When something goes wrong', body: TROUBLE },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '04 Biller Guide',
    role: 'Biller',
    title: 'Biller guide',
    intro: 'Settling bills — for a whole table or one guest — and closing cards when guests leave.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'Bill a whole table',
        body: `
<ol>
  <li>Tap the table on the <b>Floor</b>.</li>
  <li>Press <b>Bill the table</b>.</li>
  <li>Choose <b>Split equally</b>, or set each guest’s share yourself. The shares must add up to the total.</li>
  <li>Confirm. Each guest’s share comes off their own card.</li>
</ol>`,
        shots: ['table-bill'],
      },
      {
        title: 'Bill one guest',
        body: `<p>Open the guest’s card, go to the <b>Bill</b> tab, check the items and confirm.</p>`,
        shots: ['card-bill'],
      },
      {
        title: 'Close a card (guest leaving)',
        body: `
<ol>
  <li>The guest hands their card back. Open the card.</li>
  <li>Press <b>Close the card</b> and confirm.</li>
</ol>
<p>A card with unbilled orders cannot be closed — bill them first. Once closed, the card can be handed to the next guest; it starts again at zero.</p>`,
      },
      {
        title: 'Check what happened on a card',
        body: `<p>The card’s <b>History</b> tab lists every top-up, order and bill on it tonight, with the time and who did it.</p>`,
        shots: ['card-history'],
      },
      { title: 'When something goes wrong', body: TROUBLE },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '05 Auctioneer Guide',
    role: 'Auctioneer',
    title: 'Auctioneer guide',
    intro: 'Running the silent auction: preparing lots, opening them one at a time, the big screen, and taking payment. Only Gold card holders can bid.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'Before the night: add the lots',
        body: `
<ol>
  <li>Go to <b>Set up → Auction</b> and press <b>New auction</b>.</li>
  <li>Press <b>Add a lot</b> for each item: title, maker, a short description, the starting price, and up to <b>3 pictures</b>.</li>
  <li>Lots run in the order of the list. Use the arrows to change the order.</li>
</ol>`,
        shots: ['auction-add-lot'],
      },
      {
        title: 'The big screen',
        body: `
<ol>
  <li>On the projector laptop, signed in as the <b>auctioneer</b>, press <b>Open the audience screen</b>.</li>
  <li>Make it full screen. It shows the lot, its picture, the highest bid, the time left — and <b>SOLD</b> when it ends.</li>
</ol>
<p class="tip">The screen shows a bidder’s first name and table, never their card number or phone.</p>`,
        shots: ['auction-screen'],
        landscape: true,
      },
      {
        title: 'Run a lot',
        body: `
<ol>
  <li>Press <b>Open</b> on the lot. Gold card holders bid from their phones.</li>
  <li>The lot closes by itself when the time runs out. A last-second bid adds a little time, so nobody is “sniped”.</li>
  <li>A bid made by mistake can be taken back with <b>Retract this bid</b>; the next highest bid becomes the winner.</li>
</ol>`,
        shots: ['auction-manage'],
      },
      {
        title: 'Take payment',
        body: `<p>Auction lots are paid <b>at the counter</b>, never from a table card. Under <b>Won lots</b>, press <b>Take payment</b> on the lot when the winner pays.</p>`,
      },
      {
        title: 'Guests who need help',
        body: `
<ul>
  <li><b>Help with the auction</b> calls from guests’ phones appear on your Auction tab with the table number.</li>
  <li><b>Problems on guests’ phones</b> lists errors guests hit (a bid that didn’t go through, a card that wouldn’t scan). Walk over, help, then press <b>Mark as resolved</b>.</li>
  <li>A guest with a <b>Silver</b> card cannot bid. Send them to the till to upgrade to Gold.</li>
</ul>`,
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '06 Viewer Guide',
    role: 'Viewer (owner, accountant)',
    title: 'Viewer guide',
    intro: 'You can open every screen — the floor, cards, guests, nights, reports and downloads — and you cannot change anything. Nothing you tap can move money.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'Look at the floor and the guests',
        body: `<p>The <b>Floor</b> shows the room as it is now. <b>Set up → Tables &amp; cards</b> and <b>Set up → Guests</b> show every table and every card, read-only.</p>`,
        shots: ['viewer-tables', 'viewer-guests'],
      },
      {
        title: 'Check the takings',
        body: `
<ul>
  <li><b>Set up → Nights</b> — each night, its z-report, and whether it is closed.</li>
  <li><b>Set up → Report</b> — loaded, billed, unused and unbilled, for one night or every night.</li>
  <li><b>Ledger CSV</b> and <b>Bills CSV</b> download every movement of money for your spreadsheet.</li>
  <li><b>Card list → Download</b> gives the list of the club’s cards and which are in use.</li>
</ul>`,
        shots: ['manage-report'],
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '07 Door Team Guide',
    role: 'Door team',
    title: 'Door team guide',
    intro: 'Checking tickets at the gate and sending tickets to guests on WhatsApp.',
    sections: [
      { ...SIGN_IN },
      {
        title: 'Check tickets at the gate (Scanner)',
        body: `
<ol>
  <li>Open <b>Scan</b>. Choose your event and type your gate name the first time.</li>
  <li>Point the camera at the guest’s ticket.</li>
  <li><b>Green</b> — let them in. <b>Red</b> — read the reason on screen: already used, wrong event, or not a ticket.</li>
</ol>
<p class="tip">If the internet drops, keep scanning. Scans are saved on the phone and upload when the signal is back. If the same ticket was used at another gate in the meantime, DAN flags it.</p>`,
      },
      {
        title: 'Send tickets (Distributor)',
        body: `<ol><li>Open <b>Send tickets</b>.</li><li>Pick the guest’s ticket and send it on <b>WhatsApp</b>. The guest gets a link to their ticket picture.</li></ol>`,
      },
      {
        title: 'See who is in',
        body: `<p><b>Live</b> shows how many guests are in, by gate. <b>History</b> lists every scan; use its filters to find one ticket.</p>`,
      },
    ],
  },

  // ───────────────────────────────────────────────────────────────────────────
  {
    file: '08 Guest Manual',
    role: 'Guests',
    title: 'Your table, on your phone',
    guest: true,
    intro: 'Scan the QR code on your table with your phone camera. No app, no sign-up. See your bill, call a waiter, top up your card, and — with a Gold card — bid in the silent auction.',
    sections: [
      {
        title: '1. Scan your card',
        body: `
<ol>
  <li>Open your phone camera and point it at the <b>QR code on your table</b>. Tap the link that appears.</li>
  <li>Point the camera at the <b>QR code on your card</b> — or type the number printed on it and press <b>Go</b>.</li>
</ol>
<p>Your phone remembers your card for the night, even if you close the browser.</p>`,
        shots: ['bid-scan'],
      },
      {
        title: '2. Need something?',
        body: `
<p>On the main screen, under <b>Need something?</b>:</p>
<ul>
  <li><b>Call for service</b> — a waiter comes to your table.</li>
  <li><b>Top up my card at the table</b> — someone from the counter comes to add money to your card.</li>
  <li><b>Help with the auction</b> — the auction team comes over (Gold cards).</li>
</ul>
<p>Tap once and confirm. You will see <b>“Someone is on their way”</b>.</p>`,
        shots: ['bid-soon', 'bid-service-sent'],
        caption: 'Waiting for the auction to start (left) and a waiter on the way (right).',
      },
      {
        title: '3. My bill',
        body: `
<p>Tap the <b>My bill</b> tab to see:</p>
<ul>
  <li>what is on your card and what you can still spend;</li>
  <li>what your table has ordered — just yours (<b>Mine</b>) or the <b>Whole table</b>;</li>
  <li><b>Ask for the bill</b> — a waiter brings it to you;</li>
  <li>at the bottom, the money added to your card tonight.</li>
</ul>`,
        shots: ['bid-bill'],
      },
      {
        title: '4. The silent auction (Gold cards)',
        body: `
<ol>
  <li>When the auction is about to start, a <b>bell</b> appears. Keep the page open.</li>
  <li>When a lot opens you see its pictures, the highest bid and the time left.</li>
  <li>Choose your bid (tap +₹500, +₹1,000 … to raise it) and press <b>Bid</b>, then confirm.</li>
  <li>If someone outbids you, your phone tells you straight away. Tap <b>Bid again</b>.</li>
</ol>
<p>If you win, you will see a congratulations message. Auction lots are <b>paid at the counter</b> — nothing is taken from your table card.</p>
<p class="tip">The auction is for Gold card holders. With a Silver card, ask at the counter about upgrading.</p>`,
        shots: ['bid-live', 'bid-won'],
      },
      {
        title: 'Your privacy',
        body: `<ul><li>Nobody sees your card number or phone number — not other guests, not the big screen.</li><li>The big screen shows the winner’s first name and table only.</li><li>When you hand your card back, your phone stops showing anything about it.</li></ul>`,
      },
    ],
  },
];
