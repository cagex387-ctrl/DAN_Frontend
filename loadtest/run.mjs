#!/usr/bin/env node
// Load / soak test for the gate-scanning backend.
//
//   LOADTEST_ALLOW=1 TEST_ADMIN_PASSWORD=... node loadtest/run.mjs
//
// It talks to whatever database the backend uses (today: the REAL Supabase project), so it:
//   - refuses to start without LOADTEST_ALLOW=1,
//   - works only on its own temporary event "ZZ LOADTEST <time>" with its own 10 gate users and 10,000 tickets,
//   - ALWAYS deletes the event (cascade), the users and the audit-log rows it created, even when it fails,
//   - aborts early if the server starts failing (see ABORT_* below).
//
// What it simulates (all at once): 10 gates scanning continuously (steady, then a "doors open" burst), 30 dashboards
// polling, admin log readers, 10 gate live-streams + 5 admin alert-streams held open, offline queues uploading,
// phones downloading the 10k-ticket manifest, and a 50-way race on a single ticket.
// Afterwards it verifies correctness straight from the database (no double admissions, nothing lost).
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.LOADTEST_URL || 'http://localhost:3001').replace(/\/$/, '');
const PASS = process.env.TEST_ADMIN_PASSWORD;
const ADMIN = process.env.TEST_ADMIN || 'admin';

if (process.env.LOADTEST_ALLOW !== '1') {
  console.error('Refusing to run: this test writes thousands of rows to the REAL database (it cleans up after itself).\nSet LOADTEST_ALLOW=1 to confirm.');
  process.exit(2);
}
if (!PASS) { console.error('Set TEST_ADMIN_PASSWORD'); process.exit(2); }

const CFG = {
  gates: Number(process.env.GATES) || 10,
  tickets: Number(process.env.TICKETS) || 10000,
  steadySec: Number(process.env.STEADY_SEC) || 90,
  burstSec: Number(process.env.BURST_SEC) || 20,
  steadyIntervalMs: 1000,     // one scan per gate per second  = 600 scans/min across 10 gates
  burstIntervalMs: 400,       // "doors open": 2.5 scans/s per gate = 1,500 scans/min across 10 gates
  dashboards: 30, adminReaders: 5, adminStreams: 5,
  offlineGates: 5, offlineScansPerGate: 200,
  serverPid: process.env.SERVER_PID || '',
};
// Scan latency has two parts: the network distance to the database (location dependent) and our server's own overhead.
// The pass/fail targets apply to the OVERHEAD (p95 minus the measured database round trip), so the verdict is fair
// whether this runs on a laptop far from the database or on a server beside it. Raw numbers are reported too.
// Against a remote server the "overhead" also contains that server's own round trip to the database, so its targets are looser.
const isLocal = /\/\/(localhost|127\.0\.0\.1)/.test(BASE);
const TARGETS = isLocal ? { steadyOverheadP95: 300, burstOverheadP95: 700, sseP95: 2000 } : { steadyOverheadP95: 500, burstOverheadP95: 900, sseP95: 2000 };
const ABORT_ERROR_RATE = 0.10;   // stop if >10% of requests fail unexpectedly (after 300 requests)
const ABORT_P95_MS = 5000;

// ── helpers ────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const istDay = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor((p / 100) * arr.length))] : 0);
const fmt = (n) => (Number.isFinite(n) ? n.toFixed(0) : '-');

const metrics = new Map();   // name -> { lat: number[], n, bad, s429, s5xx, net }
function rec(name, ms, status, expected = true) {
  const m = metrics.get(name) || { lat: [], n: 0, bad: 0, s429: 0, s5xx: 0, net: 0 };
  metrics.set(name, m);
  m.n += 1; m.lat.push(ms);
  if (status === 0) m.net += 1;
  else if (status === 429) m.s429 += 1;
  else if (status >= 500) m.s5xx += 1;
  if (!expected) m.bad += 1;
  totalReq += 1;
  if (status === 0 || status >= 500) failedReq += 1;
}
let totalReq = 0, failedReq = 0, aborted = '';

