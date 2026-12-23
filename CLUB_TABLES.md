# Club table management

Prepaid cards on club tables. A card is assigned to a table, the till loads money onto it, waiters
assign items against it, and a biller settles up — with every movement of money in a ledger.

## Clubs and events are separate

This app covers two different businesses, and they share nothing but the user accounts:

| | **Events** | **Clubs** |
| --- | --- | --- |
| What it is | a ticketed door, on a date | a venue, running night after night |
| Owns | tickets, check-ins, WhatsApp tickets | tables, cards, menu, orders, bills |
| Roles | `admin` · `scanner` · `distributor` | `admin` · `till` · `waiter` · `biller` |
| Scoped by | `event_members` | `club_members` |
| URLs | `/scan` `/history` `/dashboard` `/send` `/admin` | `/club` `/club/manage` |
| API | `/api/events/...` | `/api/clubs/...` |

**A role in one grants nothing in the other.** An event admin cannot touch a club's till, and a
waiter cannot open a gate. The only account that spans both is the master admin, who is also the
only one who creates events and clubs.

In the UI the two worlds have separate navigation, switched by the **Events / Club** control beside
the logo. Anyone who works in only one world never sees that switch — it would just offer them a
door they cannot walk through.

> Club tables used to hang off events, which is what made this confusing: a waiter was "a waiter on
> event X", and the floor screen asked people to pick an event before they could see their own
> tables. `20261020000000_split_clubs.sql` separates them and carries the old data across.

## The money model

Four numbers live on each card. Three are stored and two are derived by the database:

| Number | Meaning |
| --- | --- |
| `loaded` | everything topped up onto the card, over the life of the tab |
| `billed` | everything a biller has settled (and any unused balance cleared on closing - it is never paid out) |
| `held` | the **lien**: items a waiter has served that nobody has billed yet |
| `balance` | `loaded - billed` — the money actually still on the card |
| `available` | `balance - held` — what a waiter may still spend |

`available` is the number the floor acts on, and it is the point of the whole design. When a waiter
assigns ₹1,200 of drinks to a card holding ₹2,000, the money does not leave the card — but ₹1,200 of
it is now promised, so the card shows **₹800 spendable**. A second waiter at the same table cannot
promise that ₹1,200 again. Billing turns the lien into a real deduction: `held` falls by exactly
what `billed` rises by.

Money is stored as **`BIGINT` minor units** (paise), never a float. `0.07 * 100` is
`7.000000000000001` in floating point; ten rounds of an awkward price would leave the till short.
`frontend/src/lib/money.js` parses and formats it, and `backend/test/club-money.check.mjs` pins the
arithmetic down.

### A card per guest, one bill per table

A table holds **as many cards as there are people on it** — one each. More cards than the table has
seats is the ordinary case, not an error: those cards come back marked **standing**, which is a
statement of fact and never a refusal. `standing` is derived, never stored — `row_number() OVER
(PARTITION BY table_id ORDER BY seated_at, id) > seats` — so it stays correct as people arrive and
leave, with no column to keep in step. `club_cards.seated_at` exists to give that ordering a
meaning: whoever arrived first gets the seat.

The money stays **personal**. A waiter's round still goes onto one person's card, and that card's own
balance still gates it: one guest cannot spend another's prepaid money by ordering. What is shared is
**settling**. `club_bill_table` takes every open order at the table, and an `allocations` list saying
how much comes off each card:

```
club_bill_table(club, table, [{cardId, amountMinor}, …], note, force, requestId, actor, actorName)
```

The one rule it enforces is that the split **adds up to the penny**: allocations that do not sum to
the table's open-order total come back as `mismatch` with both figures, rather than being guessed at.
Given that, each card then does two different things at once:

- it **releases the lien on what it ordered** — `held` falls by its own open-order total;
- it is **charged what it was allocated** — `billed` rises by that.

Those two differ per card on purpose: that is what a clubbed bill *is*. Because they match in total,
the table nets out exactly. A guest who ordered nothing can cover the table; a guest who ordered can
pay nothing.

One bill row is written with `card_id` **NULL** (a table bill belongs to no single card; `table_id`
anchors it) and one `club_bill_allocations` row per card. Critically, **one `club_ledger` row is
written per card**, because `club_ledger.card_id` is `NOT NULL` and every card's own statement is
built from it — a jointly settled bill must still show each guest exactly their own share. The
single-card `club_bill` writes its allocation row too, so a card's bill history has one shape to
read whichever way it was settled. That is also why `club_ledger_request_key` became
`club_ledger_request_card_key`: one bill now writes several ledger rows under one `request_id`, and
uniqueness per *(request, card)* still gives top-up, correction and close exactly the idempotency
they had.

The biller's screen opens on an **equal split**, computed in minor units with the remainder on the
first card (`equalSplit` in `frontend/src/lib/club.js`) — never `Math.round` per card, which can miss
by a paisa or two and would be rejected by the rule above. Every amount is editable, and Confirm
stays disabled until the remainder reads zero.

### Why the balance checks are in the database

Every operation that moves money is a `plpgsql` function that locks the card row (`SELECT … FOR
UPDATE`) before it reads the balance. Two phones billing the same card in the same second therefore
queue up, instead of both reading "₹2,000 available" and both passing the check. Putting this in the
API layer instead would make that race real.

Each one also takes a client-generated `requestId`. The function treats a repeat of the same id as
the same action and returns the first result, so a tap that times out on a bad venue connection can
be retried without charging a guest twice.

