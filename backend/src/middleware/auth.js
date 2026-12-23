import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { getUserById, toPublic } from '../lib/users.js';
import { wrap } from '../lib/http.js';
import { isMaster, hasRoleAnywhere, hasEventRole, canScanEvent, canAdminEvent } from '../lib/access.js';

const ALLOWED_WHILE_TEMP = ['/api/auth/me', '/api/auth/change-password', '/api/logs/client'];

export const signToken = (user) =>
  jwt.sign({ id: user.id }, config.jwtSecret, { expiresIn: config.jwtExpiresIn });

// ── Guests ─────────────────────────────────────────────────────────────────
// A bidder at the silent auction is the only non-staff this server ever issues a token to. It is
// signed with the same secret but carries `kind: 'bid'` and NO user id, because there is no
// app_users row behind it - just a club card that was scanned at a table.
//
// The two kinds are kept apart by an explicit check in BOTH directions, below and in requireAuth.
// Relying on "a bid token has no id, so getUserById(undefined) returns null" would work today and
// would stop working the first time somebody adds a field; a token that says what it is for cannot
// drift into being accepted somewhere else.
export const signBidToken = (claims) =>
  jwt.sign({ ...claims, kind: 'bid' }, config.jwtSecret, { expiresIn: '6h' });

export const requireBidder = (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: 'Scan your card to bid' });
  let d;
  try { d = jwt.verify(header.slice(7), config.jwtSecret, { algorithms: ['HS256'] }); } catch {
    return res.status(401).json({ error: 'That bidding session has expired. Scan your card again.' });
  }
  if (d.kind !== 'bid' || !d.cardId || !d.clubId) {
    return res.status(401).json({ error: 'That bidding session has expired. Scan your card again.' });
  }
  req.bidder = { cardId: d.cardId, clubId: d.clubId, tableId: d.tableId, auctionId: d.auctionId, openedAt: d.openedAt || null };
  next();
};

// Verifies the JWT, then loads the *current* user (cached) so role changes,
// event membership changes and deletions take effect immediately.
export const requireAuth = wrap(async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: No token provided' });
  }
  let decoded;
  try {
    decoded = jwt.verify(header.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
  }
  // A guest's bidding token is signed with the same secret, so it must be refused here by name
  // rather than by happening to have no user behind it. See signBidToken above.
  if (decoded.kind) return res.status(401).json({ error: 'Unauthorized: not a staff token' });
  const user = await getUserById(decoded.id);
  if (!user) return res.status(401).json({ error: 'Unauthorized: Account no longer exists' });
  req.user = toPublic(user);
  // a temporary password must be replaced before anything else works
  if (req.user.mustChangePassword && !ALLOWED_WHILE_TEMP.includes(`${req.baseUrl}${req.path}`)) {
    return res.status(403).json({ error: 'Choose a new password first', code: 'PASSWORD_CHANGE_REQUIRED' });
  }
  next();
});

// Gates that are not about one particular event: allowed when the user holds ANY of the roles on some event (or globally).
export const requireRole = (...roles) => (req, res, next) => {
  if (!hasRoleAnywhere(req.user, ...roles)) {
    return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
  }
  next();
};

export const requireMaster = (req, res, next) => {
  if (!isMaster(req.user)) return res.status(403).json({ error: 'Forbidden: master admin only' });
  next();
};

// Per-event gate: the event id is the :eventId (or :id) URL parameter.
export const requireEventRole = (...roles) => (req, res, next) => {
  const eventId = req.params.eventId || req.params.id;
  if (!hasEventRole(req.user, eventId, ...roles)) {
    return res.status(403).json({ error: 'Forbidden: you do not have access to this event' });
  }
  next();
};

// Scanning an event needs the scanner or admin role on that event.
export const canAccessEvent = (user, eventId) => canScanEvent(user, eventId);
export { canAdminEvent };
