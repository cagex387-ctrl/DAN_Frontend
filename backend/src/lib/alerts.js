import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

// In-process bus for the ONE special admin notification: a flagged ticket (offline double admission, or the same
// ticket scanned at two different counters). Fed by lib/conflicts.js; the admin SSE stream subscribes.
// Works for a single backend instance; multi-instance would need Postgres LISTEN/NOTIFY.
export const alertBus = new EventEmitter();
alertBus.setMaxListeners(100);

export function emitFlag(conflict, message) {
  alertBus.emit('alert', { id: randomUUID(), ts: new Date().toISOString(), action: 'TICKET_FLAGGED', level: 'error', message, conflict });
}

/**
 * A club-floor notification for admins: a card that cannot cover what a waiter is serving, a tab
 * forced past its balance, or a balance that has run low. `clubId` is top level so the admin SSE
 * stream can filter it by club, the way it filters flagged tickets by event. It must stay named
 * clubId: when this read eventId instead, every club alert was silently dropped for non-masters.
 */
export function emitClubAlert(action, { clubId, level = 'warn', message, club }) {
  alertBus.emit('alert', { id: randomUUID(), ts: new Date().toISOString(), action, level, message, clubId, club });
}