**That only works if the id survives the retry**, and the retry is always a human one: `api.js` does
not retry, so a lost response surfaces as "Request timed out", the button re-enables, and the person
taps again. `frontend/src/hooks/useRequestId.js` holds one id per *intent* and clears it only once
the money has actually moved — minting an id per call, which is what the code used to do, makes the
whole mechanism inert. The id is also held across the "Serve anyway" / "Bill anyway" re-send, and a
changed amount or a changed round counts as a new intent and gets a new id.

> Club operations are deliberately **not** queued offline, unlike gate scans. A balance cannot be
> checked without the server, and an offline queue would hand out money the card does not have.
> `requestId` makes a *retry* safe; it does not make the card usable with no connection.

## The card's QR code

Table cards carry a **QR code**; the gate's tickets still carry 1D barcodes, and the two must not be
confused. One scanner component serves both worlds, so what each camera may read is a parameter
rather than a constant: `frontend/src/lib/scanFormats.js` holds the two lists, the floor passes
`CARD_FORMATS` (`qr_code` alone) and the gate passes `TICKET_FORMATS` (QR plus `code_128`,
`code_39`, `ean_13`, `itf`). `backend/test/club-access.check.mjs` asserts they stay distinct, in the
same place it asserts the wall between the two worlds.

Restricting the floor to one symbology is not housekeeping. Each extra format is another decode
attempt per frame, the 1D ones are where a scratched card under club lighting misreads, and
`qr_code` on its own is supported by Android's built-in `BarcodeDetector` far more widely than the
full set — so a waiter's phone usually never downloads the WebAssembly decoder at all. The viewfinder
is square on the floor and wide at the gate, for the same reason.

Two things to know before ordering cards:

- Codes are matched **case-insensitively** (`normalizeCardCode` upper-cases, as the gate does), so
  `a7kx` and `A7KX` are one card. Generate them from an alphabet that does not lean on case.
- The QR payload *is* the card code. It is stored as scanned, capped at 60 characters, so keep it
  short and printable — a URL would work but wastes the whole budget on the prefix.

## Who may do what

| Club role | Can |
| --- | --- |
| `till` | top up a card; seat a card at a table and take the guest's name and number |
| `waiter` | assign items to a card (creates the lien), cancel their own |
| `biller` | bill one card, or a whole table across the cards on it |
| `viewer` | **read everything and change nothing**: the floor, every card, the guest list, the nights, the report, the exports |
| `auctioneer` | **the silent auction and nothing else**: the queue, the clock, the bids, the hammer price — no floor, no cards, no guest list. The role the projector signs in as |
| `admin` | all of it, plus tables, cards, menu, settings, corrections — for **their** club |
| master admin | all of it, at every club, and creates clubs |

`viewer` exists for transparency — an owner or an accountant who should be able to check the floor
and the takings without being handed a power they will never use. It is the only role whose whole
definition is a negative, so it is asserted as one: `club-access.check.mjs` requires it to fail
every write helper, and `club-authz.e2e.mjs` requires a real viewer account to get **403 from every
route that is not a GET**. The set-up screens open for a viewer read-only rather than refusing them,
because a locked door is not transparency; the Staff tab is absent entirely, since it exists only to
change things.

Seating moved from `admin` to **`admin` + `till`** in `20261025000000_club_table_cards.sql`. With one
card per table an admin assigning cards was tolerable; with a card per *guest* a table fills up as
people arrive, and calling an admin to the table each time is not a workflow. A waiter still cannot
seat — they assign items to a card that is already there. Correcting a guest's name or phone number
is also the till's, because they took them; *withdrawing* a card (`blocked` / `lost`) stays an
admin's act, and that guard lives inside the PATCH handler rather than on the route, which is why
there is a matrix row for it.

### Withdrawn names

Two club role names were withdrawn in `20261024000000_club_role_till.sql`. `writer` became
**`till`** — it described the card-writing hardware, not a person, and nobody on a floor has ever
been called one. `distributor` was dropped from the club world altogether: it granted exactly one
power, topping up, which is the till's whole job, so it was a second name for the same role — and
the same word means something unrelated at the door (*sends WhatsApp tickets*), so one word named
two different jobs across the two worlds. It remains a real **event** role; only its club meaning
went. Anyone who held it at a club was migrated to `till`.

Nothing needs a re-login: the JWT carries only the user id and `requireAuth` reloads the account on
every request (30s cache), so the renamed grant is honoured on the next call. A grant still reading
`writer` or `distributor` — restored from a backup, or inserted by hand — grants **nothing** rather
than quietly continuing to work, which `club-access.check.mjs` asserts for both names.

The split is the control: **no single account can both put value on a card and spend it.** A waiter
cannot bill their own round; a biller cannot serve one. `backend/test/club-access.check.mjs` asserts
every cell of that table in both the backend and the UI helpers, so the two cannot drift and offer a
button the server refuses — and it asserts the wall between the two worlds in both directions.

Going past a card's balance is never a waiter's or biller's decision alone. The server honours
`force` only for an **admin of that club**, and only up to the club's overdraft limit (default `0`,
meaning the order is simply refused). Every forced order and bill is logged at `warn` and raises an
admin alert.

## What the floor sees

`/club` — a tile per table, 2 or 4 seats as standard (any size from 1 to 50 can be made on the night for a bigger party), coloured by state:

- grey — nobody on the table
- green — cards on the table, nothing outstanding
- amber — items served but not billed, or a balance below the warning level
- red — more has been served than a card holds

