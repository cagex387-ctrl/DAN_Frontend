import { useState, useEffect, useRef, useCallback } from 'react';
import { api } from '../lib/api';
import { openStream } from '../lib/sse';
import * as db from '../lib/offline';

/**
 * Keeps this phone's offline ticket cache and the database in tight, two-way sync.
 *
 *  PUSH  scans captured offline are uploaded the moment connectivity returns (online event, tab focus,
 *        a 4s retry tick while anything is pending) - idempotent, so retries never double-count.
 *  PULL  a live server-sent-event stream delivers every admission by other gates and every admin change
 *        within about a second; an incremental manifest pull (only rows changed since the last cursor)
 *        catches up after reconnects and runs every 20s as a safety net.
 *  RULES the same entry rules as the database (people per scan, once vs daily, event days) are applied locally.
 */
export default function useOfflineSync(eventId, userId) {
  const [state, setState] = useState({ reachable: navigator.onLine, cached: 0, pending: 0, syncing: false, ready: false, lastSync: null, conflicts: [] });
  const patch = useCallback((p) => setState((s) => ({ ...s, ...p })), []);

  const rulesRef = useRef(null);
  const pendingRef = useRef(0);
  const pulling = useRef(false);
  const flushing = useRef(false);

  const refreshPending = useCallback(async () => {
    if (!db.offlineSupported() || !userId) return 0;
    const n = await db.pendingCount(userId);
    pendingRef.current = n;
    patch({ pending: n });
    return n;
  }, [userId, patch]);

  // ── PULL: incremental manifest ─────────────────────────────────────────
  const pull = useCallback(async ({ full = false } = {}) => {
    if (!eventId || !db.offlineSupported() || pulling.current) return;
    pulling.current = true;
    try {
      // An incremental pull can't see deletions. The server sends its ticket count; if ours differs, a delete
      // (or any drift) happened while we were disconnected, so we rebuild the cache once from scratch.
      for (let attempt = full ? 1 : 0; attempt < 2; attempt++) {
        if (attempt === 1) { await db.clearEventTickets(eventId); await db.setMeta(`cursor:${eventId}`, null); }
        let cursor = await db.getMeta(`cursor:${eventId}`);
        let serverTotal = null;
        for (;;) {
          const qs = cursor ? `?since=${encodeURIComponent(cursor.since)}&after=${cursor.after}` : '';
          const page = await api.get(`/api/events/${eventId}/manifest${qs}`, { timeout: 30000 });
          await db.saveManifest(eventId, page.tickets);
          rulesRef.current = page.rules;
          await db.setMeta(`rules:${eventId}`, page.rules);
          serverTotal = page.total;
          if (page.cursor) { cursor = page.cursor; await db.setMeta(`cursor:${eventId}`, cursor); }
          if (!page.more) break;
        }
        if (attempt === 1 || serverTotal == null || (await db.countTickets(eventId)) === serverTotal) break;
      }
      patch({ reachable: true, ready: true, cached: await db.countTickets(eventId), lastSync: Date.now() });
    } catch (e) {
      if (e.status === 0) patch({ reachable: false });
    } finally {
      pulling.current = false;
    }
  }, [eventId, patch]);

  // ── PUSH: upload the offline queue ─────────────────────────────────────
  const flush = useCallback(async () => {
    if (!db.offlineSupported() || !userId || flushing.current) return;
    flushing.current = true;
    patch({ syncing: true });
    try {
      for (;;) {
        const batch = await db.pendingScans(userId, 100);
        if (!batch.length) break;
        const r = await api.post('/api/checkin/sync', {
          scans: batch.map(({ scanId, ticketCode, eventId: ev, gateId, scannedAt }) => ({ scanId, ticketCode, eventId: ev, gateId, scannedAt })),
        }, { timeout: 30000 });

        const finished = [];
        const problems = [];
        for (const res of r.results) {
          const item = batch.find((b) => b.scanId === res.scanId);
          if (!item || res.result === 'retry') continue;   // transient server error: keep it queued
          finished.push(item.scanId);
          await db.settleLocalDay(item.eventId, item.ticketCode, item.day);
          // The server refused something this phone admitted offline (e.g. another gate used the ticket first).
          if (res.result !== 'ok') problems.push({ code: item.ticketCode, result: res.result, at: item.scannedAt });
        }
        await db.ackScans(finished);
        if (problems.length) setState((s) => ({ ...s, conflicts: [...s.conflicts, ...problems].slice(-20) }));
        if (!finished.length) break;                        // only retries left: try again on the next tick
      }
      patch({ reachable: true });
    } catch (e) {
      if (e.status === 0) patch({ reachable: false });
    } finally {
      flushing.current = false;
      patch({ syncing: false });
      if ((await refreshPending()) === 0) pull();           // queue empty: reconcile with the server's view
    }
  }, [userId, patch, refreshPending, pull]);

  // ── Lifecycle: load cache, then keep both directions in sync ───────────
  useEffect(() => {
    if (!eventId || !userId || !db.offlineSupported()) return undefined;
    let alive = true;

    (async () => {
      rulesRef.current = await db.getMeta(`rules:${eventId}`);
      const cached = await db.countTickets(eventId);
      if (alive) patch({ cached, ready: !!rulesRef.current && cached > 0 });
      await refreshPending();
      flush();
      pull();
    })();
    navigator.storage?.persist?.();                          // ask the browser not to evict the offline cache

    const onOnline = () => { patch({ reachable: true }); flush().then(() => pull()); };   // instant upload on reconnect
    const onOffline = () => patch({ reachable: false });
    const onVisible = () => { if (!document.hidden) { flush(); pull(); } };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);

    const retry = setInterval(() => { if (!document.hidden && pendingRef.current > 0) flush(); }, 4000);
    const safety = setInterval(() => { if (!document.hidden) pull(); }, 20000);

    // Live stream: other gates' admissions and admin edits arrive within ~1s.
    let wasDown = false;
    const stop = openStream(`/api/events/${eventId}/live`, {
      onState: (connected) => {
        if (connected) { patch({ reachable: true }); if (wasDown) { flush(); pull(); } wasDown = false; } // catch up on what we missed
        else wasDown = true;
      },
      onEvent: (name, m) => {
        if (name === 'ticket') db.applyLive(eventId, m);
        else if (name === 'resync') pull({ full: !!m.full });
      },
    });

    return () => {
      alive = false;
      stop();
      clearInterval(retry);
      clearInterval(safety);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [eventId, userId, patch, pull, flush, refreshPending]);

  // ── Keep the cache in step with answers the server gives while online ──
  const noteServer = useCallback((data) => {
    if (!eventId || !data?.ticketCode || !db.offlineSupported()) return;
    const duplicate = data.reason === 'ALREADY_CHECKED_IN';
    if (!data.valid && !duplicate) return;
    db.applyLive(eventId, {
      c: data.ticketCode, n: data.attendeeName, t: data.ticketType, a: data.checkedInAt, b: data.checkedInBy,
      day: data.valid || data.scope === 'today' ? data.day : undefined,
    }).catch(() => {});
  }, [eventId]);

  // ── Decide a scan locally (used when the network is down) ──────────────
  const scanOffline = useCallback(async ({ code, gate, scanId }) => {
    const rules = rulesRef.current;
    if (!db.offlineSupported() || !rules || (await db.countTickets(eventId)) === 0) {
      return { ok: false, data: { reason: 'NOT_CACHED', message: 'Offline, and no ticket list is saved on this phone yet. Connect once to download it.' } };
    }
    const rec = await db.getTicket(eventId, code);
    const now = new Date();
    const r = db.decide(rules, rec, now);
    const info = { ticketCode: r.ticketCode, attendeeName: r.attendeeName, ticketType: r.ticketType, people: r.people, perks: r.perks, mode: r.mode, day: r.day, offline: true };

    if (r.outcome === 'ok') {
      await db.putTicket({
        ...rec, i: true, a: now.toISOString(), b: gate,
        d: [...new Set([...(rec.d || []), r.day])].sort(), pd: [...new Set([...(rec.pd || []), r.day])],
      });
      await db.enqueue({ scanId, userId, eventId, ticketCode: rec.c, gateId: gate, scannedAt: now.toISOString(), day: r.day, ts: now.getTime() });
      pendingRef.current += 1;
      patch({ pending: pendingRef.current });
      return { ok: true, data: { valid: true, message: 'Check-in successful', ...info } };
    }
    if (r.outcome === 'duplicate') {
      return { ok: false, data: { valid: false, reason: 'ALREADY_CHECKED_IN', scope: r.scope, message: r.scope === 'today' ? 'Already entered today' : 'This ticket has already been used', checkedInAt: r.checkedInAt, checkedInBy: r.checkedInBy, ...info } };
    }
    if (r.outcome === 'void') {
      return { ok: false, data: { valid: false, reason: 'VOID', message: 'Cancelled / refunded', ...info } };
    }
    if (r.outcome === 'wrong_day') {
      return { ok: false, data: { valid: false, reason: 'WRONG_DAY', message: 'Not valid today', validDays: r.validDays, ...info } };
    }
    return { ok: false, data: { valid: false, reason: 'NOT_FOUND', message: 'Ticket not found for this event', offline: true } };
  }, [eventId, userId, patch]);

  const syncNow = useCallback(async () => { await flush(); await pull(); }, [flush, pull]);
  const dismissConflicts = useCallback(() => patch({ conflicts: [] }), [patch]);

  return { ...state, scanOffline, noteServer, syncNow, flush, dismissConflicts };
}
