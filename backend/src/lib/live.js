import { EventEmitter } from 'node:events';

// Per-event live bus. Gate phones keep an offline copy of the ticket list; these messages keep that copy in
// tight sync with the database:
//   ticket : a ticket was just admitted (by any gate) -> update that one ticket locally, instantly
//   resync : something changed that a single message can't express (ticket deleted/edited, types changed)
//            -> phones pull the incremental manifest (full = re-download everything, used after deletes)
// In-process, so it covers a single backend instance (the current deployment).
export const liveBus = new EventEmitter();
liveBus.setMaxListeners(1000);

export const publishTicket = (eventId, t) => liveBus.emit(eventId, { type: 'ticket', ...t });
const resyncHandlers = new Set();
/** Register a callback run on every resync (used to drop caches that depend on the event's tickets/rules). */
export const onResync = (fn) => resyncHandlers.add(fn);
export const publishResync = (eventId, full = false) => {
  resyncHandlers.forEach((fn) => { try { fn(eventId); } catch { /* a cache must never break a write */ } });
  liveBus.emit(eventId, { type: 'resync', full });
};

// Per-auction live bus. Keyed on the auction id, and carrying the whole lot each time rather than a
// delta, because the audience here is a big screen and twenty phones that each joined at a
// different moment - a delta would need every one of them to have seen the message before it.
//   bid      : a bid landed            -> redraw the high bid and append to the feed
//   lot      : a lot opened or closed  -> swap what is on screen
//   extended : anti-snipe pushed the close out
//
// Deliberately NOT a tick: the countdown runs in each browser from the lot's `closesAt` and a
// server-time offset taken when it connected. A message per second to every phone in the room is
// the one thing in this feature that would not scale, and it buys nothing a local clock cannot do.
export const auctionBus = new EventEmitter();
auctionBus.setMaxListeners(1000);

export const publishAuction = (auctionId, type, payload) => {
  if (auctionId) auctionBus.emit(auctionId, { type, ...payload });
};