A tile reports the **worst** card on the table, not an average: one guest over their balance is the
thing that needs attention, and hiding it behind three healthy cards is the kind of quiet that costs
money. Under the table's combined spendable figure it lists the first three guests with their own
balances, then `+N more`, and the standing count.

Where a tap goes depends on how many cards are on the table, because the question being asked is
different:

- **one card** — opens that guest's card sheet directly: **Items**, **Top up**, **Bill**, **History**,
  filtered to the tabs that person may use.
- **several** — opens the **table sheet**: everyone on it (seated first, then the standing ones under
  a divider), tapping through to any one card, *Seat another card* for an admin or till, and *Bill
  the table* for a biller.

Scanning a card always goes straight to that card, whichever table it is on.

### The guest list

**Club → Set up → Guests** is the other question a club gets asked: not "what is happening at table
12" but "where is this guest, which card is theirs, and what is on it". One row per card the club has
ever issued — name, phone, card code, table, standing, and their own four numbers — searchable by any
of them, with whoever is still in the room at the top.

The name and number are taken **at the counter, when the card is seated**, because that is the only
moment anybody actually knows them: the card is in your hand and the guest is in front of you. Both
stay optional — a queue at the door is not the time to insist — and the list is where a missed one
gets filled in later. Because it carries every guest's phone number it is **not** shown to a waiter:
they work from the table in front of them and have no use for the room's phone book.

### The till

Someone whose only club job is topping up gets a different screen entirely, because they do not work
a floor — they stand at a counter. `/club` gives them **scan → amount → confirm**, plus their own
running total and recent top-ups so they can reconcile their cash at the end of the night without
asking for a report. No floor plan, and no poll for one.

Anyone who can also serve or bill gets the floor, because they need to see the tables.

### The low-balance notification

This is the requirement about a card that cannot cover what a waiter is serving, and it fires in
three places:

1. **In the composer, before anything is served.** The running total is compared with `available` as
   the waiter taps items; going over shows the exact shortfall inline.
2. **On submit.** The server refuses with `insufficient` and returns `shortfallMinor`, so the waiter
   is told "card is short by ₹450 — it needs a top-up" rather than a generic failure.
3. **To the club's admins, live.** `CLUB_INSUFFICIENT`, `CLUB_OVER_LIMIT` and `CLUB_LOW_BALANCE`
   ride the admin SSE stream (`/api/alerts/stream`) and appear as a toast naming the table, the
   staff member and the amount. The stream filters club alerts by club and ticket alerts by event,
   so neither world's admins see the other's noise.

The low-balance threshold is per club (**Club → Set up → Settings**, default ₹500; `0` turns it off).

## Setting up a club

A demo floor and menu, for showing the app or trying the balance rules on something that looks like a
real venue:

```bash
node backend/scripts/seed-club-demo.mjs --dry       # show what it would do
node backend/scripts/seed-club-demo.mjs "DAN TEST"  # by name, or by club id, or omit if there is one club
```

Four zones (main floor, terrace, VIP booths, bar counter) and a menu of ~58 items in real categories.
It is **idempotent and additive only**: an existing menu item is skipped by name, each zone is topped
up to its target rather than re-seeded, and no card, order, bill or ledger row is ever touched. That
matters because it points at the same database as the live app.


**Club → Set up** (`/club/manage`) — a club admin's own screen, not a tab inside event Administration.

1. **Clubs** — a master admin creates the club (name, venue).
2. **Tables** → *Lay out the floor* asks how many tables of each size and creates them as `T1`,
   `T2`, … Running it again adds to the floor rather than colliding with what is there. ~50 tables
   is the expected scale.
3. **Assign card** on each row — scan the physical card and its QR code is registered to that table.
   One card per table is enforced by a unique index; moving a card asks for confirmation first.
4. **Menu** — items, categories and prices. Waiters order from this, and the **server charges the
   menu's own price**, never a price sent by the client, so a stale menu on a phone cannot
   undercharge. Off-menu lines can be switched off entirely in Settings.
5. **Settings** — currency, the low-balance warning, the overdraft allowance, off-menu lines.

Repricing an item only affects orders placed afterwards: `club_order_items` stores the price that was
actually charged, so an old bill keeps the price the guest was quoted.

### Staff

Each world manages its own people:

- **Admin → Users** lists event staff and edits event roles only.
- **Club → Set up → Staff** lists the club's staff and edits club roles only.

It is the same screen with a `world` prop. Accounts are shared, but nobody has to read past roles
that have nothing to do with them, and **saving one side never touches the other** — the request
omits the other world's key rather than sending an empty list, which the API would read as "remove
everything". `backend/test/club-users.e2e.mjs` asserts that in both directions.

## Route security

Every route under `/api/clubs` sits behind `requireAuth`, a UUID check on `:clubId`, and one gate:

| Gate | Routes | Who |
| --- | --- | --- |
| `canView` | `overview` `menu` `card` `cards/:id/history` `orders` | any club role |
| `canTopUp` | `topup` | `till` · club `admin` |
| `canSeeTill` | `topups` | `till` · club `admin` · `viewer` |
| `canSeeGuests` | `guests` | `till` · `biller` · club `admin` · `viewer` — **not** `waiter` |
| `canOrder` | `orders` (POST) `orders/:id/void` | `waiter` · club `admin` |
| `canBill` | `bill` · `tables/:id/bill` | `biller` · club `admin` |
| `canSeat` | `tables/:id/card` · `cards/:id/unseat` · `cards/:id` (PATCH) | `till` · club `admin` |
| `canAudit` | **GET only**: `tables` `settings` `report` `sessions` `sessions/:id/report` exports | club `admin` · `viewer` |
| `isAdmin` | every remaining write: table/menu writes, settings PATCH, nights, `close`, `adjust`, blocking a card | club `admin` |
| `requireMaster` | `POST /api/clubs` `DELETE /api/clubs/:id` | master only |