async function http(name, path_, { token, method = 'GET', body, form, expect } = {}) {
  const t0 = performance.now();
  let status = 0; let data = null;
  try {
    const res = await fetch(BASE + path_, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: form ?? (body ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(30_000),
    });
    status = res.status;
    try { data = await res.json(); } catch { /* not JSON */ }
  } catch { status = 0; }
  const ms = performance.now() - t0;
  rec(name, ms, status, expect ? expect.includes(status) : (status >= 200 && status < 300));
  if (!aborted && totalReq > 300 && failedReq / totalReq > ABORT_ERROR_RATE) aborted = `error rate ${(100 * failedReq / totalReq).toFixed(1)}% exceeded ${ABORT_ERROR_RATE * 100}%`;
  return { status, data, ms };
}

// ── state shared by the scenarios ─────────────────────────────────────────
const S = {
  admin: '', eventId: '', users: [], gates: [], tickets: [], pool: [], used: [],
  admittedTickets: new Set(), admittedPeople: 0, expectedFlags: new Set(),
  mismatches: [], tracerSent: new Map(), flagSent: new Map(), pending: 0,
};
const TYPE_MIX = [['Single', 0.55], ['Couple', 0.20], ['Family', 0.10], ['VIP', 0.10], ['Complimentary', 0.05]];
const pickType = () => { let r = Math.random(); for (const [t, p] of TYPE_MIX) { if ((r -= p) < 0) return t; } return 'Single'; };
const PEOPLE = { Single: 1, Couple: 2, Family: 4, VIP: 1, Complimentary: 1 };

let db = null;   // direct DB access for verification + cleanup (the backend's own client)
async function loadDb() {
  process.chdir(path.join(HERE, '..', 'backend'));            // so the backend's dotenv finds backend/.env
  db = (await import('../backend/src/lib/supabase.js')).supabase;
}

// ── setup ──────────────────────────────────────────────────────────────────
async function setup() {
  const login = await http('setup.login', '/api/auth/login', { method: 'POST', body: { username: ADMIN, password: PASS } });
  if (login.status !== 200) throw new Error(`admin login failed (${login.status})`);
  S.admin = login.data.token;

  const ev = await http('setup.event', '/api/events', { token: S.admin, method: 'POST', body: { name: `ZZ LOADTEST ${new Date().toISOString().slice(11, 19)}`, venue: 'Load test', days: [istDay()] } });
  if (ev.status !== 201) throw new Error(`event create failed (${ev.status})`);
  S.eventId = ev.data.event.id;

  // 10,000 tickets through the real CSV import (2 files of 5,000 rows = under the 5 MB upload limit)
  const codes = [];
  for (let i = 0; i < CFG.tickets; i += 5000) {
    const rows = ['ticket_code,attendee_name,ticket_type'];
    for (let j = i; j < Math.min(i + 5000, CFG.tickets); j++) {
      const code = `LT${String(j + 1).padStart(6, '0')}`;
      const type = pickType();
      codes.push({ code, type });
      rows.push(`${code},Guest ${j + 1},${type}`);
    }
    const fd = new FormData();
    fd.append('file', new Blob([rows.join('\n')], { type: 'text/csv' }), 'load.csv');
    const up = await http('setup.import(5000 rows)', `/api/events/${S.eventId}/tickets/upload`, { token: S.admin, method: 'POST', form: fd });
    if (up.status !== 201 || up.data.imported !== Math.min(5000, CFG.tickets - i)) throw new Error(`import failed: ${up.status} ${JSON.stringify(up.data)}`);
  }
  S.tickets = codes;
  S.pool = codes.map((c) => c.code).sort(() => Math.random() - 0.5);
  S.typeOf = new Map(codes.map((c) => [c.code, c.type]));

  for (let g = 1; g <= CFG.gates; g++) {
    const username = `ltgate${String(g).padStart(2, '0')}`;
    const name = `GATE ${String(g).padStart(2, '0')}`;
    const u = await http('setup.user', '/api/users', { token: S.admin, method: 'POST', body: { username, password: 'load-test-pass-1', displayName: name, role: 'scanner', assignedEventId: S.eventId } });
    if (u.status !== 201) throw new Error(`user create failed (${u.status}) ${JSON.stringify(u.data)}`);
    S.users.push({ id: u.data.user.id, username, name });
    const l = await http('setup.login', '/api/auth/login', { method: 'POST', body: { username, password: 'load-test-pass-1' } });
    if (l.status !== 200) throw new Error(`gate login failed (${l.status})`);
    S.gates.push({ name, token: l.data.token, scanned: [] });
  }
}

