// End-to-end test for offline sync, manifest, exports and live alerts.
// Run against a running backend:
//   TEST_URL=http://localhost:3998 TEST_ADMIN=admin TEST_ADMIN_PASSWORD=... node --test backend/test/
// It creates a temporary event + two scanner users and deletes them afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const BASE = process.env.TEST_URL || 'http://localhost:3001';
const ADMIN = process.env.TEST_ADMIN || 'admin';
const PASS = process.env.TEST_ADMIN_PASSWORD;

const call = async (path, { token, method = 'GET', body, raw } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return res;
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
};

const ctx = {};

test('setup: admin login, event, tickets, two scanners', { skip: !PASS && 'set TEST_ADMIN_PASSWORD' }, async () => {
  const login = await call('/api/auth/login', { method: 'POST', body: { username: ADMIN, password: PASS } });
  assert.equal(login.status, 200);
  ctx.admin = login.data.token;

  const ev = await call('/api/events', { token: ctx.admin, method: 'POST', body: { name: 'ZZ Offline E2E', venue: 'Test Hall' } });
  assert.equal(ev.status, 201);
  ctx.event = ev.data.event.id;

  for (const code of ['OFF001', 'OFF002', 'OFF003', 'OFF004']) {
    const r = await call(`/api/events/${ctx.event}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: code, attendeeName: `Guest ${code}`, ticketType: 'Single' } });
    assert.equal(r.status, 201);
  }
  ctx.users = [];
  for (const n of ['zzgate_a', 'zzgate_b']) {
    const u = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username: n, password: 'pass-1234', displayName: n.toUpperCase(), role: 'scanner', assignedEventId: ctx.event } });
    assert.equal(u.status, 201);
    ctx.users.push(u.data.user.id);
    const l = await call('/api/auth/login', { method: 'POST', body: { username: n, password: 'pass-1234' } });
    ctx[n] = l.data.token;
  }
});

test('manifest: full list, paging and incremental cursor', { skip: !PASS }, async () => {
  const full = await call(`/api/events/${ctx.event}/manifest`, { token: ctx.zzgate_a });
  assert.equal(full.status, 200);
  assert.equal(full.data.tickets.length, 4);
  assert.deepEqual(full.data.tickets.map((t) => t.c).sort(), ['OFF001', 'OFF002', 'OFF003', 'OFF004']);

  const p1 = await call(`/api/events/${ctx.event}/manifest?limit=3`, { token: ctx.zzgate_a });
  assert.equal(p1.data.tickets.length, 3);
  assert.equal(p1.data.more, true);
  const p2 = await call(`/api/events/${ctx.event}/manifest?limit=3&since=${encodeURIComponent(p1.data.cursor.since)}&after=${p1.data.cursor.after}`, { token: ctx.zzgate_a });
  assert.equal(p2.data.tickets.length, 1, 'second page has the remaining ticket');

  // incremental: change one ticket, only it comes back
  const cursor = full.data.cursor;
  await new Promise((r) => setTimeout(r, 50));
  const list = await call(`/api/events/${ctx.event}/tickets?search=OFF004`, { token: ctx.admin });
  await call(`/api/events/${ctx.event}/tickets/${list.data.tickets[0].id}`, { token: ctx.admin, method: 'PATCH', body: { attendeeName: 'Renamed' } });
  const inc = await call(`/api/events/${ctx.event}/manifest?since=${encodeURIComponent(cursor.since)}&after=${cursor.after}`, { token: ctx.zzgate_a });
  assert.equal(inc.data.tickets.length, 1);
  assert.equal(inc.data.tickets[0].n, 'Renamed');
});

test('sync: ok / duplicate / not_found, idempotent retry, clock clamp', { skip: !PASS }, async () => {
  const s1 = randomUUID(), s2 = randomUUID(), s3 = randomUUID(), s4 = randomUUID();
  const old = new Date(Date.now() - 3 * 86_400_000).toISOString();     // 3 days ago -> clamped to now-24h
  const future = new Date(Date.now() + 5 * 86_400_000).toISOString(); // future -> clamped to now
  const batch = [
    { scanId: s1, ticketCode: 'off001', eventId: ctx.event, gateId: 'Gate A', scannedAt: old },
    { scanId: s2, ticketCode: 'OFF001', eventId: ctx.event, gateId: 'Gate A', scannedAt: new Date().toISOString() }, // same ticket again
    { scanId: s3, ticketCode: 'NOPE', eventId: ctx.event, gateId: 'Gate A', scannedAt: new Date().toISOString() },
    { scanId: s4, ticketCode: 'OFF002', eventId: ctx.event, gateId: 'Gate A', scannedAt: future },
  ];
  const r = await call('/api/checkin/sync', { token: ctx.zzgate_a, method: 'POST', body: { scans: batch } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.results.map((x) => x.result), ['ok', 'duplicate', 'not_found', 'ok']);

  const when = Date.parse(r.data.results[0].checkedInAt);
  assert.ok(Date.now() - when <= 86_400_000 + 5000 && Date.now() - when >= 86_400_000 - 5000, 'old timestamp clamped to ~24h ago');
  assert.ok(Date.parse(r.data.results[3].checkedInAt) <= Date.now(), 'future timestamp clamped to now');

  // retry the exact same batch: first scan must still report ok (idempotent), nothing double-counted
  const again = await call('/api/checkin/sync', { token: ctx.zzgate_a, method: 'POST', body: { scans: batch } });
  assert.equal(again.data.results[0].result, 'ok');
  assert.equal(again.data.results[3].result, 'ok');

  const stats = await call(`/api/events/${ctx.event}/stats`, { token: ctx.zzgate_a });
  assert.equal(stats.data.checkedIn, 2);
});

test('conflict: two gates sync the same ticket - exactly one wins', { skip: !PASS }, async () => {
  const a = { scanId: randomUUID(), ticketCode: 'OFF003', eventId: ctx.event, gateId: 'Gate A', scannedAt: new Date().toISOString() };
  const b = { scanId: randomUUID(), ticketCode: 'OFF003', eventId: ctx.event, gateId: 'Gate B', scannedAt: new Date().toISOString() };
  const [ra, rb] = await Promise.all([
    call('/api/checkin/sync', { token: ctx.zzgate_a, method: 'POST', body: { scans: [a] } }),
    call('/api/checkin/sync', { token: ctx.zzgate_b, method: 'POST', body: { scans: [b] } }),
  ]);
  const results = [ra.data.results[0].result, rb.data.results[0].result].sort();
  assert.deepEqual(results, ['duplicate', 'ok']);
});

test('sync validation and permissions', { skip: !PASS }, async () => {
  assert.equal((await call('/api/checkin/sync', { token: ctx.zzgate_a, method: 'POST', body: { scans: [] } })).status, 400);
  assert.equal((await call('/api/checkin/sync', { method: 'POST', body: { scans: [{}] } })).status, 401);
  const bad = await call('/api/checkin/sync', { token: ctx.zzgate_a, method: 'POST', body: { scans: [{ scanId: 'x', ticketCode: 'A', eventId: ctx.event }] } });
  assert.equal(bad.data.results[0].result, 'invalid');
  const other = await call('/api/checkin/sync', { token: ctx.zzgate_a, method: 'POST', body: { scans: [{ scanId: randomUUID(), ticketCode: 'OFF004', eventId: randomUUID() }] } });
  assert.equal(other.data.results[0].result, 'denied', 'scanner cannot sync into an event that is not assigned to them');
});

test('flags: offline double admission and a ticket scanned at two counters (admin notification only for these)', { skip: !PASS }, async () => {
  assert.equal((await fetch(`${BASE}/api/alerts/stream`, { headers: { authorization: `Bearer ${ctx.zzgate_a}` } })).status, 403, 'scanners cannot open the admin stream');
  assert.equal((await call('/api/conflicts', { token: ctx.zzgate_a })).status, 403, 'scanners cannot read flags');

  // The conflict from the previous test (two gates synced the same OFF003 offline) was recorded
  const before = await call(`/api/conflicts?status=open&eventId=${ctx.event}`, { token: ctx.admin });
  const offline1 = before.data.conflicts.find((c) => c.ticket_code === 'OFF003');
  assert.ok(offline1, 'the earlier offline double-admission is flagged');
  assert.equal(offline1.kind, 'offline_conflict');
  assert.ok(offline1.first_gate && offline1.second_gate && offline1.first_gate !== offline1.second_gate);
  assert.equal(offline1.event_name, 'ZZ Offline E2E');

  // Flag notifications are sent asynchronously just after the scan response: let the previous test's one land first.
  await new Promise((r) => setTimeout(r, 1500));
  const ctrl = new AbortController();
  const res = await fetch(`${BASE}/api/alerts/stream`, { headers: { authorization: `Bearer ${ctx.admin}` }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const seen = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const m = chunk.match(/^data: (.*)$/m);
          // the admin stream is global: only count flags for THIS test's event (other test runs / real traffic may be active)
          if (m) { const a = JSON.parse(m[1]); if (a.conflict?.event_id === ctx.event) seen.push(a); }
        }
      }
    } catch { /* aborted */ }
  })();

  const live = (token, code, gate) => call('/api/checkin', { token, method: 'POST', body: { ticketCode: code, eventId: ctx.event, gateId: gate } });

  // 1) OFF001 was admitted at "Gate A". Re-scanning it at the SAME counter is an ordinary duplicate: no flag, no alert.
  for (let i = 0; i < 3; i++) assert.equal((await live(ctx.zzgate_a, 'OFF001', 'Gate A')).status, 409);
  await new Promise((r) => setTimeout(r, 500));
  if (seen.length) ctrl.abort();
  assert.equal(seen.length, 0, `same-counter duplicates do not notify the admin; got: ${JSON.stringify(seen.map((a) => [a.conflict?.kind, a.conflict?.ticket_code, a.conflict?.first_gate, a.conflict?.second_gate]))}`);

  // 2) The same ticket at a DIFFERENT counter is flagged and pushed live
  assert.equal((await live(ctx.zzgate_b, 'OFF001', 'Gate B')).status, 409);
  assert.equal((await live(ctx.zzgate_b, 'OFF001', 'Gate B')).status, 409);   // repeat at that counter: attempts++, no 2nd alert

  // 3) An OFFLINE scan of an already-admitted ticket (OFF002 was admitted at Gate A) is flagged as a double admission
  const sync = await call('/api/checkin/sync', { token: ctx.zzgate_b, method: 'POST', body: { scans: [{ scanId: randomUUID(), ticketCode: 'OFF002', eventId: ctx.event, gateId: 'Gate B', scannedAt: new Date().toISOString() }] } });
  assert.equal(sync.data.results[0].result, 'duplicate');

  // 4) Unknown tickets and live same-counter dups never notify
  await live(ctx.zzgate_a, 'NOSUCH', 'Gate A');
  await new Promise((r) => setTimeout(r, 800));
  ctrl.abort();
  await pump;

  assert.equal(seen.length, 2, `exactly two notifications, got: ${seen.map((a) => a.conflict?.kind).join(',')}`);
  assert.ok(seen.every((a) => a.action === 'TICKET_FLAGGED'));
  const two = seen.find((a) => a.conflict.kind === 'two_counters');
  assert.equal(two.conflict.ticket_code, 'OFF001');
  assert.equal(two.conflict.first_gate, 'Gate A');
  assert.equal(two.conflict.second_gate, 'Gate B');
  assert.ok(seen.some((a) => a.conflict.kind === 'offline_conflict' && a.conflict.ticket_code === 'OFF002'));

  const open = (await call(`/api/conflicts?status=open&eventId=${ctx.event}`, { token: ctx.admin })).data.conflicts;
  const flag = open.find((c) => c.ticket_code === 'OFF001' && c.kind === 'two_counters');
  assert.equal(flag.attempts, 2, 'repeat scans at the second counter raise the attempt count');

  // admin reviews it
  const resolved = await call(`/api/conflicts/${flag.id}/resolve`, { token: ctx.admin, method: 'PATCH', body: { note: 'checked ID, same family' } });
  assert.equal(resolved.status, 200);
  assert.ok(resolved.data.conflict.resolved_at);
  assert.equal((await call(`/api/conflicts/${flag.id}/resolve`, { token: ctx.admin, method: 'PATCH', body: {} })).status, 404, 'already resolved');
  const still = (await call(`/api/conflicts?status=open&eventId=${ctx.event}`, { token: ctx.admin })).data.conflicts;
  assert.ok(!still.some((c) => c.id === flag.id));

  // a re-sent offline batch (lost response) must not create a second flag
  const scanId = randomUUID();
  const again = { scans: [{ scanId, ticketCode: 'OFF002', eventId: ctx.event, gateId: 'Gate B', scannedAt: new Date().toISOString() }] };
  await call('/api/checkin/sync', { token: ctx.zzgate_b, method: 'POST', body: again });
  await call('/api/checkin/sync', { token: ctx.zzgate_b, method: 'POST', body: again });
  const after = (await call(`/api/conflicts?status=open&eventId=${ctx.event}`, { token: ctx.admin })).data.conflicts.filter((c) => c.scan_id === scanId);
  assert.equal(after.length, 1, 'one flag per offline scan id');
});

test('live stream: gates see each other\'s admissions and admin deletes instantly', { skip: !PASS }, async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${BASE}/api/events/${ctx.event}/live`, { headers: { authorization: `Bearer ${ctx.zzgate_a}` }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const other = await fetch(`${BASE}/api/events/${ctx.event2 || '00000000-0000-4000-8000-000000000000'}/live`, { headers: { authorization: `Bearer ${ctx.zzgate_a}` } });
  assert.equal(other.status, 403, 'a scanner cannot watch an event that is not assigned to them');

  const seen = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const name = chunk.match(/^event: (.*)$/m)?.[1];
          const data = chunk.match(/^data: (.*)$/m)?.[1];
          if (name && data) seen.push({ name, ...JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();

  // gate B admits a ticket -> gate A's stream gets it
  const scan = await call('/api/checkin', { token: ctx.zzgate_b, method: 'POST', body: { ticketCode: 'OFF004', eventId: ctx.event, gateId: 'Gate B' } });
  assert.equal(scan.status, 200);
  // admin deletes a ticket -> full resync message
  const list = await call(`/api/events/${ctx.event}/tickets?search=OFF9`, { token: ctx.admin });
  await call(`/api/events/${ctx.event}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: 'OFFDEL', ticketType: 'Single' } });
  const del = (await call(`/api/events/${ctx.event}/tickets?search=OFFDEL`, { token: ctx.admin })).data.tickets[0];
  await call(`/api/events/${ctx.event}/tickets/${del.id}`, { token: ctx.admin, method: 'DELETE' });
  await new Promise((r) => setTimeout(r, 700));
  ctrl.abort();
  await pump;
  void list;

  const t = seen.find((m) => m.name === 'ticket' && m.c === 'OFF004');
  assert.ok(t, 'ticket admission was pushed');
  assert.equal(t.b, 'Gate B');
  assert.ok(t.day, 'message carries the entry day');
  assert.ok(seen.some((m) => m.name === 'resync' && m.full === true), 'a delete triggers a full resync');
});

test('manifest reports the ticket total so phones can detect missed deletes', { skip: !PASS }, async () => {
  const m = await call(`/api/events/${ctx.event}/manifest`, { token: ctx.zzgate_a });
  assert.equal(m.status, 200);
  assert.equal(m.data.total, m.data.tickets.length);
});

test('exports: CSV with formula-escaping, admin only', { skip: !PASS }, async () => {
  await call(`/api/events/${ctx.event}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: 'OFF9', attendeeName: '=HYPERLINK("http://x")', ticketType: 'Single' } });
  const res = await call(`/api/events/${ctx.event}/export/attendance`, { token: ctx.admin, raw: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const text = await res.text();
  assert.match(text, /ticket_code,attendee_name/);
  assert.ok(text.includes(`"'=HYPERLINK`), 'formula-leading value is neutralised');
  assert.equal((await call(`/api/events/${ctx.event}/export/attendance`, { token: ctx.zzgate_a })).status, 403);

  const logs = await call('/api/logs/export?action=SCAN_OK', { token: ctx.admin, raw: true });
  assert.equal(logs.status, 200);
  assert.ok((await logs.text()).includes('SCAN_OK'));

  const rep = await call(`/api/events/${ctx.event}/report`, { token: ctx.admin });
  assert.equal(rep.status, 200);
  assert.ok(Array.isArray(rep.data.report.byScanner), 'report has per-scanner stats');
  assert.ok(rep.data.report.byScanner.length >= 1);
  assert.ok(rep.data.report.peakHour);
});

// ── Ticket types: people per scan, once vs daily, event days ───────────────────────────────────
const istDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);

test('ticket types: new events get the 5 standard types', { skip: !PASS }, async () => {
  const ev = await call('/api/events', { token: ctx.admin, method: 'POST', body: { name: 'ZZ Types E2E', venue: 'Hall', days: [istDay(-1), istDay(0)] } });
  assert.equal(ev.status, 201);
  ctx.event2 = ev.data.event.id;
  const names = ev.data.event.ticket_types.map((t) => t.name);
  assert.deepEqual(names, ['Single', 'Couple', 'Family', 'Complimentary', 'VIP']);
  const byName = Object.fromEntries(ev.data.event.ticket_types.map((t) => [t.name, t]));
  assert.equal(byName.Couple.people, 2);
  assert.equal(byName.Family.people, 4);
  assert.equal(byName.Complimentary.mode, 'daily');
  assert.equal(byName.VIP.mode, 'daily');
  assert.deepEqual(ev.data.event.days, [istDay(-1), istDay(0)]);

  for (const [code, type] of [['S1', 'Single'], ['C1', 'Couple'], ['F1', 'Family'], ['G1', 'Complimentary'], ['V1', 'VIP'], ['S2', 'single']]) {
    const r = await call(`/api/events/${ctx.event2}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: code, attendeeName: code, ticketType: type } });
    assert.equal(r.status, 201, `${code}: ${JSON.stringify(r.data)}`);
  }
  const bad = await call(`/api/events/${ctx.event2}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: 'X1', ticketType: 'Platinum' } });
  assert.equal(bad.status, 400, 'unknown ticket type is rejected');
  const s2 = await call(`/api/events/${ctx.event2}/tickets?search=S2`, { token: ctx.admin });
  assert.equal(s2.data.tickets[0].ticket_type, 'Single', 'type is stored with canonical casing');

  const login = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username: 'zzgate_c', password: 'pass-1234', displayName: 'ZZGATE_C', role: 'scanner', assignedEventId: ctx.event2 } });
  ctx.users.push(login.data.user.id);
  ctx.zzgate_c = (await call('/api/auth/login', { method: 'POST', body: { username: 'zzgate_c', password: 'pass-1234' } })).data.token;
});