`canAudit` is deliberately on **GET routes only**. It was tempting to give `viewer` the whole
set-up screen and rely on the UI to hide the buttons; a read-only role whose server-side gate is the
same as an admin's is not read-only, it is an admin with a polite interface. Several reads that were
`isAdmin` moved here, and nothing that writes did — `mayForce`, which lets an overdraft through,
stays admin-only and is not reachable from any of them.

Each gate asks "do you hold this role **at this club**", never "somewhere". `/api/users` and
`/api/logs` are open to anyone who administers an event *or* a club, and then filter their results
by what that person actually runs.

`backend/test/club-authz.e2e.mjs` proves it rather than asserting it: it creates ten accounts
(master, event admin, scanner, club admin, till, waiter, biller, **viewer**, **a second club's
admin**, and someone with no roles) and hits every club route with every one of them — 403 where it
should be, not-403 where it should not, and 401 with no token at all. Two cases get their own test
because they are the ones that break silently: an **event admin** must be refused everything at a
club, and the admin of **another club** must be refused everything at this one.

One row in that matrix is the same route twice with different bodies: `PATCH /cards/:id` with
`{guestName}` must pass for a till and with `{status}` must not. That guard lives *inside* the
handler, which is precisely the kind of thing a route-level matrix would otherwise wave through.

It also tests what a status-code matrix cannot — whether an allowed call leaks another club's data
through a guessed id. Club B is given a card, a table, a menu item and a top-up, and club A's admin
aims every per-object route at them; the response must contain none of it. That test found two real
holes:

- `DELETE /tables/:tableId` read `club_cards` by table id alone and quoted the card's code in its
  refusal, so a guessed table id revealed another club's card. Now scoped to the club.
- **The idempotency path.** Every money function looks a `request_id` up to return the first result
  instead of charging twice, and that lookup matched on `request_id` across the whole table — so
  presenting another club's request id handed back that club's card. A UUID is not guessable, so it
  was not a practical way in, but it was a real hole in the wall between clubs.
  `20261021000000_club_scope_idempotency.sql` adds `AND club_id = p_club` to all five.

## Card lifecycle

A card row is the physical plastic. `status` decides what may be done with it:

| status | top up | serve | assign to a table | bill | correct |
| --- | --- | --- | --- | --- | --- |
| `active` | yes | yes | yes | yes | yes |
| `blocked` / `lost` | no | no | no | **yes** | **yes** |
| `closed` | no | no | **reopens it** | no | no |

Billing and correcting stay open on `blocked`/`lost` because the drinks were already drunk —
withdrawing the plastic must not make the tab unsettleable. Everything is shut on `closed`: that tab
is settled and its unused balance cleared, and letting money onto it would hand the next guest a balance they did not
pay for.

**Closing a tab frees the card.** Scanning a closed card onto a table reopens it and resets the tab to
zero (`loaded`/`billed`/`held`, a fresh `opened_at`, guest details cleared). That is safe because
closing already refuses unless the balance and the lien are both zero, so there is nothing to lose,
and `club_ledger` keeps every movement keyed by `card_id`.

> Known limitation: a reused card's ledger therefore spans several guests across nights. The night is
> now separated out (see below), but the *guest* is not — a row per guest tab is still outstanding.

A **top-up is capped** by `max_balance_minor` in the club's settings (0 = no limit). It is there to
catch a zero too many at the till, not to cap big spenders: the refusal tells the till the cap and
how much the card can still take.

A **table out of service** (`active = false`) is hidden from the floor, left out of the seat and
occupancy totals, and cannot be seated.

## The trading night

A club's figures used to be all-time, and the floor's headline figure was worse than that: it summed
each open card's lifetime totals, so it **fell as tabs were closed** — the number went down as the
night went well. Fixing that needs a trading day, and a club does not have one for free:

- **A club's night crosses midnight.** A night that opens 21:00 Friday and ends 04:00 Saturday is one
  night, and Friday's. A calendar date gets this wrong every single night.
- **The venue is in one timezone and the server is in UTC.**

So a club carries `timezone` (IANA, default `Asia/Kolkata`) and `day_cutover_hour` (default `6`), and
the **business date** of any moment is the venue's local date shifted back by the cutover. At 06:00,
everything from Friday evening to 04:00 Saturday is dated Friday. Set the cutover to `0` to use the
calendar date instead. Both live in **Club → Set up → Nights → The trading day**.

A row in `club_sessions` is one night: a business date, an `opened_at`, and — once closed — a frozen
z-report. Every movement of money carries its `session_id`.

**A night opens itself.** The first top-up, round or bill of the evening opens it, through a
`BEFORE INSERT` trigger on `club_ledger`, `club_orders` and `club_bills`. Nothing on the floor waits
on an act of admin: a session that had to be opened by hand would mean that the one night somebody
forgot, every top-up on the floor failed. An admin may still open it early so the floor screen shows
the date before service starts.

> The trigger is why the twelve money functions were **not** edited for this. They hold `FOR UPDATE`
> on a card and are the most load-bearing code in the app; a trigger also catches every other insert
> path — the seed script, the tests, a hand fix through the REST API — which hand-edited functions
> would not.