// ── scenario: one gate scanning ───────────────────────────────────────────
let phase = 'steady';
async function scan(gate, code, expectStatus, tag) {
  const sentAt = performance.now();
  if (tag?.tracer) S.tracerSent.set(code, sentAt);
  if (tag?.flagKey) S.flagSent.set(tag.flagKey, sentAt);
  const r = await http(`scan.${phase}`, '/api/checkin', { token: gate.token, method: 'POST', body: { ticketCode: code, eventId: S.eventId, gateId: gate.name, scanId: randomUUID() }, expect: [expectStatus] });
  if (r.status !== expectStatus && r.status !== 0 && r.status !== 429 && r.status < 500) S.mismatches.push({ code, gate: gate.name, expected: expectStatus, got: r.status, data: r.data });
  return r;
}

async function gateLoop(gate, untilFn) {
  while (!aborted && !untilFn()) {
    const interval = phase === 'burst' ? CFG.burstIntervalMs : CFG.steadyIntervalMs;
    const started = performance.now();
    const roll = Math.random();
    const mine = gate.scanned;
    const others = S.used.filter((u) => u.gate !== gate.name);
    if (roll < 0.80 || (!mine.length && !others.length)) {                 // fresh ticket
      const code = S.pool.pop();
      if (!code) break;
      const r = await scan(gate, code, 200);
      if (r.status === 200) { mine.push(code); S.used.push({ code, gate: gate.name }); S.admittedTickets.add(code); S.admittedPeople += r.data.people ?? 0; }
    } else if (roll < 0.92 && mine.length) {                               // same counter again -> plain duplicate
      await scan(gate, mine[Math.floor(Math.random() * mine.length)], 409);
    } else if (roll < 0.97 && others.length) {                             // a DIFFERENT counter -> duplicate + flag
      const u = others[Math.floor(Math.random() * others.length)];
      const key = `${u.code}|${gate.name}`;
      S.expectedFlags.add(key);
      await scan(gate, u.code, 409, { flagKey: key });
    } else {                                                                // unknown code
      await scan(gate, `NOPE${Math.floor(Math.random() * 1e6)}`, 404);
    }
    const wait = interval - (performance.now() - started) + (Math.random() * 120 - 60);
    if (wait > 0) await sleep(wait);
  }
}

// ── scenario: dashboards, admin readers, manifest, streams ────────────────
async function poller(name, fn, everyMs, untilFn) {
  await sleep(Math.random() * everyMs);
  while (!aborted && !untilFn()) { const t0 = performance.now(); await fn(); await sleep(Math.max(0, everyMs - (performance.now() - t0))); }
}

function openStream(path_, token, onMsg, state) {
  const ctrl = new AbortController();
  (async () => {
    try {
      const res = await fetch(BASE + path_, { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal });
      if (res.status !== 200) { state.failed = res.status; return; }
      state.open = true;
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const name = chunk.match(/^event: (.*)$/m)?.[1]; const data = chunk.match(/^data: (.*)$/m)?.[1];
          if (name && data) { try { onMsg(name, JSON.parse(data), performance.now()); } catch { /* bad frame */ } }
        }
      }
    } catch { /* aborted */ }
  })();
  return () => ctrl.abort();
}

