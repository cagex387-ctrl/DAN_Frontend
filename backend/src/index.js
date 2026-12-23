import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';

import { config } from './config.js';
import { bootstrapAdmin } from './lib/users.js';
import { audit, startLogRetention } from './lib/audit.js';
import { startMirror, stopMirror } from './lib/mirror.js';
import { startAuctionClock, stopAuctionClock } from './lib/auction.js';
import authRouter from './routes/auth.js';
import eventsRouter from './routes/events.js';
import ticketsRouter from './routes/tickets.js';
import whatsappRouter from './routes/whatsapp.js';
import ticketLinkRouter from './routes/ticketLink.js';
import checkinRouter from './routes/checkin.js';
import usersRouter from './routes/users.js';
import logsRouter from './routes/logs.js';
import alertsRouter from './routes/alerts.js';
import conflictsRouter from './routes/conflicts.js';
import clubsRouter from './routes/clubs.js';
import clubRouter from './routes/club.js';
import auctionRouter from './routes/auction.js';
import bidRouter from './routes/bid.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // behind Render / Fly / nginx / Caddy — needed for correct client IPs

app.use(helmet({ contentSecurityPolicy: false })); // CSP is set by the static host / nginx
// Never compress the SSE stream - compression buffers it and alerts would arrive late.
app.use(compression({ filter: (req, res) => (req.path === '/api/alerts/stream' || req.path.endsWith('/live') ? false : compression.filter(req, res)) }));

// ─── CORS ──────────────────────────────────────────────────────────────────
// Same-origin deployments need no CORS. Cross-origin frontends must be listed in FRONTEND_ORIGIN.
const LOCAL_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(cors({
  // In development, any localhost origin is allowed so `npm run dev` just works.
  origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin) || (!config.isProd && LOCAL_RE.test(origin))),
  maxAge: 86400,
}));

// A lot's photograph is the one body in this API that is legitimately larger than everything else:
// it fills a projector at the front of a room. This parser is mounted FIRST and only on that path,
// so the 300kb ceiling below still applies to every other route - raising that globally would hand
// the whole API a bigger surface for no reason. express.json skips a request whose body another
// parser has already read, so the two do not fight.
//
// These two numbers have to agree with MAX_IMAGE in src/routes/auction.js. They did not, which is
// why lot photos over ~300KB failed with a bare 413 that never reached the route's own check.
app.use('/api/clubs/:clubId/lots/:lotId/images', express.json({ limit: '1mb' }));
app.use(express.json({ limit: '300kb' })); // an event can carry a logo (80 KB) + a poster (160 KB)

// ─── Health Check (before rate limiting so monitors never get blocked) ────
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: new Date().toISOString() }));

// ─── Rate limits ───────────────────────────────────────────────────────────
const loginLimiter = rateLimit({
  // Only FAILED logins count: a venue's phones share one public IP and staff all sign in when doors open,
  // so successful logins must never use up the budget (that would lock out genuine users).
  windowMs: 15 * 60 * 1000, limit: 20, skipSuccessfulRequests: true, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many failed login attempts. Try again in a few minutes.' },
});
// Venues put many gates behind ONE public IP, so limit per signed-in user, not per IP.
const userOrIp = (req) => {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) {
    try {
      const d = jwt.verify(h.slice(7), config.jwtSecret, { algorithms: ['HS256'] });
      // A guest bidding at the auction has a token with a card behind it, not a user. Keying those
      // on `u:undefined` would put every guest in the room into ONE bucket, so the fiftieth person
      // to bid would be refused because the other forty-nine had been busy.
      if (d.kind === 'bid') return `b:${d.cardId}`;
      if (d.id) return `u:${d.id}`;
    } catch { /* fall through */ }
  }
  return ipKeyGenerator(req.ip);
};
const apiLimiter = rateLimit({
  keyGenerator: userOrIp, windowMs: 60 * 1000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'Too many requests. Slow down.' },
});

app.use('/api', apiLimiter);
app.use('/t', ticketLinkRouter);   // public ticket page + image for the WhatsApp link (unguessable token)
app.use('/api/auth/login', loginLimiter);

