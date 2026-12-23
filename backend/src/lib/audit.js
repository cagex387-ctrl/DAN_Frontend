import { supabase } from './supabase.js';
import { config } from '../config.js';

/**
 * Record an event. Writes a structured JSON line to stdout (visible in any host's
 * log viewer / `docker logs`) and persists it to the audit_logs table.
 * Fire-and-forget: never blocks or fails the request.
 */
export function audit(action, { level = 'info', req, user, eventId, clubId, ticketCode, message, meta } = {}) {
  const actor = user || req?.user;
  const row = {
    level,
    action,
    actor_id: actor?.id || null,
    actor_name: actor?.displayName || actor?.username || null,
    event_id: eventId || null,
    club_id: clubId || null,
    ticket_code: ticketCode || null,
    message: message ? String(message).slice(0, 500) : null,
    meta: meta || null,
    ip: req?.ip || null,
  };
  const line = JSON.stringify({ ts: new Date().toISOString(), ...row });
  (level === 'error' ? console.error : console.log)(line);

  supabase.from('audit_logs').insert(row).then(({ error }) => {
    if (error) console.error('[audit] failed to persist log:', error.message);
  }, (e) => console.error('[audit] failed to persist log:', e.message));
}

export function startLogRetention() {
  const run = async () => {
    const cutoff = new Date(Date.now() - config.logRetentionDays * 86_400_000).toISOString();
    const { error } = await supabase.from('audit_logs').delete().lt('ts', cutoff);
    if (error) console.error('[audit] retention cleanup failed:', error.message);
  };
  run();
  setInterval(run, 24 * 3600 * 1000).unref();
}