// ── scenario: contention + offline queues ─────────────────────────────────
async function contention() {
  const code = S.pool.pop();
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => {
    const gate = S.gates[i % S.gates.length];
    return http('contention.scan', '/api/checkin', { token: gate.token, method: 'POST', body: { ticketCode: code, eventId: S.eventId, gateId: gate.name }, expect: [200, 409] }).then((r) => ({ r, gate }));
  }));
  const winner = results.find((x) => x.r.status === 200);
  S.contention = { code, ok: results.filter((x) => x.r.status === 200).length, dup: results.filter((x) => x.r.status === 409).length, other: results.filter((x) => ![200, 409].includes(x.r.status)).length };
  if (S.contention.ok === 1) { S.admittedTickets.add(code); S.admittedPeople += winner.r.data.people ?? 0; }
  // every OTHER counter that lost the race scanned a used ticket -> exactly one open flag per counter (even with 5 simultaneous scans each)
  for (const x of results) if (x.r.status === 409 && winner && x.gate.name !== winner.gate.name) S.expectedFlags.add(`${code}|${x.gate.name}`);
}

async function offlineUploads() {
  await Promise.all(S.gates.slice(0, CFG.offlineGates).map(async (gate) => {
    const scans = [];
    for (let i = 0; i < CFG.offlineScansPerGate; i++) {
      const code = S.pool.pop();
      if (code) scans.push({ scanId: randomUUID(), ticketCode: code, eventId: S.eventId, gateId: gate.name, scannedAt: new Date().toISOString() });
    }
    for (let i = 0; i < scans.length; i += 100) {
      const batch = scans.slice(i, i + 100);
      const r = await http('sync(100 offline scans)', '/api/checkin/sync', { token: gate.token, method: 'POST', body: { scans: batch } });
      if (r.status === 200) {
        r.data.results.forEach((x, k) => {
          if (x.result === 'ok') { S.admittedTickets.add(batch[k].ticketCode); S.admittedPeople += PEOPLE[S.typeOf.get(batch[k].ticketCode)] ?? 1; }
          else S.mismatches.push({ offline: true, code: batch[k].ticketCode, result: x.result });
        });
      }
    }
  }));
}

// ── server memory sampling (optional, Windows/Linux) ──────────────────────
function rssMb(pid) {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
      const m = out.match(/"([\d,. ]+) K"\s*$/m);
      return m ? Number(m[1].replace(/[^\d]/g, '')) / 1024 : null;
    }
    return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024;
  } catch { return null; }
}