test('group tickets: one scan admits the whole group, then it is used up', { skip: !PASS }, async () => {
  const scan = (code) => call('/api/checkin', { token: ctx.zzgate_c, method: 'POST', body: { ticketCode: code, eventId: ctx.event2, gateId: 'Gate C' } });
  const couple = await scan('C1');
  assert.equal(couple.status, 200);
  assert.equal(couple.data.people, 2, 'Couple admits 2 people');
  const family = await scan('F1');
  assert.equal(family.data.people, 4, 'Family admits 4 people');
  const single = await scan('S1');
  assert.equal(single.data.people, 1);

  const again = await scan('C1');
  assert.equal(again.status, 409);
  assert.equal(again.data.scope, 'ever', 'once-type tickets are used up for all days');

  const stats = await call(`/api/events/${ctx.event2}/stats`, { token: ctx.zzgate_c });
  assert.equal(stats.data.checkedIn, 3);
  assert.equal(stats.data.peopleIn, 7, '2 + 4 + 1 people admitted');
  assert.equal(stats.data.peopleToday, 7);
  assert.equal(stats.data.peopleTotal, 1 + 2 + 4 + 1 + 1 + 1);
});

test('VIP / Complimentary: one entry per day, again the next day', { skip: !PASS }, async () => {
  const live = (code) => call('/api/checkin', { token: ctx.zzgate_c, method: 'POST', body: { ticketCode: code, eventId: ctx.event2, gateId: 'Gate C' } });
  const first = await live('V1');
  assert.equal(first.status, 200);
  const sameDay = await live('V1');
  assert.equal(sameDay.status, 409);
  assert.equal(sameDay.data.scope, 'today', 'daily pass: already entered today');

  // The same pass scanned "yesterday" (offline scan, clamped to 24h ago) is a different event day -> allowed
  const yesterday = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const sync = await call('/api/checkin/sync', { token: ctx.zzgate_c, method: 'POST', body: { scans: [
    { scanId: randomUUID(), ticketCode: 'V1', eventId: ctx.event2, gateId: 'Gate C', scannedAt: yesterday },
    { scanId: randomUUID(), ticketCode: 'G1', eventId: ctx.event2, gateId: 'Gate C', scannedAt: yesterday },
    { scanId: randomUUID(), ticketCode: 'G1', eventId: ctx.event2, gateId: 'Gate C', scannedAt: yesterday },
    { scanId: randomUUID(), ticketCode: 'S2', eventId: ctx.event2, gateId: 'Gate C', scannedAt: yesterday },
  ] } });
  assert.deepEqual(sync.data.results.map((r) => r.result), ['ok', 'ok', 'duplicate', 'ok']);

  // Single used yesterday is locked today (valid on any ONE day only)
  const s2 = await live('S2');
  assert.equal(s2.status, 409);
  assert.equal(s2.data.scope, 'ever');
  // Complimentary was used yesterday only -> still valid today
  assert.equal((await live('G1')).status, 200);
});

