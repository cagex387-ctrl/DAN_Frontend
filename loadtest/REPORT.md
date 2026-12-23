# Load test - summary and decisions

Three runs were done against the real database (10 gates, 10,000 tickets, 600 scans/min steady then 1,500/min burst, 30 dashboards,
15 live streams, offline uploads, a 50-way race on one ticket). The third run was stopped on request; its fixes are in the code.
The detailed table further down is from run 2.

**Correctness - passed every run:** no ticket admitted twice, database entries == tickets the API admitted (2,090 and 2,103 in the two full runs),
people totals matched, exactly one winner in the 50-way race, dashboard numbers matched the database.

**Found and fixed**
| Finding | Evidence | Fix |
|---|---|---|
| Offline upload was serial: 100 scans took ~23 s | `sync` p50 22.9 s | scans of different tickets now run concurrently (same ticket stays ordered): p50 3.5 s |
| Dashboard polls recomputed the same aggregate for every viewer on a cache miss, and re-sent the 80 KB event logo each time | `dashboard.stats` p95 826 ms, p99 1.8 s | single-flight + 3 s cache, logo removed from the polled payload: p95 333 ms |
| Ticket-list (manifest) refresh re-read rules and counted tickets on every phone poll | `manifest.incremental` p50 0.9 s | rules/total cached 5 s, dropped on any ticket/event change |
| Two quick scans of one ticket at the same second counter could create two flags | 102 flags vs 74+9 expected | unique index (migration `20261008`): one open flag per ticket and counter; repeats raise `attempts`. Run 2: 87 flags == 87 expected |
| One scan failed with `TypeError: fetch failed` (backend -> Supabase network blip, ~1 in 1,400) | 1x 5xx | reads retried automatically; check-in retried when it carries a `scanId` (idempotent); the scanner app now falls back to its offline path on any 5xx |
| Login limit counted successful logins (20 per 15 min per IP) - would lock out staff behind one venue IP | 429 during setup | only failed logins count |

**Biggest production finding - database distance.** The Supabase project is in **Seoul (ap-northeast-2)**. A trivial query takes **~200-220 ms** from India, and a scan's median is ~230 ms: the server itself adds only ~10-30 ms.
Moving the project to **Mumbai (ap-south-1)** (or Singapore) and hosting the backend in the same region would cut scan latency to well under 100 ms. All migrations are in `supabase/migrations`, so a new project is a `supabase db push` away.

**Known limits:** 50 simultaneous scans of the *same* ticket queue on its database row (p95 several seconds) - this only happens when one ticket is hammered, not in normal gate flow. Single backend instance (in-memory caches and streams).

---

# Load test report

Run: 2026-10-01T21:53:35.391Z  |  target: http://localhost:3001  |  duration: 168 s

Scenario: 10 gates (steady 90s at 60 scans/min/gate, then 20s burst at 150/min/gate), 10000 tickets, 30 dashboard pollers, 5 admin log/flag readers, 10 gate live-streams + 5 admin streams, 5 gates uploading 200 offline scans, 3 full + periodic incremental manifest pulls, a 50-way race.

**Result: FAIL**

## Verdicts

| Check | Result | Detail |
|---|---|---|
| Steady scan p95 < 400 ms | **FAIL** | 577 ms |
| Burst scan p95 < 1000 ms | PASS | 478 ms |
| No 5xx / network failures | **FAIL** | 1 5xx, 0 network |
| Live stream propagation p95 < 2000 ms | PASS | 507 ms over 243 deliveries |
| All streams stayed connected | PASS | 0 of 15 failed |
| DB check: no ticket admitted twice (once-type tickets have at most 1 entry) | PASS | 0 violations |
| DB check: entries per (ticket, day) unique | PASS | 0 tickets with >1 entry (only daily passes can, across days; test runs in one day) |
| DB check: database entries == tickets the API said "admitted" | PASS | db=2103 api=2103 |
| DB check: people admitted in DB == people reported by the API | PASS | db=3245 api=3245 |
| DB check: every admitted ticket is checked_in in DB and vice versa | PASS | checked_in=2103 |
| DB check: 50-way race on one ticket: exactly one winner | PASS | {"code":"LT001761","ok":1,"dup":49,"other":0} |
| DB check: scan outcomes matched expectations (200 / 409 / 404) | PASS | 0 mismatches [] |
| DB check: different-counter scans were flagged (one open flag per ticket+counter) | PASS | flags=87 expected=87 |
| DB check: dashboard numbers match: peopleIn and tickets used | PASS | peopleIn=3245 checkedIn=2103 |

## Latency (ms)

| Endpoint | Requests | p50 | p95 | p99 | max | unexpected | 429 | 5xx | net err |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| admin.flags | 111 | 235 | 433 | 621 | 1033 | 0 | 0 | 0 | 0 |
| admin.logs | 140 | 235 | 508 | 1025 | 3012 | 0 | 0 | 0 | 0 |
| contention.scan | 50 | 979 | 3923 | 8908 | 8908 | 0 | 0 | 0 | 0 |
| dashboard.stats | 1120 | 14 | 333 | 1967 | 2949 | 0 | 0 | 0 | 0 |
| manifest.first-page | 3 | 1329 | 1399 | 1399 | 1399 | 0 | 0 | 0 | 0 |
| manifest.incremental | 54 | 749 | 1278 | 1552 | 1552 | 0 | 0 | 0 | 0 |
| manifest.page | 6 | 1051 | 1188 | 1188 | 1188 | 0 | 0 | 0 | 0 |
| scan.burst | 466 | 229 | 478 | 673 | 732 | 1 | 0 | 1 | 0 |
| scan.steady | 916 | 230 | 577 | 750 | 2668 | 0 | 0 | 0 | 0 |
| stats(verify) | 1 | 351 | 351 | 351 | 351 | 0 | 0 | 0 | 0 |
| sync(100 offline scans) | 10 | 3503 | 8681 | 8681 | 8681 | 0 | 0 | 0 | 0 |

## Live propagation

- Admission -> other gates' phones: p50 226 ms, p95 507 ms, max 2669 ms (243 deliveries)
- Different-counter scan -> admin flag alert: p50 458 ms, p95 760 ms (390 alerts)
- Backend memory (RSS): start 109 MB, peak 150 MB, end 57 MB

## Totals

- Admitted tickets: 2103, people admitted: 3245
- Requests: 2912
- Cleanup: event 200, 10 users, audit rows, leftover events=0 users=0
