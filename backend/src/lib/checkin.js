import { supabase } from './supabase.js';
import { canAccessEvent } from '../middleware/auth.js';
import { isUuid, normalizeCode } from './http.js';
import { audit } from './audit.js';
import { publishTicket } from './live.js';
import { maybeFlag } from './conflicts.js';

const DAY = 86_400_000;

// Offline scans carry the phone's clock. Never trust it fully: keep it within the last 24 h and not in the future.
function clampTime(scannedAt) {
  const now = Date.now();
  const t = Date.parse(scannedAt);
  if (Number.isNaN(t)) return new Date(now).toISOString();
  return new Date(Math.min(now, Math.max(now - DAY, t))).toISOString();
}

const isNetworkError = (e) => /fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|network/i.test(String(e?.message || ''));

/** The RPC is idempotent for a given scanId, so a lost response can be retried safely. Without a scanId, never retry. */
async function callCheckin(args, retryable) {
  for (let attempt = 0; ; attempt++) {
    const res = await supabase.rpc('checkin_ticket', args);
    if (!res.error || !retryable || attempt >= 2 || !isNetworkError(res.error)) return res;
    await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
  }
}

const plural = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/**
 * Check a ticket in. The decision (ticket type rules, event-day validity, once-vs-daily entry, duplicates,
 * idempotent retries) is made atomically inside the database function checkin_ticket(), which locks the
 * ticket row, so simultaneous scans from many gates can never admit the same entry twice.
 *
 * Returns { status, outcome, body } where outcome is ok | duplicate | not_found | wrong_day | denied | invalid.
 */
export async function checkInTicket({ req, user, eventId, ticketCode, gate: gateIn, scannedAt, scanId, offline = false, force = false }) {
  if (!ticketCode || !isUuid(eventId)) {
    return { status: 400, outcome: 'invalid', body: { valid: false, reason: 'MISSING_FIELDS', message: 'ticketCode and a valid eventId are required' } };
  }
  if (!canAccessEvent(user, eventId)) {
    audit('SCAN_DENIED', { level: 'warn', req, user, eventId, ticketCode: String(ticketCode).slice(0, 100), message: 'Scanner used an event that is not assigned to them', meta: { offline } });
    return { status: 403, outcome: 'denied', body: { valid: false, reason: 'WRONG_EVENT', message: 'This gate is not assigned to that event' } };
  }
  const cleanCode = normalizeCode(ticketCode).slice(0, 100);
  if (!cleanCode) {
    return { status: 400, outcome: 'invalid', body: { valid: false, reason: 'MISSING_FIELDS', message: 'Empty ticket code' } };
  }

  const gate = String(gateIn || user.displayName || 'Unknown Gate').slice(0, 60);
  const when = offline ? clampTime(scannedAt) : new Date().toISOString();
  const tag = offline ? ' (offline scan)' : '';

  const { data: r, error } = await callCheckin({
    p_event: eventId, p_codes: [cleanCode, `*${cleanCode}*`], p_gate: gate, p_at: when,
    p_scan_id: isUuid(scanId) ? scanId : null, p_force: force,
  }, isUuid(scanId));
  if (error) throw error;

  const who = r.attendeeName || 'Attendee';
  const info = { attendeeName: r.attendeeName, ticketType: r.ticketType, ticketCode: r.ticketCode, people: r.people, perks: r.perks };

  switch (r.outcome) {
    case 'ok':
      if (!r.retry) {
        audit('SCAN_OK', {
          req, user, eventId, ticketCode: r.ticketCode,
          message: `${who} admitted (${plural(r.people)}) at ${gate}${tag}`,
          meta: { gate, ticketType: r.ticketType, people: r.people, mode: r.mode, day: r.day, offline, ...(offline && { scannedAt: when }) },
        });
      }
      if (!r.retry) publishTicket(eventId, { c: r.ticketCode, n: r.attendeeName, t: r.ticketType, day: r.day, a: r.checkedInAt, b: r.checkedInBy });
      return { status: 200, outcome: 'ok', body: { valid: true, message: 'Check-in successful', ...info, mode: r.mode, day: r.day, checkedInAt: r.checkedInAt, checkedInBy: r.checkedInBy } };

    case 'duplicate':
      // A flag must never break the scan response: log and carry on if recording it fails.
      maybeFlag({ req, user, eventId, r, gate, offline, scanId, when }).catch((e) => console.error('[flag] failed:', e.message));
      audit('SCAN_DUPLICATE', {
        level: 'warn', req, user, eventId, ticketCode: r.ticketCode,
        message: `${who} — ${r.scope === 'today' ? 'already entered today' : 'already used'} ticket scanned at ${gate}${offline ? ' (offline scan, conflict)' : ''}`,
        meta: { gate, offline, scope: r.scope, firstCheckedInAt: r.checkedInAt, firstCheckedInBy: r.checkedInBy },
      });
      return {
        status: 409, outcome: 'duplicate',
        body: { valid: false, reason: 'ALREADY_CHECKED_IN', scope: r.scope, message: r.scope === 'today' ? 'Already entered today' : 'This ticket has already been used', checkedInAt: r.checkedInAt, checkedInBy: r.checkedInBy, ...info },
      };

    case 'void':
      audit('SCAN_VOID', {
        level: 'warn', req, user, eventId, ticketCode: r.ticketCode,
        message: `${who} — cancelled / refunded ticket scanned at ${gate}${tag}`,
        meta: { gate, offline, reason: r.voidReason },
      });
      return { status: 409, outcome: 'void', body: { valid: false, reason: 'VOID', message: 'Cancelled / refunded', voidReason: r.voidReason, ...info } };

    case 'wrong_day':
      audit('SCAN_WRONG_DAY', {
        level: 'warn', req, user, eventId, ticketCode: r.ticketCode,
        message: `${who} — ticket scanned on ${r.day}, not an event day (${(r.validDays || []).join(', ')}) at ${gate}${tag}`,
        meta: { gate, offline, day: r.day, validDays: r.validDays },
      });
      return { status: 409, outcome: 'wrong_day', body: { valid: false, reason: 'WRONG_DAY', message: 'Not valid today', validDays: r.validDays, day: r.day, ...info } };

    default: // not_found
      audit('SCAN_NOT_FOUND', { level: 'warn', req, user, eventId, ticketCode: cleanCode, message: `Unknown ticket at ${gate}${tag}`, meta: { gate, offline } });
      return { status: 404, outcome: 'not_found', body: { valid: false, reason: 'NOT_FOUND', message: 'Ticket not found for this event' } };
  }
}