// ── verification straight from the database ───────────────────────────────
async function verify() {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });

  const entries = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('ticket_entries').select('ticket_id, day, people').eq('event_id', S.eventId).range(from, from + 999);
    if (error) throw error;
    entries.push(...data);
    if (data.length < 1000) break;
  }
  const perTicket = new Map();
  for (const e of entries) perTicket.set(e.ticket_id, (perTicket.get(e.ticket_id) || 0) + 1);
  const dupes = [...perTicket.values()].filter((n) => n > 1).length;
  const tickets = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('tickets').select('id, ticket_code, ticket_type, checked_in').eq('event_id', S.eventId).range(from, from + 999);
    if (error) throw error;
    tickets.push(...data);
    if (data.length < 1000) break;
  }
  const dailyOf = new Set(['VIP', 'Complimentary']);
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const onceTwice = [...perTicket].filter(([id, n]) => n > 1 && !dailyOf.has(byId.get(id)?.ticket_type)).length;
  const usedDb = new Set(tickets.filter((t) => t.checked_in).map((t) => t.ticket_code));

  add('no ticket admitted twice (once-type tickets have at most 1 entry)', onceTwice === 0, `${onceTwice} violations`);
  add('entries per (ticket, day) unique', dupes === 0 || [...perTicket.values()].every((n) => n <= 1), `${dupes} tickets with >1 entry (only daily passes can, across days; test runs in one day)`);
  add('database entries == tickets the API said "admitted"', entries.length === S.admittedTickets.size, `db=${entries.length} api=${S.admittedTickets.size}`);
  add('people admitted in DB == people reported by the API', entries.reduce((s, e) => s + e.people, 0) === S.admittedPeople, `db=${entries.reduce((s, e) => s + e.people, 0)} api=${S.admittedPeople}`);
  add('every admitted ticket is checked_in in DB and vice versa', [...S.admittedTickets].every((c) => usedDb.has(c)) && usedDb.size === S.admittedTickets.size, `checked_in=${usedDb.size}`);
  add('50-way race on one ticket: exactly one winner', S.contention?.ok === 1 && S.contention?.other === 0, JSON.stringify(S.contention));
  add('scan outcomes matched expectations (200 / 409 / 404)', S.mismatches.length === 0, `${S.mismatches.length} mismatches ${JSON.stringify(S.mismatches.slice(0, 3))}`);

  await sleep(2500); // flag rows are written asynchronously right after the scan response
  const { count } = await db.from('offline_conflicts').select('id', { count: 'exact', head: true }).eq('event_id', S.eventId).eq('kind', 'two_counters');
  add('different-counter scans were flagged (one open flag per ticket+counter)', count === S.expectedFlags.size, `flags=${count} expected=${S.expectedFlags.size}`);

  const stats = await http('stats(verify)', `/api/events/${S.eventId}/stats`, { token: S.admin });
  add('dashboard numbers match: peopleIn and tickets used', stats.data?.peopleIn === S.admittedPeople && stats.data?.checkedIn === S.admittedTickets.size, `peopleIn=${stats.data?.peopleIn} checkedIn=${stats.data?.checkedIn}`);
  return checks;
}

// ── cleanup (always) ──────────────────────────────────────────────────────
async function cleanup() {
  const steps = [];
  try {
    if (S.eventId) { const r = await http('cleanup', `/api/events/${S.eventId}`, { token: S.admin, method: 'DELETE', expect: [200, 404] }); steps.push(`event ${r.status}`); }
    for (const u of S.users) await http('cleanup', `/api/users/${u.id}`, { token: S.admin, method: 'DELETE', expect: [200, 404] });
    steps.push(`${S.users.length} users`);
    if (db) {
      if (S.eventId) await db.from('audit_logs').delete().eq('event_id', S.eventId);
      await db.from('audit_logs').delete().like('actor_name', 'GATE %').like('message', '%ltgate%');
      await db.from('audit_logs').delete().like('message', '%ltgate%');
      await db.from('audit_logs').delete().like('message', '%ZZ LOADTEST%');
      steps.push('audit rows');
      const left = await db.from('events').select('id', { count: 'exact', head: true }).like('name', 'ZZ LOADTEST%');
      const usersLeft = await db.from('app_users').select('id', { count: 'exact', head: true }).like('username', 'ltgate%');
      steps.push(`leftover events=${left.count} users=${usersLeft.count}`);
    }
  } catch (e) { steps.push(`cleanup error: ${e.message}`); }
  return steps.join(', ');
}