**Only closing is manual**, because only a person can say service is over, and closing is what
freezes the z-report. Once frozen it is a snapshot, not a query: a correction made two days later
lands in whatever night is open *then* and cannot rewrite a night the manager has signed off. That
late movement opens a second session on the same business date (`seq` 2), so nothing is lost either.

Closing is refused while anything is unsettled — an unbilled round, a card still holding value — and
the refusal says exactly what is outstanding. It can be forced, because leaving value on a card for
next week is legitimate; the z-report then records what was left open.

An older night left unclosed stays open and is listed for the manager to settle. It is not
auto-closed: that would freeze a z-report nobody had looked at.

| | |
| --- | --- |
| `tonight` on the floor | loaded, billed, bills and tabs opened **in this session** — does not fall as tabs close |
| `totals` on the floor | the room *right now*: who is seated, what is on the cards, what is unbilled |
| Nights tab | the nights, the z-report for one, and per-night CSV exports |
| Report tab | the same figures for one night or for every night since the club was created |

Held-and-unbilled and open-card counts read the same whichever night is asked for, by design: a lien
belongs to whichever tab is still open, not to a date.

## Logs and reports

Every action writes to `audit_logs` with a `club_id` (not an `event_id`) and is visible in
**Admin → Logs**:

`CLUB_TOPUP` · `CLUB_ORDER` · `CLUB_ORDER_VOID` · `CLUB_BILL` · `CLUB_INSUFFICIENT` ·
`CLUB_LOW_BALANCE` · `CLUB_ADJUST` · `CLUB_CARD_ASSIGN` · `CLUB_CARD_UPDATE` · `CLUB_CARD_CLOSE` ·
`CLUB_TABLE_CREATE` · `CLUB_TABLE_UPDATE` · `CLUB_TABLE_DELETE` · `CLUB_TABLES_SEED` ·
`CLUB_MENU_CREATE` · `CLUB_MENU_UPDATE` · `CLUB_MENU_DELETE` · `CLUB_SETTINGS` · `CLUB_EXPORT` ·
`CLUB_SESSION_OPEN` · `CLUB_SESSION_CLOSE` · `CLUB_CREATE` · `CLUB_UPDATE` · `CLUB_DELETE` ·
`MIRROR_ERROR` · `CLUB_TABLE_QR_ROTATE`

The auction logs its own, so a disputed lot can be reconstructed from the log alone:

`AUCTION_CREATE` · `AUCTION_UPDATE` · `AUCTION_LOT_ADD` · `AUCTION_LOT_UPDATE` ·
`AUCTION_LOT_DELETE` · `AUCTION_LOT_OPEN` · `AUCTION_LOT_CLOSE` · `AUCTION_BID` ·
`AUCTION_BID_RETRACT` · `AUCTION_SETTLE`

A club admin sees their clubs' rows, an event admin their events' rows, and a master everything.

On top of that, `club_ledger` is an append-only record of every movement of money with the balance
after it and who did it. The **Report** tab totals the takings by waiter, by biller, by top-up method
and by item, and exports the ledger and the bills as CSV.

> **Pick the scope.** The Report tab covers every night by default and takes a night from the picker;
> the CSVs follow whatever is picked and carry the night on every row. For one night's sign-off use
> the z-report in the **Nights** tab, which is the frozen figure.

Three things are deliberately awkward rather than impossible, because they move money without a sale:

- **Correcting a balance** (`CLUB_ADJUST`) requires a club admin *and* a typed reason, logged at `warn`.
- **Closing an overdrawn card** is refused outright. Zeroing it would write the shortfall off with
  nothing in the ledger saying who absorbed it, so the correction has to be recorded first.
- **Deleting a club** is refused while any card still holds money.

## The silent auction

A lot goes up on a screen in the room. A guest scans the QR on their table, scans their own club
card, and bids from their phone. The bids and the countdown appear on the screen as they land.
Staff build the queue, decide each lot's window, and open and close it.

### Auction money never touches a card

This is the rule the whole design hangs from. A bid places **no lien**. Winning a lot does **not**
bill the bar tab. `club_cards` is never written by any auction code path, and
`backend/test/club-auction.e2e.mjs` asserts it directly — every card's balance is captured before a
bid is placed and compared, field for field, afterwards.

Two things follow from it:

- **Scanning a card is enough to bid**, with no PIN and no OTP. There is no path from somebody
  else's card code to their prepaid money, so the worst a misused code can do is push a price up —
  which is what the retraction path below is for. A second factor would have been a queue at the
  table for a risk that was closed by construction.
- **The night reconciles.** Hammer money and bar money are summed separately and never added
  together: `club_auction_report` is its own function, and the Report and z-report show it as a
  block of its own (`frontend/src/components/club/AuctionFigures.jsx`) with a line saying so.

A won lot creates a row in `club_auction_settlements` with status `owed`. It is paid at the till —
admin, till or biller — and recorded there. Taking the payment through UPI or a gateway in-app is
deliberately out of scope.

### Three mitigations that cost nothing

- **The session is bound to the table QR that was scanned**, so the bidder is in the room.
- **A card may only bid while it is `active` and seated at a table.** A code photographed last
  Tuesday is not a live guest.
- **Bids are append-only, with the IP and user agent recorded.** An admin can retract one; the
  retraction is logged with a reason and the previous high bidder is properly restored, recomputed
  from the remaining bids rather than the lot simply losing its top line.

### Who runs it, and what goes on the projector

