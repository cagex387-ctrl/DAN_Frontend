# Load test

Measures how the backend behaves under gate-day traffic **and checks it never double-admits a ticket**.
It runs against whatever database the backend uses — today that is the real Supabase project — so it works only on a temporary event
(`ZZ LOADTEST ...`) with its own users/tickets and deletes all of it afterwards.

```bash
# 1. start the backend (note its PID if you want memory numbers)
cd backend && PORT=3001 node src/index.js

# 2. run the test (from the repo root)
LOADTEST_ALLOW=1 TEST_ADMIN_PASSWORD='<admin password>' SERVER_PID=<pid> node loadtest/run.mjs
```

Options (environment): `LOADTEST_URL` (default `http://localhost:3001`), `GATES` (10), `TICKETS` (10000), `STEADY_SEC` (90), `BURST_SEC` (20), `SERVER_PID` (optional, samples backend memory).

What runs at the same time: 10 gates scanning (600 scans/min, then a 1,500 scans/min burst), 30 dashboards, admin log/flag readers, 10 gate live-streams and 5 admin alert-streams,
offline queues uploading (1,000 scans), full + incremental ticket-list downloads, and a 50-way race on a single ticket.

Pass criteria (see `REPORT.md`, written after every run): scan p95 < 400 ms steady / < 1 s in the burst, no 5xx or network errors, live propagation p95 < 2 s,
and database checks — no ticket admitted twice, DB entries == tickets the API admitted, people totals match, exactly one winner in the race, different-counter scans flagged.

Notes
- Login is rate-limited to 20 per 15 min per IP; one run uses 11 logins, so wait 15 minutes between runs.
- The test aborts itself if more than 10 % of requests fail.
- Do not run it against production while a real event is live.