// ── main ──────────────────────────────────────────────────────────────────
const t0 = Date.now();
let checks = []; let cleanupInfo = ''; let crashed = null; let rtt = 0;
let floor = 0;   // what is subtracted from scan latency: the DB round trip (local run) or the network round trip to the server (remote run)
let floorLabel = 'DB round trip';
const rss = [];
try {
  await loadDb();
  { // baseline: how long does ONE trivial database query take from here? (median of 10)
    const samples = [];
    for (let i = 0; i < 10; i++) { const a = performance.now(); await db.from('events').select('id').limit(1); samples.push(performance.now() - a); }
    samples.sort((a, b) => a - b); rtt = samples[5];
    console.log(`Database round trip from this machine: median ${rtt.toFixed(0)} ms`);
  }
  console.log(`Load test against ${BASE}  (${CFG.gates} gates, ${CFG.tickets} tickets, steady ${CFG.steadySec}s + burst ${CFG.burstSec}s)`);
  await setup();
  floor = rtt;
  if (!isLocal) {   // remote: measure the network round trip PC -> server with a cheap authenticated call (no database work)
    const samples = [];
    for (let i = 0; i < 12; i++) { const a = performance.now(); await fetch(BASE + '/api/auth/me', { headers: { authorization: `Bearer ${S.admin}` } }); samples.push(performance.now() - a); }
    samples.sort((a, b) => a - b); floor = samples[6]; floorLabel = 'network round trip to the server';
    console.log(`Network round trip to the server: median ${floor.toFixed(0)} ms`);
  }
  console.log(`Setup done in ${((Date.now() - t0) / 1000).toFixed(1)}s -> event ${S.eventId}`);

  let done = false;
  const finished = () => done;

  // streams: every gate listens to the live feed; admins listen to flags
  const sseLatency = [], flagLatency = [];
  const streamState = [];
  const stops = [];
  S.gates.forEach((g) => {
    const st = {}; streamState.push(st);
    stops.push(openStream(`/api/events/${S.eventId}/live`, g.token, (name, m, now) => {
      if (name === 'ticket' && S.tracerSent.has(m.c) && m.b !== g.name) sseLatency.push(now - S.tracerSent.get(m.c));
    }, st));
  });
  for (let i = 0; i < CFG.adminStreams; i++) {
    const st = {}; streamState.push(st);
    stops.push(openStream('/api/alerts/stream', S.admin, (name, a, now) => {
      const k = `${a.conflict?.ticket_code}|${a.conflict?.second_gate}`;
      if (a.action === 'TICKET_FLAGGED' && S.flagSent.has(k)) flagLatency.push(now - S.flagSent.get(k));
    }, st));
  }
  await sleep(1500);

  const rssTimer = CFG.serverPid ? setInterval(() => { const v = rssMb(CFG.serverPid); if (v) rss.push(v); }, 5000) : null;

  // background load
  const bg = [];
  for (let i = 0; i < CFG.dashboards; i++) { const g = S.gates[i % S.gates.length]; bg.push(poller('dashboard.stats', () => http('dashboard.stats', `/api/events/${S.eventId}/stats`, { token: g.token }), 3000, finished)); }
  for (let i = 0; i < CFG.adminReaders; i++) {
    bg.push(poller('admin.logs', () => http('admin.logs', '/api/logs?limit=50', { token: S.admin }), 4000, finished));
    bg.push(poller('admin.flags', () => http('admin.flags', '/api/conflicts?status=open', { token: S.admin }), 5000, finished));
  }
  // phones: 3 download the whole manifest at "doors open", all poll the incremental manifest
  bg.push((async () => { await Promise.all(S.gates.slice(0, 3).map(async (g) => {
    let cursor = null;
    for (;;) {
      const qs = cursor ? `?since=${encodeURIComponent(cursor.since)}&after=${cursor.after}` : '';
      const r = await http(cursor ? 'manifest.page' : 'manifest.first-page', `/api/events/${S.eventId}/manifest${qs}`, { token: g.token });
      if (r.status !== 200 || !r.data.more) break;
      cursor = r.data.cursor;
    }
  })); })());
  S.gates.forEach((g) => bg.push(poller('manifest.incremental', () => http('manifest.incremental', `/api/events/${S.eventId}/manifest?since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`, { token: g.token }), 20000, finished)));

  // gates: steady phase, then burst phase
  phase = 'steady';
  const steadyEnd = Date.now() + CFG.steadySec * 1000;
  let burstEnd = steadyEnd;
  const loops = S.gates.map((g) => gateLoop(g, () => Date.now() > burstEnd));
  setTimeout(() => { phase = 'burst'; burstEnd = Date.now() + CFG.burstSec * 1000; console.log('  burst phase: doors open'); }, CFG.steadySec * 1000);
  burstEnd = steadyEnd + CFG.burstSec * 1000;

  // events during the run
  const tracer = setInterval(() => {                                                    // live-propagation probes
    const g = S.gates[Math.floor(Math.random() * S.gates.length)]; const code = S.pool.pop();
    if (code) scan(g, code, 200, { tracer: true }).then((r) => { if (r.status === 200) { S.admittedTickets.add(code); S.admittedPeople += r.data.people ?? 0; g.scanned.push(code); S.used.push({ code, gate: g.name }); } });
  }, 4000);
  setTimeout(() => contention().catch((e) => { S.contention = { error: e.message }; }), Math.floor(CFG.steadySec * 300));
  setTimeout(() => offlineUploads().catch((e) => S.mismatches.push({ offlineError: e.message })), Math.floor(CFG.steadySec * 450));

  await Promise.all(loops);
  clearInterval(tracer);
  await sleep(1500);           // let in-flight tracer scans / stream messages land
  done = true;
  await Promise.all(bg);
  if (rssTimer) clearInterval(rssTimer);
  stops.forEach((s) => s());

  checks = await verify();
  S.sse = { sseLatency: sseLatency.sort((a, b) => a - b), flagLatency: flagLatency.sort((a, b) => a - b), streamFailures: streamState.filter((s) => s.failed || !s.open).length, streams: streamState.length };
} catch (e) {
  crashed = e;
  console.error('TEST ERROR:', e.message);
} finally {
  cleanupInfo = await cleanup();
}