`auctioneer` is a club role that has **everything in the auction and nothing else**: build the
queue, open and close a lot, retract a bid, read the auction's figures, take the hammer price. It
cannot read the floor — not a table, not a balance, and above all not the guest list, which carries
names and phone numbers.

That separation is kept in two lists in `backend/src/lib/access.js`, not one:

| | |
| --- | --- |
| `CLUB_ROLES` | which club roles **exist** — admin, till, waiter, biller, viewer, auctioneer |
| `FLOOR_ROLES` | which of them are a **job on the floor** — everything but the auctioneer |

`canViewClub` reads `FLOOR_ROLES`. Keeping them apart is the point: appending a role to the first
list must never hand it the bar by accident. `frontend/src/lib/roles.js` mirrors both, and the
authorization matrix asserts an auctioneer is refused on **every** floor route.

**The projector signs in as an auctioneer.** The screen has to be signed in as somebody, and
signing in as an admin means leaving an admin session on a laptop in a public room all night —
where any club role, the read-only `viewer` included, is one tap from the guest list. An
auctioneer account cannot reach any of that: it gets the Auction tab, the big screen, and no
Floor tab at all. What a passer-by *could* do on that laptop is run the auction, which is why the
machine still wants to be out of reach or locked.

### The bidder's token is not a staff token

`signBidToken` signs `{ kind: 'bid', cardId, clubId, … }` with a six-hour expiry.
`requireBidder` rejects anything without `kind === 'bid'`; `requireAuth` rejects **any** token that
carries a `kind` at all, by name rather than by happening to find no user behind it. Both halves are
tested: a bidding token is refused on staff routes, and a staff token is refused on `/api/bid/*`.

The guest's rate limit is keyed **per card**, not per IP — a venue is one NAT, and an IP bucket
would let the first bidder lock the room out. The same reasoning fixed the global limiter in
`backend/src/index.js`, which would otherwise have put every guest in the building in one bucket.

### One lot at a time, and the clock

The queue is `club_auction_lots` ordered by `position`. Only one may be `live`, and that is enforced
by the database, not by the app:

```sql
CREATE UNIQUE INDEX club_auction_live_lot ON club_auction_lots (auction_id) WHERE status = 'live';
```

`club_auction_lot_open` sets `closes_at = now() + seconds` (clamped to 10s–86400s). The admin's
picker offers one tap from a minute up to **an hour**, which covers a lot run over dinner as well
as a quick one between sets; anything else in that range can be sent straight to the route. The lock order
is **always the auction row first, then the lot** — the same order in every function, which is what
keeps two of them from deadlocking and what serialises bidder-number allocation for free. Two phones
bidding the same amount in the same second is a tested case: exactly one wins, the other is told
`too_low` and handed the next valid figure.

**Anti-snipe.** A bid inside the last `snipe_seconds` (default 30) pushes `closes_at` out to
`now() + snipe_seconds` and flags `extended`. Without it the lot goes to whoever has the best signal
rather than to the highest bidder.

A lot actually ends when the screen says it does because `club_auction_sweep()` closes expired lots
**in the database**, called every two seconds by `startAuctionClock`. The close happens once even
with two containers running.

### Realtime, and what the screen may show

SSE from our own backend (`auctionBus` in `backend/src/lib/live.js`), not Supabase Realtime — the
backend stays the only thing that reads the database, so there is no RLS hole to get wrong.

**The stream carries events, not ticks.** Each browser runs its own countdown from `closesAt` plus a
server-time offset taken at connect, so a phone with a fast clock does not show a lot as closed
while the room is still bidding. Pushing one tick a second to every phone in the venue is the only
part of this that would not have scaled, and it buys nothing.

What the screen and the guest page may show: **a first name and an initial** — "Rohit S." — or
"Bidder 12" where a card has no name. What they may **never** show:

- **the card code**, which is the only credential needed to bid;
- **a phone number**, which is not in the payload at all.

The admin's bid list obeys the same rule. The CSV export (`GET …/auction/export/bids`, `canAudit`)
*does* carry the card code: it is the investigation tool for a disputed bid, and it is behind a
login and an audit line.

### The table's QR

`club_tables.bid_token` is 32 hex characters, unique, defaulted and backfilled by the migration. It
encodes `/bid/<token>`, which is a **public route outside `ProtectedRoute` and outside `<Layout>`**.
`/bid/` is on the PWA's `navigateFallbackDenylist`: the shell is cached with `registerType: 'prompt'`
and a passer-by who never taps Reload would otherwise be pinned to a stale version on the one page
that has to be right about a live price.

The print sheet is Set-up → Tables → **Table QR codes**. It is **admin-only on both sides** and is
not part of `GET /tables`, which a read-only viewer may call — the token is half of what gets a
phone onto the bidding page. Each sticker can be rotated from the same sheet, because a sticker
gets photographed and posted; rotating is logged at `warn` and kills every copy already printed.
The encoder (`qrcode`) is lazy-loaded, and a CSV of table → URL is there for a venue that would
rather hand a printer a spreadsheet.

## Surviving the loss of the app

Everything the club knows lives in one managed Postgres. If it goes - paused by the host, an outage,
a lost account - nobody can even *read* tonight's takings, and the floor has no answer to "what does
this card have on it". Two things exist against that, and it is worth being precise about what each
one does and does not cover.

### The off-site mirror

Every movement of money is appended to a Google Sheet the owner can open on a phone with no app, no
login to this system and no database. It covers the two failure modes that actually bite: **the app
or the database being unreachable**, and **losing the hosting account**.