// ─── Routes ────────────────────────────────────────────────────────────────
app.use('/api/auth',    authRouter);
app.use('/api/events',  eventsRouter);
app.use('/api/events',  whatsappRouter);  // /api/events/:eventId/tickets/whatsapp (admins + distributors)
app.use('/api/events',  ticketsRouter);   // /api/events/:eventId/tickets/*
app.use('/api/clubs',   clubsRouter);     // the venues themselves
app.use('/api/clubs',   clubRouter);      // /api/clubs/:clubId/*  (tables, cards, orders, bills)
app.use('/api/clubs',   auctionRouter);   // /api/clubs/:clubId/auctions/* (staff side of the auction)
app.use('/api/bid',     bidRouter);       // guests bidding from their own phones - no staff login
app.use('/api/checkin', checkinRouter);
app.use('/api/users',   usersRouter);
app.use('/api/logs',    logsRouter);
app.use('/api/alerts',  alertsRouter);
app.use('/api/conflicts', conflictsRouter);

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

// ─── Optional: serve the built frontend (single-container deploys) ────────
if (config.staticDir && fs.existsSync(path.join(config.staticDir, 'index.html'))) {
  // helmet's CSP is off above because a separate static host normally sets its own. When this
  // process serves the app itself there is no such host, so the policy is set here. The shell's
  // one inline script (it picks the theme before first paint) is allowed by its hash, not by
  // 'unsafe-inline'; 'wasm-unsafe-eval' is for the barcode reader; style attributes are React's.
  const shell = fs.readFileSync(path.join(config.staticDir, 'index.html'), 'utf8');
  const hashes = [...shell.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${hashes.join(' ')}`.trim(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    `connect-src 'self' ${config.corsOrigins.join(' ')}`.trim(),
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api') && !req.path.startsWith('/t/')) res.setHeader('Content-Security-Policy', csp);
    next();
  });
  app.use(express.static(config.staticDir, {
    index: false,
    setHeaders: (res, file) => {
      // Hashed assets are immutable; the shell + service worker must always revalidate.
      res.setHeader('Cache-Control', file.includes(`${path.sep}assets${path.sep}`)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache');
    },
  }));
  app.get('*', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.resolve(config.staticDir, 'index.html'));
  });
  console.log(`Serving frontend from ${config.staticDir}`);
}

// ─── Global Error Handler ──────────────────────────────────────────────────
// The 4-arity signature is what makes Express treat this as an error handler, so _next must stay
// even though it is never called.
app.use((err, req, res, _next) => {
  const status = err.status || (err.type === 'entity.too.large' ? 413 : err.name === 'MulterError' ? 400 : 500);
  if (status >= 500) {
    audit('SERVER_ERROR', { level: 'error', req, message: err.message, meta: { path: req.originalUrl, method: req.method, stack: String(err.stack).split('\n').slice(0, 6).join('\n') } });
  }
  // Never leak internals on 5xx in production
  const message = status >= 500 && config.isProd ? 'Internal server error' : err.message || 'Internal server error';
  res.status(status).json({ error: message });
});

// ─── Start / graceful shutdown ─────────────────────────────────────────────
const server = app.listen(config.port, () => {
  console.log(`DAN Backend running on port ${config.port}`);
  bootstrapAdmin().catch((e) => console.error('[bootstrap]', e.message));
  startLogRetention();
  startMirror();
  startAuctionClock();
});
server.keepAliveTimeout = 65_000; // > typical LB idle timeout (60s)
server.headersTimeout = 66_000;

const shutdown = (sig) => {
  console.log(`${sig} received — shutting down`);
  stopMirror();
  stopAuctionClock();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Log instead of crashing silently
process.on('unhandledRejection', (e) => audit('SERVER_ERROR', { level: 'error', message: `unhandledRejection: ${e?.message || e}` }));
process.on('uncaughtException', (e) => {
  audit('SERVER_ERROR', { level: 'error', message: `uncaughtException: ${e.message}`, meta: { stack: String(e.stack).split('\n').slice(0, 6).join('\n') } });
  setTimeout(() => process.exit(1), 500).unref();
});