test('event days: scans outside the event days are rejected, admin override bypasses', { skip: !PASS }, async () => {
  const ev = await call('/api/events', { token: ctx.admin, method: 'POST', body: { name: 'ZZ Future E2E', days: [istDay(10), istDay(11)] } });
  ctx.event3 = ev.data.event.id;
  const t = await call(`/api/events/${ctx.event3}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: 'FUT1', attendeeName: 'Early Bird', ticketType: 'Single' } });
  assert.equal(t.status, 201);

  const scan = await call('/api/checkin', { token: ctx.admin, method: 'POST', body: { ticketCode: 'FUT1', eventId: ctx.event3, gateId: 'Gate X' } });
  assert.equal(scan.status, 409);
  assert.equal(scan.data.reason, 'WRONG_DAY');
  assert.deepEqual(scan.data.validDays, [istDay(10), istDay(11)]);

  const over = await call(`/api/events/${ctx.event3}/tickets/${t.data.ticket.id}`, { token: ctx.admin, method: 'PATCH', body: { checkedIn: true } });
  assert.equal(over.status, 200, 'manual override ignores the event-day rule');
  assert.equal(over.data.ticket.checked_in, true);
  const reset = await call(`/api/events/${ctx.event3}/tickets/${t.data.ticket.id}`, { token: ctx.admin, method: 'PATCH', body: { checkedIn: false } });
  assert.equal(reset.data.ticket.checked_in, false);
  assert.equal(reset.data.ticket.ticket_entries.length, 0, 'reset clears all recorded entries');
});

test('types admin: CSV import validates types; editing types renames tickets', { skip: !PASS }, async () => {
  const csv = 'ticket_code,attendee_name,ticket_type\nIMP1,Ann,Couple\nIMP2,Bob,\nIMP3,Cy,Platinum\n';
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 't.csv');
  const res = await fetch(`${BASE}/api/events/${ctx.event2}/tickets/upload`, { method: 'POST', headers: { authorization: `Bearer ${ctx.admin}` }, body: fd });
  const out = await res.json();
  assert.equal(res.status, 201);
  assert.equal(out.imported, 2, 'unknown type row is skipped');
  assert.deepEqual(out.unknownTypes, ['Platinum']);
  const imp2 = await call(`/api/events/${ctx.event2}/tickets?search=IMP2`, { token: ctx.admin });
  assert.equal(imp2.data.tickets[0].ticket_type, 'Single', 'empty type defaults to the first type');

  // rename a type: existing tickets follow
  const ev = (await call('/api/events', { token: ctx.admin })).data.events.find((e) => e.id === ctx.event2);
  const types = ev.ticket_types.map((t) => (t.name === 'Couple' ? { ...t, name: 'Duo' } : t));
  const patched = await call(`/api/events/${ctx.event2}`, { token: ctx.admin, method: 'PATCH', body: { ticketTypes: types } });
  assert.equal(patched.status, 200);
  assert.ok(patched.data.event.ticket_types.some((t) => t.name === 'Duo' && t.people === 2));
  const c1 = await call(`/api/events/${ctx.event2}/tickets?search=C1`, { token: ctx.admin });
  assert.equal(c1.data.tickets.find((t) => t.ticket_code === 'C1').ticket_type, 'Duo');

  const manifest = await call(`/api/events/${ctx.event2}/manifest`, { token: ctx.zzgate_c });
  assert.equal(manifest.status, 200);
  assert.deepEqual(manifest.data.rules.days, [istDay(-1), istDay(0)]);
  assert.equal(manifest.data.rules.tz, 'Asia/Kolkata');
  assert.ok(manifest.data.rules.types.some((t) => t.name === 'Duo' && t.people === 2));
  const v1 = manifest.data.tickets.find((t) => t.c === 'V1');
  assert.equal(v1.d.length, 2, 'manifest lists the days a pass was already used');

  const rep = await call(`/api/events/${ctx.event2}/report`, { token: ctx.admin });
  assert.ok(rep.data.report.peopleIn >= 7);
  assert.ok(rep.data.report.byDay.length >= 2, 'report has per-day attendance');
});

test('void: a cancelled/refunded ticket is refused online and offline; restoring admits it again', { skip: !PASS }, async () => {
  const scan = (code) => call('/api/checkin', { token: ctx.zzgate_c, method: 'POST', body: { ticketCode: code, eventId: ctx.event2, gateId: 'Gate C' } });
  const before = (await call(`/api/events/${ctx.event2}/stats`, { token: ctx.admin })).data.total;

  const t = await call(`/api/events/${ctx.event2}/tickets`, { token: ctx.admin, method: 'POST', body: { ticketCode: 'VD1', attendeeName: 'Refunded Rita', ticketType: 'Single' } });
  assert.equal(t.status, 201);
  const id = t.data.ticket.id;

  const v = await call(`/api/events/${ctx.event2}/tickets/${id}`, { token: ctx.admin, method: 'PATCH', body: { status: 'void', voidReason: 'Refunded on platform' } });
  assert.equal(v.status, 200);
  assert.equal(v.data.ticket.status, 'void');
  assert.equal(v.data.ticket.void_reason, 'Refunded on platform');

  const live = await scan('VD1');
  assert.equal(live.status, 409);
  assert.equal(live.data.reason, 'VOID');
  assert.equal(live.data.message, 'Cancelled / refunded');

  const sync = await call('/api/checkin/sync', { token: ctx.zzgate_c, method: 'POST', body: { scans: [{ scanId: randomUUID(), ticketCode: 'VD1', eventId: ctx.event2, gateId: 'Gate C', scannedAt: new Date().toISOString() }] } });
  assert.equal(sync.data.results[0].result, 'void', 'an offline scan of a voided ticket is refused on upload too');

  const manual = await call(`/api/events/${ctx.event2}/tickets/${id}`, { token: ctx.admin, method: 'PATCH', body: { checkedIn: true } });
  assert.notEqual(manual.status, 200, 'even an admin manual check-in cannot admit a voided ticket');

  const manifest = await call(`/api/events/${ctx.event2}/manifest`, { token: ctx.zzgate_c });
  assert.equal(manifest.data.tickets.find((x) => x.c === 'VD1').st, 'void', 'phones get the void status');

  const after = (await call(`/api/events/${ctx.event2}/stats`, { token: ctx.admin })).data;
  assert.equal(after.total, before, 'voided tickets are not counted in the totals');
  assert.ok((await call(`/api/events/${ctx.event2}/tickets?status=void`, { token: ctx.admin })).data.tickets.some((x) => x.ticket_code === 'VD1'), 'Voided filter lists it');

  const logs = await call(`/api/logs?action=SCAN_VOID&eventId=${ctx.event2}`, { token: ctx.admin });
  assert.ok(logs.data.logs.length >= 1, 'void scans are logged as SCAN_VOID');

  const r = await call(`/api/events/${ctx.event2}/tickets/${id}`, { token: ctx.admin, method: 'PATCH', body: { status: 'active' } });
  assert.equal(r.data.ticket.status, 'active');
  assert.equal(r.data.ticket.void_reason, null);
  assert.equal((await scan('VD1')).status, 200, 'restored ticket admits again');
  assert.equal((await call(`/api/events/${ctx.event2}/stats`, { token: ctx.admin })).data.total, before + 1);
});

test('bulk actions + "starts with" prefix filter', { skip: !PASS }, async () => {
  const E = ctx.event2;
  const rows = ['ticket_code,attendee_name,ticket_type'];
  for (let i = 1; i <= 12; i++) rows.push(`PI${String(i).padStart(3, '0')},Pi Guest ${i},Single`);
  for (let i = 1; i <= 5; i++) rows.push(`BD${String(i).padStart(3, '0')},Bd Guest ${i},Single`);
  const fd = new FormData();
  fd.append('file', new Blob([rows.join('\n')], { type: 'text/csv' }), 'bulk.csv');
  const up = await fetch(`${BASE}/api/events/${E}/tickets/upload`, { method: 'POST', headers: { authorization: `Bearer ${ctx.admin}` }, body: fd });
  assert.equal(up.status, 201);

  const list = (qs) => call(`/api/events/${E}/tickets?limit=200&${qs}`, { token: ctx.admin });
  const bulk = (body, token = ctx.admin) => call(`/api/events/${E}/tickets/bulk`, { token, method: 'POST', body });

  // prefix groups with counts, and the "starts with" filter (case-insensitive, no wildcards)
  const pf = await call(`/api/events/${E}/tickets/prefixes?len=2`, { token: ctx.admin });
  const grp = Object.fromEntries(pf.data.prefixes.map((x) => [x.prefix, x.total]));
  assert.equal(grp.PI, 12);
  assert.equal(grp.BD, 5);
  assert.equal((await list('prefix=pi')).data.total, 12);
  assert.equal((await list('prefix=PI00')).data.total, 9, 'longer prefixes work too (PI001-PI009)');
  const all = (await list('')).data.total;
  assert.equal((await list('prefix=%25')).data.total, all, 'a % in the prefix is not a wildcard');
  assert.equal((await list('prefix=PI&search=Guest 3')).data.total, 1, 'prefix combines with search');

  // select by ids: void -> restore
  const pi = (await list('prefix=PI')).data.tickets;
  const ids3 = pi.slice(0, 3).map((t) => t.id);
  const v = await bulk({ action: 'void', ids: ids3, voidReason: 'bulk test' });
  assert.equal(v.status, 200);
  assert.equal(v.data.affected, 3);
  assert.equal((await list('status=void&prefix=PI')).data.total, 3);
  assert.equal((await bulk({ action: 'restore', ids: ids3 })).data.affected, 3);
  assert.equal((await list('status=void&prefix=PI')).data.total, 0);

  // "select all matching" (no ids, just the filter): change type for every BD ticket
  const st = await bulk({ action: 'setType', filter: { prefix: 'BD' }, ticketType: 'family' });
  assert.equal(st.data.affected, 5);
  assert.ok((await list('prefix=BD')).data.tickets.every((t) => t.ticket_type === 'Family'), 'canonical type name stored');
  assert.equal((await bulk({ action: 'setType', filter: { prefix: 'BD' }, ticketType: 'Platinum' })).status, 400, 'unknown type rejected');

  // bulk check-in through the rules engine, then reset
  const ci = await bulk({ action: 'checkin', filter: { prefix: 'PI', status: 'out' } });
  assert.equal(ci.data.detail.admitted, 12);
  assert.equal((await list('prefix=PI&status=in')).data.total, 12);
  const again = await bulk({ action: 'checkin', filter: { prefix: 'PI' } });
  assert.equal(again.data.detail.admitted, 0, 'already-in tickets are not admitted twice');
  assert.equal(again.data.detail.alreadyIn, 12);
  assert.equal((await bulk({ action: 'reset', filter: { prefix: 'PI' } })).data.affected, 12);
  assert.equal((await list('prefix=PI&status=in')).data.total, 0);

  // safety: validation, event scoping, permissions
  assert.equal((await bulk({ action: 'explode', ids: ids3 })).status, 400);
  assert.equal((await bulk({ action: 'void', ids: [] })).status, 400);
  assert.equal((await bulk({ action: 'void' })).status, 400, 'needs ids or a filter');
  const foreign = (await call(`/api/events/${ctx.event}/tickets?limit=2`, { token: ctx.admin })).data.tickets.map((t) => t.id);
  assert.equal((await bulk({ action: 'void', ids: foreign })).data.affected, 0, 'ids from another event are ignored');
  assert.equal((await bulk({ action: 'void', ids: ids3 }, ctx.zzgate_c)).status, 403, 'scanners cannot run bulk actions');

  // delete a few and confirm they are gone
  const bd = (await list('prefix=BD')).data.tickets.slice(0, 2).map((t) => t.id);
  assert.equal((await bulk({ action: 'delete', ids: bd })).data.affected, 2);
  assert.equal((await list('prefix=BD')).data.total, 3);
  const logs = await call(`/api/logs?action=TICKETS_BULK&eventId=${E}`, { token: ctx.admin });
  assert.ok(logs.data.logs.length >= 5, 'bulk actions are audited');
});

test('prefix filter: "_" is literal, and asterisk-wrapped legacy codes group under their real letters', { skip: !PASS }, async () => {
  const E = ctx.event2;
  const rows = ['ticket_code,attendee_name,ticket_type', 'A_5,Underscore,Single', 'AB100,Letters,Single', 'XY123,Legacy,Single'];
  const fd = new FormData();
  fd.append('file', new Blob([rows.join('\n')], { type: 'text/csv' }), 'prefix.csv');
  assert.equal((await fetch(`${BASE}/api/events/${E}/tickets/upload`, { method: 'POST', headers: { authorization: `Bearer ${ctx.admin}` }, body: fd })).status, 201);

  const list = (qs) => call(`/api/events/${E}/tickets?limit=200&${qs}`, { token: ctx.admin });
  const a = await list('prefix=A_');
  assert.deepEqual(a.data.tickets.map((t) => t.ticket_code), ['A_5'], 'the underscore matches only a real "_", not "any character" (AB100 must not match)');

  // Older imports stored Code39 start/stop asterisks: "*XY123*". Scanning ignores them, so filters and groups must too.
  const { supabase } = await import('../src/lib/supabase.js');
  const t = (await list('search=XY123')).data.tickets[0];
  const upd = await supabase.from('tickets').update({ ticket_code: '*XY123*' }).eq('id', t.id);
  assert.equal(upd.error, null);
  const pf = await call(`/api/events/${E}/tickets/prefixes?len=2`, { token: ctx.admin });
  const names = pf.data.prefixes.map((x) => x.prefix);
  assert.ok(names.includes('XY'), 'grouped under XY');
  assert.ok(!names.some((n) => n.startsWith('*')), 'no group starts with an asterisk');
  const found = await list('prefix=xy');
  assert.deepEqual(found.data.tickets.map((x) => x.ticket_code), ['*XY123*'], 'found by its real first letters');
  const scan = await call('/api/checkin', { token: ctx.zzgate_c, method: 'POST', body: { ticketCode: 'XY123', eventId: E, gateId: 'Gate C' } });
  assert.equal(scan.status, 200, 'and it still scans as XY123');
});

test('whatsapp tickets: DAN code, group scan, validation, admin only, void', { skip: !PASS }, async () => {
  const issue = (body, token = ctx.admin) => call(`/api/events/${ctx.event2}/tickets/whatsapp`, { token, method: 'POST', body });
  const scan = (code) => call('/api/checkin', { token: ctx.zzgate_c, method: 'POST', body: { ticketCode: code, eventId: ctx.event2, gateId: 'Gate C' } });

  const a = await issue({ attendeeName: 'Wanda Buyer', phone: '98765 43210', ticketType: 'Single', quantity: 3, price: 249 });
  assert.equal(a.status, 201);
  const t = a.data.ticket;
  assert.match(t.ticket_code, /^DAN\d{2}-[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(t.source, 'whatsapp');
  assert.equal(t.buyer_phone, '919876543210', 'a bare 10-digit number gets the Indian country code');
  assert.equal(Number(t.price), 249);
  assert.equal(t.people_override, 3, '3 persons on a 1-person type is stored as an override');
  assert.equal(a.data.people, 3);
  assert.ok(a.data.event.name && a.data.event.id === ctx.event2, 'the event is returned for drawing the ticket');

  // the type's own group size is not stored as an override
  const couple = await issue({ attendeeName: 'Cy Couple', phone: '+91 91234 56780', ticketType: 'Duo', quantity: 2 });
  assert.equal(couple.status, 201, JSON.stringify(couple.data));
  assert.equal(couple.data.ticket.people_override, null);

  // the gate accepts the code, also with the Code 39 asterisks a scanner may include; one scan admits all 3
  const s = await scan(`*${t.ticket_code}*`);
  assert.equal(s.status, 200);
  assert.equal(s.data.people, 3);
  assert.equal((await scan(t.ticket_code)).status, 409, 'used up after one scan');

  // listing + search by phone
  const list = await call(`/api/events/${ctx.event2}/tickets/whatsapp?search=${encodeURIComponent('98765')}`, { token: ctx.admin });
  assert.equal(list.status, 200);
  assert.ok(list.data.tickets.some((x) => x.id === t.id));
  assert.ok(list.data.tickets.every((x) => x.source === 'whatsapp'));

  // "sent" stamp
  const sent = await call(`/api/events/${ctx.event2}/tickets/${couple.data.ticket.id}/sent`, { token: ctx.admin, method: 'POST' });
  assert.equal(sent.status, 200);
  assert.ok(sent.data.lastSentAt);

  // validation
  assert.equal((await issue({ attendeeName: '', phone: '9876543210' })).status, 400, 'name required');
  assert.equal((await issue({ attendeeName: 'X', phone: '12345' })).status, 400, 'phone too short');
  assert.equal((await issue({ attendeeName: 'X', phone: '9876543210', quantity: 0 })).status, 400);
  assert.equal((await issue({ attendeeName: 'X', phone: '9876543210', quantity: 501 })).status, 400);
  assert.equal((await issue({ attendeeName: 'X', phone: '9876543210', price: -5 })).status, 400);
  assert.equal((await issue({ attendeeName: 'X', phone: '9876543210', ticketType: 'Nonexistent' })).status, 400);
  assert.equal((await issue({ attendeeName: 'X', phone: '9876543210' }, ctx.zzgate_c)).status, 403, 'scanners cannot issue tickets');

  // a voided WhatsApp ticket is refused at the gate
  const v = await issue({ attendeeName: 'Vera Void', phone: '9876543211', ticketType: 'Single' });
  await call(`/api/events/${ctx.event2}/tickets/${v.data.ticket.id}`, { token: ctx.admin, method: 'PATCH', body: { status: 'void', voidReason: 'Refunded' } });
  const refused = await scan(v.data.ticket.ticket_code);
  assert.equal(refused.status, 409);
  assert.equal(refused.data.reason, 'VOID');
});

test('roles: a user can hold several; distributors only send WhatsApp tickets', { skip: !PASS }, async () => {
  const mk = async (username, roles) => {
    const u = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username, password: 'pass-1234', displayName: username, roles } });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    ctx.users.push(u.data.user.id);
    const l = await call('/api/auth/login', { method: 'POST', body: { username, password: 'pass-1234' } });
    return { id: u.data.user.id, token: l.data.token, user: l.data.user };
  };
  const dist1 = await mk('zzdist_a', ['distributor']);
  const dist2 = await mk('zzdist_b', ['distributor']);
  const both = await mk('zzboth', ['scanner', 'distributor']);
  assert.deepEqual(dist1.user.roles, ['distributor']);
  assert.equal(dist1.user.role, 'distributor');
  assert.deepEqual(both.user.roles, ['scanner', 'distributor']);

  const ev = ctx.event2;
  const issue = (u, name) => call(`/api/events/${ev}/tickets/whatsapp`, { token: u.token, method: 'POST', body: { attendeeName: name, phone: '9876500000', ticketType: 'Single' } });

  // a distributor can issue, list only their own, and stamp "sent"
  const t1 = await issue(dist1, 'Dist One Buyer');
  assert.equal(t1.status, 201);
  assert.equal(t1.data.ticket.issued_by, dist1.id);
  const t2 = await issue(dist2, 'Dist Two Buyer');
  assert.equal(t2.status, 201);
  const mine = await call(`/api/events/${ev}/tickets/whatsapp`, { token: dist1.token });
  assert.equal(mine.status, 200);
  assert.ok(mine.data.tickets.length >= 1 && mine.data.tickets.every((t) => t.issued_by === dist1.id), 'only their own tickets');
  assert.equal((await call(`/api/events/${ev}/tickets/${t2.data.ticket.id}/sent`, { token: dist1.token, method: 'POST' })).status, 404, 'cannot stamp another distributor\'s ticket');
  assert.equal((await call(`/api/events/${ev}/tickets/${t1.data.ticket.id}/sent`, { token: dist1.token, method: 'POST' })).status, 200);

  // ...and nothing else: no scanning, no barcode admin, no manifest/stats, no users, no logs
  const scan = await call('/api/checkin', { token: dist1.token, method: 'POST', body: { ticketCode: t1.data.ticket.ticket_code, eventId: ev, gateId: 'X' } });
  assert.equal(scan.status, 403, 'a distributor cannot scan');
  assert.equal((await call(`/api/events/${ev}/tickets`, { token: dist1.token })).status, 403);
  assert.equal((await call(`/api/events/${ev}/tickets/${t1.data.ticket.id}`, { token: dist1.token, method: 'PATCH', body: { status: 'void' } })).status, 403, 'cannot void');
  assert.equal((await call(`/api/events/${ev}/manifest`, { token: dist1.token })).status, 403);
  assert.equal((await call(`/api/events/${ev}/stats`, { token: dist1.token })).status, 403);
  assert.equal((await call('/api/users', { token: dist1.token })).status, 403);
  assert.equal((await call('/api/checkin/history', { token: dist1.token })).status, 403);
  assert.equal((await call('/api/events', { token: dist1.token })).status, 200, 'the event list is needed to pick an event');

  // both roles: can scan AND send
  const dual = await issue(both, 'Dual Buyer');
  assert.equal(dual.status, 201);
  const dualScan = await call('/api/checkin', { token: both.token, method: 'POST', body: { ticketCode: dual.data.ticket.ticket_code, eventId: ev, gateId: 'Gate D' } });
  assert.equal(dualScan.status, 200, 'scanner + distributor can scan');

  // the admin sees every distributor's tickets, with who issued them
  const all = await call(`/api/events/${ev}/tickets/whatsapp?limit=100`, { token: ctx.admin });
  const names = all.data.tickets.map((t) => t.issued_by_name);
  assert.ok(names.includes('zzdist_a') && names.includes('zzdist_b') && names.includes('zzboth'));
  assert.ok(all.data.tickets.some((t) => t.issuer?.username === 'zzdist_a'), 'the issuer username is included for the admin');
  const barcodes = await call(`/api/events/${ev}/tickets?search=Dist`, { token: ctx.admin });
  assert.ok(barcodes.data.tickets.some((t) => t.issuer?.username === 'zzdist_a'), 'also in the Barcodes list');

  // role administration: add/remove roles, validation, last admin protected
  const up = await call(`/api/users/${dist1.id}`, { token: ctx.admin, method: 'PATCH', body: { roles: ['scanner', 'distributor'] } });
  assert.equal(up.status, 200);
  assert.deepEqual(up.data.user.roles, ['scanner', 'distributor']);
  assert.equal((await call('/api/checkin', { token: dist1.token, method: 'POST', body: { ticketCode: 'NOPE', eventId: ev, gateId: 'X' } })).status, 404, 'new role applies immediately (ticket just not found, not forbidden)');
  assert.equal((await call(`/api/users/${dist1.id}`, { token: ctx.admin, method: 'PATCH', body: { roles: [] } })).status, 400);
  assert.equal((await call(`/api/users/${dist1.id}`, { token: ctx.admin, method: 'PATCH', body: { roles: ['wizard'] } })).status, 400);
  const legacy = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username: 'zzlegacy', password: 'pass-1234', displayName: 'L', role: 'scanner' } });
  assert.equal(legacy.status, 201, 'the older single "role" field still works');
  ctx.users.push(legacy.data.user.id);
  assert.deepEqual(legacy.data.user.roles, ['scanner']);
});

test('event admins: run only their own events; masters run everything', { skip: !PASS }, async () => {
  const A = ctx.event, B = ctx.event2;
  const mk = async (username, body) => {
    const u = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username, password: 'pass-1234', displayName: username, ...body } });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    ctx.users.push(u.data.user.id);
    const l = await call('/api/auth/login', { method: 'POST', body: { username, password: 'pass-1234' } });
    return { id: u.data.user.id, token: l.data.token, user: l.data.user };
  };
  const adminA = await mk('zzevadm_a', { memberships: [{ eventId: A, role: 'admin' }] });
  const mixed = await mk('zzevmixed', { memberships: [{ eventId: A, role: 'admin' }, { eventId: B, role: 'scanner' }] });
  assert.equal(adminA.user.isMaster, false);
  assert.deepEqual(adminA.user.memberships, [{ eventId: A, role: 'admin' }]);

  // events: only the ones they hold a role on
  const evs = await call('/api/events', { token: adminA.token });
  assert.deepEqual(evs.data.events.map((e) => e.id), [A]);
  assert.ok((await call('/api/events', { token: ctx.admin })).data.events.length >= 2, 'a master sees every event');

  // inside their event: the whole admin toolbox
  assert.equal((await call(`/api/events/${A}/tickets`, { token: adminA.token })).status, 200);
  assert.equal((await call(`/api/events/${A}/stats`, { token: adminA.token })).status, 200);
  assert.equal((await call(`/api/events/${A}/report`, { token: adminA.token })).status, 200);
  assert.equal((await call(`/api/events/${A}/manifest`, { token: adminA.token })).status, 200);
  assert.equal((await call(`/api/events/${A}`, { token: adminA.token, method: 'PATCH', body: { venue: 'Edited by event admin' } })).status, 200);
  const made = await call(`/api/events/${A}/tickets`, { token: adminA.token, method: 'POST', body: { ticketCode: 'EVA001', attendeeName: 'X', ticketType: 'Single' } });
  assert.equal(made.status, 201);

  // outside it: nothing
  for (const [path, method] of [[`/api/events/${B}/tickets`, 'GET'], [`/api/events/${B}/stats`, 'GET'], [`/api/events/${B}/report`, 'GET'], [`/api/events/${B}/manifest`, 'GET'], [`/api/events/${B}/tickets/whatsapp`, 'GET'], [`/api/events/${B}`, 'PATCH']]) {
    assert.equal((await call(path, { token: adminA.token, method, body: method === 'PATCH' ? { venue: 'x' } : undefined })).status, 403, `${method} ${path} must be refused`);
  }
  assert.equal((await call('/api/events', { token: adminA.token, method: 'POST', body: { name: 'ZZ nope' } })).status, 403, 'event admins cannot create events');
  assert.equal((await call(`/api/events/${A}`, { token: adminA.token, method: 'DELETE' })).status, 403, 'nor delete them');

  // people: only their own event's, and only in their event
  const list = await call('/api/users', { token: adminA.token });
  assert.equal(list.status, 200);
  const seen = list.data.users.map((u) => u.username);
  assert.ok(seen.includes('zzevadm_a') && seen.includes('zzevmixed'));
  assert.ok(!seen.includes('zzgate_c'), 'people of other events are invisible');
  assert.ok(list.data.users.every((u) => !u.isMaster && u.memberships.every((m) => m.eventId === A)), 'memberships on other events are hidden');

  const sc = await call('/api/users', { token: adminA.token, method: 'POST', body: { username: 'zzev_scan', password: 'pass-1234', displayName: 'ZZ EV SCAN', memberships: [{ eventId: A, role: 'scanner' }] } });
  assert.equal(sc.status, 201, JSON.stringify(sc.data));
  ctx.users.push(sc.data.user.id);
  assert.equal((await call('/api/users', { token: adminA.token, method: 'POST', body: { username: 'zzev_bad1', password: 'pass-1234', displayName: 'x', memberships: [{ eventId: B, role: 'scanner' }] } })).status, 403, 'cannot add people to other events');
  assert.equal((await call('/api/users', { token: adminA.token, method: 'POST', body: { username: 'zzev_bad2', password: 'pass-1234', displayName: 'x', isMaster: true } })).status, 403, 'cannot create masters');
  assert.equal((await call('/api/users', { token: adminA.token, method: 'POST', body: { username: 'zzev_bad3', password: 'pass-1234', displayName: 'x', globalRoles: ['scanner'] } })).status, 403, 'cannot create all-event roles');

  const scanLogin = await call('/api/auth/login', { method: 'POST', body: { username: 'zzev_scan', password: 'pass-1234' } });
  assert.equal(scanLogin.status, 200);
  const sTok = scanLogin.data.token;
  assert.equal(scanLogin.data.user.assignedEventId, A, 'a one-event gate is branded with its event');
  assert.equal((await call('/api/checkin', { token: sTok, method: 'POST', body: { ticketCode: 'EVA001', eventId: A, gateId: 'G' } })).status, 200, 'their scanner scans their event');
  assert.equal((await call('/api/checkin', { token: sTok, method: 'POST', body: { ticketCode: 'OFF001', eventId: B, gateId: 'G' } })).status, 403, 'but not another event');

  // another event's people are untouchable; password reset works for people who work only on their events
  const gateC = (await call('/api/users?search=zzgate_c', { token: ctx.admin })).data.users[0];
  assert.ok(gateC && gateC.memberships.every((m) => m.eventId === B), 'zzgate_c works on the other event');
  assert.equal((await call(`/api/users/${gateC.id}`, { token: adminA.token, method: 'PATCH', body: { password: 'hacked123' } })).status, 404, 'a user of another event is not found');
  assert.equal((await call(`/api/users/${gateC.id}`, { token: adminA.token, method: 'DELETE' })).status, 404);
  assert.equal((await call(`/api/users/${sc.data.user.id}`, { token: adminA.token, method: 'PATCH', body: { password: 'new-pass-1' } })).status, 200);
  assert.equal((await call(`/api/users/${mixed.id}`, { token: adminA.token, method: 'PATCH', body: { password: 'new-pass-1' } })).status, 403, 'a person who also works on another event: ask a master');
  assert.equal((await call(`/api/users/${sc.data.user.id}`, { token: adminA.token, method: 'PATCH', body: { isMaster: true } })).status, 403);

  // mixed user: admin of A, scanner (only) at B
  assert.equal((await call(`/api/events/${A}/tickets`, { token: mixed.token })).status, 200);
  assert.equal((await call(`/api/events/${B}/tickets`, { token: mixed.token })).status, 403, 'only a scanner at B: no ticket admin there');
  assert.equal((await call(`/api/events/${B}/manifest`, { token: mixed.token })).status, 200, 'but scanning data yes');

  // removing a person from the event: the mixed user keeps event B, the scanner (nothing else left) is deleted
  const rm1 = await call(`/api/users/${mixed.id}`, { token: adminA.token, method: 'DELETE' });
  assert.equal(rm1.status, 200);
  assert.equal(rm1.data.deleted, false);
  assert.equal((await call(`/api/events/${A}/tickets`, { token: mixed.token })).status, 403, 'removal applies immediately');
  assert.equal((await call(`/api/events/${B}/manifest`, { token: mixed.token })).status, 200);
  const rm2 = await call(`/api/users/${sc.data.user.id}`, { token: adminA.token, method: 'DELETE' });
  assert.equal(rm2.data.deleted, true);
  assert.equal((await call('/api/auth/me', { token: sTok })).status, 401);

  // logs: only rows of their own event
  const logs = await call('/api/logs?limit=100', { token: adminA.token });
  assert.equal(logs.status, 200);
  assert.ok(logs.data.logs.length > 0 && logs.data.logs.every((l) => l.event_id === A), 'an event admin only sees their event in the logs');
  assert.equal((await call('/api/conflicts?status=all', { token: adminA.token })).status, 200);

  // a master can grant a membership and it works on the very next request
  assert.equal((await call(`/api/users/${adminA.id}`, { token: ctx.admin, method: 'PATCH', body: { memberships: [{ eventId: A, role: 'admin' }, { eventId: B, role: 'admin' }] } })).status, 200);
  assert.equal((await call(`/api/events/${B}/tickets`, { token: adminA.token })).status, 200, 'new membership applies at once');
  assert.deepEqual((await call('/api/events', { token: adminA.token })).data.events.map((e) => e.id).sort(), [A, B].sort());

  // master flag round trip + a legacy "admin" role is a master
  const m2 = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username: 'zzmaster2', password: 'pass-1234', displayName: 'M2', role: 'admin' } });
  assert.equal(m2.status, 201);
  ctx.users.push(m2.data.user.id);
  assert.equal(m2.data.user.isMaster, true);
});

test('first sign-in: a temporary password must be replaced before anything else works', { skip: !PASS }, async () => {
  const u = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username: 'zztemp_user', password: 'first-pass-1', displayName: 'Temp', roles: ['distributor'], mustChangePassword: true } });
  assert.equal(u.status, 201, JSON.stringify(u.data));
  ctx.users.push(u.data.user.id);
  const login = await call('/api/auth/login', { method: 'POST', body: { username: 'zztemp_user', password: 'first-pass-1' } });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.mustChangePassword, true);
  const t = login.data.token;

  const blocked = await call('/api/events', { token: t });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'PASSWORD_CHANGE_REQUIRED');
  assert.equal((await call('/api/auth/me', { token: t })).data.user.mustChangePassword, true, 'the session itself still works');

  const change = (cur, next) => call('/api/auth/change-password', { token: t, method: 'POST', body: { currentPassword: cur, newPassword: next } });
  assert.equal((await change('wrong-pass', 'brand-new-pass-1')).status, 400, 'wrong current password');
  assert.equal((await change('first-pass-1', 'short')).status, 400, 'too short');
  assert.equal((await change('first-pass-1', 'first-pass-1')).status, 400, 'must differ');
  const ok = await change('first-pass-1', 'brand-new-pass-1');
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.mustChangePassword, false);

  assert.equal((await call('/api/events', { token: t })).status, 200, 'everything works after the change');
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'zztemp_user', password: 'first-pass-1' } })).status, 401, 'the temporary password no longer works');
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { username: 'zztemp_user', password: 'brand-new-pass-1' } })).status, 200);

  // an admin reset can again be temporary
  const reset = await call(`/api/users/${u.data.user.id}`, { token: ctx.admin, method: 'PATCH', body: { password: 'reset-pass-12', mustChangePassword: true } });
  assert.equal(reset.status, 200);
  const again = await call('/api/auth/login', { method: 'POST', body: { username: 'zztemp_user', password: 'reset-pass-12' } });
  assert.equal(again.data.user.mustChangePassword, true);
});

test('ticket link: the drawn ticket is stored behind a public unguessable link used in the WhatsApp message', { skip: !PASS }, async () => {
  const ev = ctx.event2;
  const t1 = await call(`/api/events/${ev}/tickets/whatsapp`, { token: ctx.admin, method: 'POST', body: { attendeeName: 'Link Buyer', phone: '9876511111', ticketType: 'Single' } });
  assert.equal(t1.status, 201);
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(300, 7)]);
  const put = (id, token, body = png, type = 'image/png') => fetch(`${BASE}/api/events/${ev}/tickets/${id}/image`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body });

  const up = await put(t1.data.ticket.id, ctx.admin);
  assert.equal(up.status, 200);
  const { token } = await up.json();
  assert.match(token, /^[A-Za-z0-9_-]{20,40}$/);

  // public: no sign-in needed
  const page = await fetch(`${BASE}/t/${token}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /property="og:image" content="[^"]+\/t\/[A-Za-z0-9_-]+\.png"/, 'link preview image is declared');
  assert.ok(html.includes('Link Buyer'), 'the page title names the guest');
  const img = await fetch(`${BASE}/t/${token}.png`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.compare(Buffer.from(await img.arrayBuffer()), png), 0, 'the same bytes come back');

  // a JPEG (what the app sends: a few hundred KB instead of ~1 MB as PNG) is stored and served with its own type
  const jpg = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(400, 9)]);
  const upJ = await put(t1.data.ticket.id, ctx.admin, jpg, 'image/jpeg');
  assert.equal(upJ.status, 200);
  const jr = await upJ.json();
  assert.equal(jr.ext, 'jpg');
  const jimg = await fetch(`${BASE}/t/${jr.token}.jpg`);
  assert.equal(jimg.headers.get('content-type'), 'image/jpeg');
  assert.match(await (await fetch(`${BASE}/t/${jr.token}`)).text(), /og:image" content="[^"]+\.jpg"/);
  // a 3 MB picture is refused with the real size in the message
  const big = await put(t1.data.ticket.id, ctx.admin, Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(2_700_000, 1)]), 'image/jpeg');
  assert.ok(big.status === 400 || big.status === 413);

  // re-uploading keeps the same link (the buyer's earlier message stays valid)
  assert.equal((await (await put(t1.data.ticket.id, ctx.admin)).json()).token, token);

  // not a PNG / wrong token / unknown token
  assert.equal((await put(t1.data.ticket.id, ctx.admin, Buffer.from('not a png at all, just text'.repeat(10)))).status, 400);
  assert.equal((await fetch(`${BASE}/t/${'x'.repeat(24)}`)).status, 404);
  assert.equal((await fetch(`${BASE}/t/short`)).status, 404);

  // a distributor can only attach images to their own tickets
  const d = await call('/api/users', { token: ctx.admin, method: 'POST', body: { username: 'zzlink_dist', password: 'pass-1234', displayName: 'LD', memberships: [{ eventId: ev, role: 'distributor' }] } });
  ctx.users.push(d.data.user.id);
  const dTok = (await call('/api/auth/login', { method: 'POST', body: { username: 'zzlink_dist', password: 'pass-1234' } })).data.token;
  assert.equal((await put(t1.data.ticket.id, dTok)).status, 404, "not another person's ticket");
  const own = await call(`/api/events/${ev}/tickets/whatsapp`, { token: dTok, method: 'POST', body: { attendeeName: 'Own Buyer', phone: '9876522222', ticketType: 'Single' } });
  assert.equal((await put(own.data.ticket.id, dTok)).status, 200, 'their own ticket works');

  // deleting the ticket removes the link
  await call(`/api/events/${ev}/tickets/${t1.data.ticket.id}`, { token: ctx.admin, method: 'DELETE' });
  assert.equal((await fetch(`${BASE}/t/${token}`)).status, 404, 'the link dies with the ticket');
});

test('cleanup', { skip: !PASS }, async () => {
  for (const id of ctx.users || []) await call(`/api/users/${id}`, { token: ctx.admin, method: 'DELETE' });
  for (const id of [ctx.event, ctx.event2, ctx.event3]) if (id) await call(`/api/events/${id}`, { token: ctx.admin, method: 'DELETE' });
});