It is written as a **transactional outbox**, not as a call from a route. A trigger on `club_ledger`
and `club_orders` writes the mirror row in the *same transaction* as the money, so a movement cannot
be missed because an RPC was called from somewhere else, because a new route forgot to call the
mirror, or because the server died mid-request. A separate worker
(`backend/src/lib/mirror.js`, started with the server) claims batches and ships them.

That separation is the point: **the floor never waits on Google.** A top-up in front of a guest cannot
be slower, or fail, because a spreadsheet API in another continent is having a bad minute. An outage
abroad becomes a rising `pending` count on the Set-up screen instead of a failed sale.

Three details worth knowing:

- **The payload is denormalised at trigger time.** The card code, the guest's name and the table
  label are copied in as they were at the moment of the movement. An append-only log is only worth
  keeping if a row still means what it meant - a card reassigned to the next guest must not silently
  rewrite last night's lines.
- **A clubbed bill mirrors once per card**, with what actually came off that card, because that is
  what `club_ledger` records. One row for the table would be a sheet that cannot answer "what did
  Rohit pay".
- **Phone numbers are never written to it.** Not by a flag that could be flipped, but by the payload
  not carrying them at all. A spreadsheet is shared by link far more casually than a database is, and
  a venue's phone book leaking is a different order of problem from its takings being readable.

Claiming uses `FOR UPDATE SKIP LOCKED` and holds a row for a minute, so two containers never ship the
same row and a worker that dies does not strand one. Failures back off, doubling to an hour's cap. A
crash between a successful append and the ack duplicates one batch in the sheet - which is the right
way round for an append-only log, where a repeated line is noticed and a missing one is not.

Switching it on is six lines of `backend/.env.example` and a sheet shared with the service account as
an editor. **Until then the outbox still fills**, so turning it on later ships the whole history; and
`GET /api/clubs/:id/mirror` (behind `canAudit`) plus the **Off-site copy** panel under Set-up →
Settings report whether it is keeping up, because a mirror nobody can see the health of is one that
silently stopped three weeks ago and is discovered on the one night it was needed.

### What the mirror is not

**It is not a backup.** A sheet is not transactional, a balance cannot be restored from it, and a bad
migration or a wrong `DELETE` will be faithfully copied across. Recovering from *bad data* needs a
real `pg_dump`, which is advice in `DEPLOYMENT.md` and not yet a script or a tested restore. That gap
is known and deliberate - the mirror was the priority because it covers losing the *host*, which is
the likelier accident - but it is the one remaining hole, and a restore nobody has rehearsed is not a
restore.

## Files

| | |
| --- | --- |
| `supabase/migrations/20261019000000_club_tables.sql` | the floor: schema and the money functions |
| `supabase/migrations/20261020000000_split_clubs.sql` | splits clubs off events, carrying data across |
| `supabase/migrations/20261022000000_club_card_lifecycle.sql` | card reuse, status enforcement, the balance cap |
| `supabase/migrations/20261023000000_club_sessions.sql` | the trading night: timezone, cutover, sessions, z-report |
| `supabase/migrations/20261024000000_club_role_till.sql` | `writer` → `till`; drops `distributor` as a club role |
| `supabase/migrations/20261025000000_club_table_cards.sql` | a card per guest, clubbed billing, the guest list, the `viewer` role |
| `supabase/migrations/20261026000000_club_mirror.sql` | the mirror outbox, its triggers, and claim / ack / fail / status |
| `backend/src/lib/google.js` | service-account auth and the three Sheets calls, with no new dependency |
| `backend/src/lib/mirror.js` | the worker: claim a batch, fill in the items, append, ack or back off |
| `supabase/migrations/20261027000000_club_auction.sql` | the silent auction: lots, bids, settlements, the bidding functions |
| `backend/src/lib/auction.js` | the auction's outcome map, the bidder label, and the clock that closes a lot |
| `backend/src/routes/auction.js` | the staff half: the queue, the stream, settlements, the table QR sheet |
| `backend/src/routes/bid.js` | the guest half at `/api/bid` — a table QR and a card, and nothing else |
| `backend/scripts/seed-club-demo.mjs` | a demo floor and menu for a club — idempotent, additive only |
| `backend/src/routes/clubs.js` | the clubs themselves: `/api/clubs` |
| `backend/src/routes/club.js` | one club's floor: `/api/clubs/:clubId/*` |
| `backend/src/lib/club.js` | money parsing, the RPC calls, audit and alerts |
| `backend/src/lib/access.js` | both worlds' permissions, side by side |
| `frontend/src/views/ClubView.jsx` | the floor |
| `frontend/src/views/ClubManageView.jsx` | club set-up |
| `frontend/src/components/club/` | the card sheet, order composer, card scanner, club picker, till |
| `frontend/src/components/club/TopUpTill.jsx` | the till's screen: scan, amount, done |
| `frontend/src/components/club/TableSheet.jsx` | a table as a group: who is on it, and the split bill |
| `frontend/src/components/club/GuestsPanel.jsx` | the guest list: one row per card, searchable |
| `frontend/src/lib/scanFormats.js` | what each camera may read: QR on the floor, QR + 1D at the gate |
| `frontend/src/components/WorkspaceSwitcher.jsx` | the Events / Club switch |
| `frontend/src/contexts/ClubsProvider.jsx` | the club list, mirroring `EventsProvider` |
| `frontend/src/lib/money.js` | minor-unit parsing and formatting |
| `frontend/src/hooks/useRequestId.js` | one idempotency key per intent, held across retries |
| `frontend/src/components/club/NightPanel.jsx` | the trading day, the nights and the z-report |
| `frontend/src/components/club/AuctionPanel.jsx` | running the auction: the queue, the live lot, the bids, the money |
| `frontend/src/components/club/AuctionFigures.jsx` | the auction's block in the Report and the z-report, kept apart from the bar |
| `frontend/src/components/club/TableQrSheet.jsx` | the printable stickers, and rotating one that has been shared |
| `frontend/src/views/AuctionScreenView.jsx` | the screen in the room: the lot, the clock, the live feed |
| `frontend/src/views/BidView.jsx` | the guest's phone, reached from the table QR |
| `frontend/src/lib/bid.js` | the guest's own client — deliberately not `lib/api.js`, which holds the staff token |
| `frontend/src/lib/night.js` | formatting a business date without dragging the browser's timezone in |
| `frontend/test/fixtures.mjs` | a whole club in memory: what the screenshot and audit tools run against |
| `frontend/test/screens.mjs` | every club screen, and the taps that reach it — shared by both tools |
| `frontend/test/mobile-audit.mjs` | measures each screen at phone widths and names what does not fit |
| `frontend/test/mobile-shots.mjs` | photographs each screen at phone width |

