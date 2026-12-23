import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { alertBus } from '../lib/alerts.js';
import { adminEventIds, adminClubIds, hasRoleAnywhere, hasClubRoleAnywhere } from '../lib/access.js';

const router = express.Router();
// Open to anyone who administers something: an event admin for flagged tickets, a club admin for
// floor alerts. What each of them actually receives is filtered per message below.
router.use(requireAuth, (req, res, next) => {
  if (!hasRoleAnywhere(req.user, 'admin') && !hasClubRoleAnywhere(req.user, 'admin')) {
    return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
  }
  next();
});

// GET /api/alerts/stream - server-sent events for admins (duplicate scans, unknown tickets, fraud suspects, errors)
router.get('/stream', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // stop nginx-style proxies from buffering the stream
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  // null = master (everything); otherwise only what this person runs. The two worlds are filtered
  // separately, so a club admin never sees another event's flagged tickets and an event admin never
  // sees a club's floor alerts. A message carrying neither id reaches masters only.
  const eventIds = adminEventIds(req.user);
  const clubIds = adminClubIds(req.user);
  const send = (a) => {
    if (a.clubId) {
      if (clubIds && !clubIds.includes(a.clubId)) return;
    } else {
      const ev = a.eventId ?? a.conflict?.event_id;
      if (eventIds && !eventIds.includes(ev)) return;
    }
    res.write(`event: alert\ndata: ${JSON.stringify(a)}\n\n`);
  };
  alertBus.on('alert', send);
  const beat = setInterval(() => res.write(': ping\n\n'), 15000); // keeps proxies/tunnels from closing the idle stream

  req.on('close', () => { clearInterval(beat); alertBus.off('alert', send); });
});

export default router;
