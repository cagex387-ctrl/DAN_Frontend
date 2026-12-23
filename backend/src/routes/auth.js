import express from 'express';
import bcrypt from 'bcryptjs';
import { signToken, requireAuth } from '../middleware/auth.js';
import { getUserByUsername, toPublic, invalidate } from '../lib/users.js';
import { wrap, HttpError } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { supabase } from '../lib/supabase.js';

// Dedicated scanners get their event (name, venue, logo) with the session so the UI can brand itself instantly.
async function withEvent(pub) {
  if (!pub.assignedEventId) return pub;
  const { data } = await supabase.from('events').select('id, name, venue, date, logo_url').eq('id', pub.assignedEventId).maybeSingle();
  return { ...pub, assignedEvent: data || null };
}

const router = express.Router();

// Compared against when the username doesn't exist, so timing doesn't reveal valid usernames.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

// POST /api/auth/login
router.post('/login', wrap(async (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  const user = await getUserByUsername(username);
  const ok = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
  if (!user || !ok) {
    audit('LOGIN_FAIL', { level: 'warn', req, message: `Failed login for "${username.slice(0, 50)}"` });
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const pub = toPublic(user);
  audit('LOGIN_OK', { req, user: pub, message: `${pub.username} signed in` });
  return res.json({ token: signToken(user), user: await withEvent(pub) });
}));

// POST /api/auth/change-password { currentPassword, newPassword } - any signed-in user; clears the "temporary password" flag
router.post('/change-password', requireAuth, wrap(async (req, res) => {
  const current = String(req.body?.currentPassword ?? '');
  const next = String(req.body?.newPassword ?? '');
  if (next.length < 8 || next.length > 72) throw new HttpError(400, 'The new password must be 8 to 72 characters');
  if (next === current) throw new HttpError(400, 'Choose a password different from the current one');
  const { data: row, error } = await supabase.from('app_users').select('password_hash').eq('id', req.user.id).maybeSingle();
  if (error) throw error;
  if (!row || !(await bcrypt.compare(current, row.password_hash))) {
    audit('PASSWORD_CHANGE_FAIL', { level: 'warn', req, message: `${req.user.username} gave a wrong current password` });
    throw new HttpError(400, 'The current password is not correct');
  }
  const { error: upErr } = await supabase.from('app_users').update({ password_hash: await bcrypt.hash(next, 10), must_change_password: false }).eq('id', req.user.id);
  if (upErr) throw upErr;
  invalidate(req.user.id);
  audit('PASSWORD_CHANGED', { req, message: `${req.user.username} changed their password` });
  const fresh = await getUserByUsername(req.user.username);
  res.json({ success: true, user: await withEvent(toPublic(fresh)) });
}));

// GET /api/auth/me
router.get('/me', requireAuth, wrap(async (req, res) => res.json({ user: await withEvent(req.user) })));

export default router;
