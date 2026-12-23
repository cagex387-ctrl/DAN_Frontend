import bcrypt from 'bcryptjs';
import { supabase } from './supabase.js';
import { config } from '../config.js';
import { ROLES, GLOBAL_ROLES, CLUB_ROLES, summaryRoles, primaryRole, hasRoleAnywhere } from './access.js';

export { ROLES, GLOBAL_ROLES, CLUB_ROLES, primaryRole };

const COLS = 'id, username, password_hash, role, roles, global_roles, is_master, must_change_password, display_name, assigned_event_id, event_members(event_id, role), club_members(club_id, role)';
export const PUBLIC_COLS = 'id, username, role, roles, global_roles, is_master, must_change_password, display_name, assigned_event_id, created_at, event_members(event_id, role), club_members(club_id, role)';

/** Public shape sent to the browser and used as req.user. */
export const toPublic = (u) => {
  const memberships = (u.event_members || []).map((m) => ({ eventId: m.event_id, role: m.role }));
  const clubMemberships = (u.club_members || []).map((m) => ({ clubId: m.club_id, role: m.role }));
  const globalRoles = GLOBAL_ROLES.filter((r) => (u.global_roles || []).includes(r));
  const roles = summaryRoles(u.is_master, globalRoles, memberships, clubMemberships);
  // a user tied to exactly one event (and nothing global) is a "dedicated" gate: the UI brands itself with that event
  const eventIds = [...new Set(memberships.map((m) => m.eventId))];
  const soleEventId = !u.is_master && !globalRoles.length && eventIds.length === 1 ? eventIds[0] : null;
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    isMaster: !!u.is_master,
    mustChangePassword: !!u.must_change_password,
    globalRoles,
    memberships,
    clubMemberships,
    roles,
    role: primaryRole(roles),
    assignedEventId: soleEventId,
  };
};

/** Does this user (raw row or public) hold `role` anywhere? Kept for older call sites. */
export const hasRole = (user, ...wanted) => hasRoleAnywhere(user.memberships ? user : toPublic(user), ...wanted);

/** Columns to write so the legacy `role` / `roles` display summary stays consistent. */
export const legacyColumns = ({ isMaster, globalRoles, memberships, clubMemberships }) => {
  const roles = summaryRoles(isMaster, globalRoles, memberships, clubMemberships);
  return { role: primaryRole(roles), roles };
};

// Small TTL cache so per-request auth (and the scan hot path) doesn't hit the DB.
// Every user / membership mutation calls invalidate(), so changes/revocations apply instantly.
const TTL_MS = 30_000;
const cache = new Map();
export const invalidate = (id) => (id ? cache.delete(id) : cache.clear());

export async function getUserById(id) {
  const hit = cache.get(id);
  if (hit && hit.exp > Date.now()) return hit.user;
  const { data, error } = await supabase.from('app_users').select(COLS).eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) { cache.delete(id); return null; }
  cache.set(id, { user: data, exp: Date.now() + TTL_MS });
  return data;
}

export async function getUserByUsername(username) {
  const escaped = username.replace(/[%_\\]/g, '\\$&');
  const { data, error } = await supabase.from('app_users').select(COLS).ilike('username', escaped).maybeSingle();
  if (error) throw error;
  return data;
}

// Create the first master admin from env if there are no users yet.
export async function bootstrapAdmin() {
  const { count, error } = await supabase.from('app_users').select('id', { count: 'exact', head: true });
  if (error) {
    console.error('[bootstrap] Cannot read app_users — did you run supabase/migrations/20260930000000_init.sql?', error.message);
    return;
  }
  if (count > 0) return;
  if (!config.adminPassword) {
    console.warn('[bootstrap] No users exist. Set ADMIN_USERNAME / ADMIN_PASSWORD and restart to create the first admin.');
    return;
  }
  const { error: insErr } = await supabase.from('app_users').insert({
    username: config.adminUsername,
    password_hash: await bcrypt.hash(config.adminPassword, 10),
    role: 'admin',
    roles: ['admin'],
    is_master: true,
    display_name: 'Administrator',
  });
  if (insErr) console.error('[bootstrap] Failed to create admin:', insErr.message);
  else console.log(`[bootstrap] Created master admin "${config.adminUsername}"`);
}