```bash
cd backend
npm run lint        # the backend had no linter; an unused import is usually a half-applied edit
npm test            # money arithmetic + the role split. No database, safe anywhere
npm run test:db     # the money functions and the trading night, against the database (reads backend/.env)
npm run test:api    # staff separation, the authorization matrix, alert delivery — needs the server up
npm run test:all    # all of it
```

`test:db` is the one that matters most: the balance rules live in `plpgsql`, where neither linting nor
the unit checks can see a bad column reference. It does a full night inside a throwaway club — lay
out the floor, assign a card, top up, serve, cancel, bill, correct, close, then **reuse the card** —
asserts the lien at every step, retries each money call with the same `requestId` to prove nothing is
charged twice, checks the status rules and the balance cap, and finishes by checking the ledger nets
to zero. Then it deletes the club.

It also carries one regression guard worth naming, because it is the failure the multi-card change
would otherwise have shipped silently. The old `club_overview` joined cards onto tables and then
counted the joined rows, so the moment a table held three cards the floor reported **three tables and
three times the seats** — wrong in a way that grows all night. The test seats three cards on one
2-seat table and asserts `totals.tables` is still seven and `totals.occupied` is one. Tables and cards
are now aggregated from separate CTEs: anything about the room comes from one, anything about money
from the other.

## Checking the club on a phone

The floor is worked on a phone held in one hand in a dark room, so the phone layout is not a
courtesy — it is the layout. Two tools check it, both driven by a real browser:

```bash
cd frontend
npm run dev                  # they need the Vite server, and nothing else
npm run audit:mobile         # every club screen at 320, 360, 390 and 440 — exits non-zero on a fault
npm run shots                # the same screens as PNGs, 390x844, in frontend/test/shots (gitignored)

npm run audit:mobile -- floor card-bill      # just those
npm run shots -- --width=360 --theme=light   # a narrower phone, light theme
npm run shots -- --out=test/shots/before     # somewhere to diff against after a change
```

Neither needs the database or a service-role key. The API is stubbed from `test/fixtures.mjs`, which
holds one club built to be awkward on purpose: a table label somebody typed as a sentence, a cocktail
with a longer name, six-figure sums, a guest called "Mr & Mrs Vishwakarma (anniversary)", and a
**four-seat table carrying six cards, two of them standing and one of those over its balance** — six
amount boxes beside six names of real length is the densest money screen in the app, and a one-card
fixture hid all of it. Real data
is mostly short and mostly fits; a screenshot of it changes every night, so a regression and a busy
Saturday look identical in a diff. Fixed, hostile data does not have either problem — and nothing can
be written to a real club by accident.

`audit:mobile` reports four things, measured rather than read off the stylesheet:

| | |
| --- | --- |
| **page scrolls sideways** | `documentElement` is wider than the viewport. Always a bug on a phone |
| **clipped** | something sits past the right edge with no scroller reaching it — content a finger cannot get to |
| **overlap** | two pieces of text sharing pixels, which is how a grid row that was given too little width shows up |
| **small target** | an interactive element under 44×44, counting the `<label>` when that is what gets tapped |

Measuring, not reading, because reading the CSS got it wrong three times running here: controls that
looked merely scrollable were entirely off-screen; a card sheet that looked like a `min-width`
problem turned out to be the *header* overflowing two levels up; and a "fix" for the floor's KPI
cards read correctly and still overlapped at 440px. The browser is the only authority on what a phone
shows, so the browser is the one asked.

`club-sessions.e2e.mjs` tests one claim: that "tonight" now means tonight. The assertion that earns
the file is **closing a tab does not change tonight's takings** — the exact way the old figure lied.
It also checks the cutover arithmetic against a date computed independently in the test (asking the
code under test what the answer is would prove nothing), that reading the floor never opens a night
as a side effect, that a frozen z-report does not follow a later correction, and that a backdated row
is filed under the night it actually happened on.

`club-alerts.e2e.mjs` earns its place for a different reason: it subscribes real admins to the real
SSE stream and asserts **who receives what**. The authorization matrix proved every route returned
the right status while club alerts were in fact reaching nobody but masters, because the emitter
dropped the `clubId` the filter needed. A status-code test cannot see that; this one does.