// ── report ────────────────────────────────────────────────────────────────
const rows = [...metrics.entries()].filter(([k]) => !k.startsWith('setup.') && k !== 'cleanup').map(([name, m]) => {
  const lat = [...m.lat].sort((a, b) => a - b);
  return { name, n: m.n, p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: lat[lat.length - 1] || 0, bad: m.bad, s429: m.s429, s5xx: m.s5xx, net: m.net };
}).sort((a, b) => a.name.localeCompare(b.name));
const row = (n) => rows.find((r) => r.name === n);
const steady = row('scan.steady'); const burst = row('scan.burst');
const sse = S.sse?.sseLatency || []; const flags = S.sse?.flagLatency || [];
const total5xx = rows.reduce((s, r) => s + r.s5xx, 0); const totalNet = rows.reduce((s, r) => s + r.net, 0);

const verdicts = [
  ['Steady scan: server overhead p95 < ' + TARGETS.steadyOverheadP95 + ' ms', steady ? steady.p95 - floor < TARGETS.steadyOverheadP95 : false, steady ? `raw p95 ${fmt(steady.p95)} ms - ${floorLabel} ${fmt(floor)} ms = ${fmt(steady.p95 - floor)} ms` : 'no data'],
  ['Burst scan: server overhead p95 < ' + TARGETS.burstOverheadP95 + ' ms', burst ? burst.p95 - floor < TARGETS.burstOverheadP95 : false, burst ? `raw p95 ${fmt(burst.p95)} ms - ${floorLabel} ${fmt(floor)} ms = ${fmt(burst.p95 - floor)} ms` : 'no data'],
  ['No 5xx / network failures', total5xx + totalNet === 0, `${total5xx} 5xx, ${totalNet} network`],
  ['Live stream propagation p95 < ' + TARGETS.sseP95 + ' ms', sse.length > 0 && pct(sse, 95) < TARGETS.sseP95, sse.length ? `${fmt(pct(sse, 95))} ms over ${sse.length} deliveries` : 'no deliveries'],
  ['All streams stayed connected', (S.sse?.streamFailures ?? 1) === 0, `${S.sse?.streamFailures ?? '?'} of ${S.sse?.streams ?? '?'} failed`],
  ...checks.map((c) => ['DB check: ' + c.name, c.ok, c.detail]),
];
const pass = !crashed && !aborted && verdicts.every((v) => v[1]);

const when = new Date().toISOString();
const lines = [];
lines.push(`# Load test report`, '', `Run: ${when}  |  target: ${BASE}  |  duration: ${((Date.now() - t0) / 1000).toFixed(0)} s`, '',
  isLocal
    ? `Database round trip from the machine running the backend: **${fmt(rtt)} ms** (median of 10 trivial queries). Every scan needs at least one round trip, so this is the floor for scan latency; deploy the backend next to the database to remove it.`
    : `Network round trip from this PC to the server: **${fmt(floor)} ms**. Scan time above that is the server's own work plus its round trip to the database (this PC's own distance to the database was ${fmt(rtt)} ms, for reference).`, '',
  `Scenario: ${CFG.gates} gates (steady ${CFG.steadySec}s at ${Math.round(60000 / CFG.steadyIntervalMs)} scans/min/gate, then ${CFG.burstSec}s burst at ${Math.round(60000 / CFG.burstIntervalMs)}/min/gate), ${CFG.tickets} tickets, ` +
  `${CFG.dashboards} dashboard pollers, ${CFG.adminReaders} admin log/flag readers, ${CFG.gates} gate live-streams + ${CFG.adminStreams} admin streams, ${CFG.offlineGates} gates uploading ${CFG.offlineScansPerGate} offline scans, 3 full + periodic incremental manifest pulls, a 50-way race.`, '',
  `**Result: ${pass ? 'PASS' : 'FAIL'}**${aborted ? `  (aborted: ${aborted})` : ''}${crashed ? `  (error: ${crashed.message})` : ''}`, '',
  '## Verdicts', '', '| Check | Result | Detail |', '|---|---|---|', ...verdicts.map((v) => `| ${v[0]} | ${v[1] ? 'PASS' : '**FAIL**'} | ${v[2]} |`), '',
  '## Latency (ms)', '', '| Endpoint | Requests | p50 | p95 | p99 | max | unexpected | 429 | 5xx | net err |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...rows.map((r) => `| ${r.name} | ${r.n} | ${fmt(r.p50)} | ${fmt(r.p95)} | ${fmt(r.p99)} | ${fmt(r.max)} | ${r.bad} | ${r.s429} | ${r.s5xx} | ${r.net} |`), '',
  '## Live propagation', '',
  `- Admission -> other gates' phones: ${sse.length ? `p50 ${fmt(pct(sse, 50))} ms, p95 ${fmt(pct(sse, 95))} ms, max ${fmt(sse[sse.length - 1])} ms (${sse.length} deliveries)` : 'no data'}`,
  `- Different-counter scan -> admin flag alert: ${flags.length ? `p50 ${fmt(pct(flags, 50))} ms, p95 ${fmt(pct(flags, 95))} ms (${flags.length} alerts)` : 'no data'}`,
  ...(rss.length ? [`- Backend memory (RSS): start ${rss[0].toFixed(0)} MB, peak ${Math.max(...rss).toFixed(0)} MB, end ${rss[rss.length - 1].toFixed(0)} MB`] : ['- Backend memory: not sampled (set SERVER_PID to sample)']), '',
  '## Totals', '', `- Admitted tickets: ${S.admittedTickets?.size ?? 0}, people admitted: ${S.admittedPeople ?? 0}`, `- Requests: ${totalReq}`, `- Cleanup: ${cleanupInfo}`, '');
fs.writeFileSync(path.join(HERE, 'REPORT.md'), lines.join('\n'));

console.log('\n' + lines.join('\n'));
process.exit(pass ? 0 : 1);
