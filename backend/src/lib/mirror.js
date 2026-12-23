import { supabase } from './supabase.js';
import { config } from '../config.js';
import { audit } from './audit.js';
import { serviceAccount, ensureTab, appendRows } from './google.js';
import { fmtMinor } from './club.js';

// Ships the club mirror outbox to a Google Sheet.
//
// The design constraint that shapes everything here: THE FLOOR MUST NEVER WAIT ON GOOGLE. A top-up
// in front of a guest cannot be slower, or fail, because a spreadsheet API in another continent is
// having a bad minute. So the database writes the outbox row inside the money transaction (see
// 20261026000000_club_mirror.sql) and this reads it afterwards, out of band. An outage abroad
// becomes a growing `pending` count on the Set-up screen instead of a failed sale.
//
// WHAT IS DELIBERATELY NOT MIRRORED: guest phone numbers. The outbox payload does not carry them at
// all, which is a stronger guarantee than a flag that could be flipped by accident - a spreadsheet
// is shared by link far more casually than a database is, and a venue's phone book leaking is a
// different order of problem from its takings being readable.

const HEADER = [
  'at', 'night', 'club', 'what', 'table', 'card', 'guest',
  'amount', 'balance after', 'spendable after', 'method', 'by', 'note', 'items', 'ref',
];

// What each outbox kind is called in the sheet. Plain words: this is read by an owner, not by a
// developer grepping for an enum.
const WHAT = {
  topup: 'Top-up',
  bill: 'Billed',
  refund: 'Closed (unused)',
  adjust: 'Correction',
  order: 'Served',
  void: 'Cancelled',
};

/** Is the mirror configured at all? Absent credentials means "not switched on", not an error. */
export function mirrorConfig() {
  let sa = null;
  let error = '';
  try { sa = serviceAccount(); } catch (e) { error = e.message; }
  const m = config.mirror;
  return {
    ...m,
    enabled: !!(sa && m.sheetId) && m.on,
    sa,
    serviceAccountEmail: sa?.client_email || '',
    error,
  };
}

/** Names of the clubs, so a sheet covering several venues can be read a column at a time. */
const clubNames = new Map();
async function clubName(id) {
  if (clubNames.has(id)) return clubNames.get(id);
  const { data } = await supabase.from('clubs').select('name').eq('id', id).maybeSingle();
  const name = data?.name || id;
  clubNames.set(id, name);
  return name;
}

/**
 * The items on an order, which the trigger could not see: `club_order_add` writes the order row
 * first and its items second, so a row-level AFTER INSERT trigger on club_orders runs before they
 * exist. They are immutable once written, and this runs seconds later, so reading them here is
 * safe - and it is the difference between "₹2,140 served to Rohit" and knowing what it was.
 */
async function itemsFor(orderIds) {
  const out = new Map();
  if (!orderIds.length) return out;
  const { data, error } = await supabase.from('club_order_items')
    .select('order_id, name, qty').in('order_id', orderIds);
  if (error) throw error;
  for (const r of data) {
    const list = out.get(r.order_id) || [];
    list.push(`${r.qty}× ${r.name}`);
    out.set(r.order_id, list);
  }
  return out;
}

/** One outbox row as a row of the sheet. */
function toRow(o, { club, night, items }) {
  const p = o.payload || {};
  return [
    // ISO, not a localised string: a sheet sorts and filters text, and a column of "5/12/2026" is
    // ambiguous to half the world and unsortable to all of it.
    new Date(o.occurred_at).toISOString(),
    night || '',
    club,
    WHAT[o.kind] || o.kind,
    p.tableLabel || '',
    p.cardCode || '',
    p.guestName || '',
    // Signed, in major units, so the amount column can simply be summed in the sheet.
    p.amountMinor === undefined || p.amountMinor === null ? '' : fmtMinor(p.amountMinor),
    p.balanceAfterMinor === undefined || p.balanceAfterMinor === null ? '' : fmtMinor(p.balanceAfterMinor),
    p.availableAfterMinor === undefined || p.availableAfterMinor === null ? '' : fmtMinor(p.availableAfterMinor),
    p.method || '',
    p.actorName || '',
    p.note || '',
    items || '',
    String(p.ref ?? ''),
  ];
}

let tabReady = false;

/**
 * One pass: claim a batch, ship it, ack it. Returns how many rows were sent.
 *
 * Claim-then-ack rather than send-then-mark-in-the-same-query, because the only two failure modes
 * worth designing for are "Google was unreachable" and "this process died mid-send". The first acks
 * nothing and the row is retried on backoff; the second leaves the row claimed for a minute and
 * then it comes back by itself. The cost is that a crash between a successful append and the ack
 * duplicates one batch in the sheet - which is the right way round for an append-only log, where a
 * repeated line is noticed and a missing one is not.
 */
export async function flushOnce(cfg = mirrorConfig()) {
  if (!cfg.enabled) return 0;

  const { data: rows, error } = await supabase.rpc('club_mirror_claim', { p_limit: cfg.batch });
  if (error) throw error;
  if (!rows?.length) return 0;

  const ids = rows.map((r) => r.id);
  try {
    if (!tabReady) {
      await ensureTab(cfg.sa, cfg.sheetId, cfg.tab, HEADER);
      tabReady = true;
    }

    // The night each row belongs to, read in one query rather than one per row.
    const sessionIds = [...new Set(rows.map((r) => r.session_id).filter(Boolean))];
    const nights = new Map();
    if (sessionIds.length) {
      const { data: ss, error: sErr } = await supabase.from('club_sessions')
        .select('id, business_date').in('id', sessionIds);
      if (sErr) throw sErr;
      for (const s of ss) nights.set(s.id, s.business_date);
    }

    const orderIds = rows.filter((r) => r.kind === 'order' || r.kind === 'void')
      .map((r) => r.payload?.ref).filter(Boolean);
    const items = await itemsFor(orderIds);

    const out = [];
    for (const r of rows) {
      out.push(toRow(r, {
        club: await clubName(r.club_id),
        night: nights.get(r.session_id),
        items: (items.get(r.payload?.ref) || []).join(', '),
      }));
    }

    await appendRows(cfg.sa, cfg.sheetId, cfg.tab, out);
    await supabase.rpc('club_mirror_ack', { p_ids: ids });
    return out.length;
  } catch (e) {
    // The tab check is re-run after any failure: a 404 on append is usually somebody renaming or
    // deleting the tab, and caching "it exists" through that would retry forever.
    tabReady = false;
    await supabase.rpc('club_mirror_fail', { p_ids: ids, p_error: e.message }).catch(() => {});
    throw e;
  }
}

let timer = null;
let lastAlertAt = 0;

/**
 * Run the mirror on a loop. Started from index.js; silent and harmless when unconfigured.
 *
 * setTimeout re-armed after each pass rather than setInterval: a slow pass must not overlap the
 * next one, and two overlapping passes would each claim a batch and append them out of order.
 */
export function startMirror() {
  const cfg = mirrorConfig();
  if (cfg.error) {
    console.error('[mirror] credentials are set but unusable:', cfg.error);
    audit('MIRROR_ERROR', { level: 'error', message: `Club mirror credentials unusable: ${cfg.error}` });
    return;
  }
  if (!cfg.enabled) {
    console.log('[mirror] off (set GOOGLE_SERVICE_ACCOUNT_JSON and CLUB_MIRROR_SHEET_ID to switch it on)');
    return;
  }
  console.log(`[mirror] on — every ${Math.round(cfg.intervalMs / 1000)}s into "${cfg.tab}" as ${cfg.serviceAccountEmail}`);

  let failures = 0;
  const tick = async () => {
    try {
      let sent = 0;
      // Drain rather than one batch per tick, so a night that accumulated during an outage catches
      // up in one pass instead of over the next hour. Bounded, so a tick always ends.
      for (let i = 0; i < 20; i++) {
        const n = await flushOnce(cfg);
        sent += n;
        if (n < cfg.batch) break;
      }
      if (sent) console.log(`[mirror] ${sent} row${sent === 1 ? '' : 's'} mirrored`);
      failures = 0;
    } catch (e) {
      failures++;
      console.error(`[mirror] ${e.message}`);
      // Logged once, then not again for an hour: a sheet that has been un-shared would otherwise
      // write a line to the audit log every fifteen seconds all night.
      if (failures === 3 && Date.now() - lastAlertAt > 3_600_000) {
        lastAlertAt = Date.now();
        audit('MIRROR_ERROR', {
          level: 'error',
          message: `Club mirror has failed ${failures} times running: ${e.message}`,
        });
      }
    } finally {
      timer = setTimeout(tick, cfg.intervalMs);
      timer.unref?.();
    }
  };
  timer = setTimeout(tick, 3_000);   // let the server finish starting first
  timer.unref?.();

  // Daily, and only in production: on a developer's machine this would delete rows somebody is
  // still looking at.
  if (config.isProd) {
    const prune = setInterval(() => {
      supabase.rpc('club_mirror_prune', { p_days: cfg.keepDays })
        .catch((e) => console.error('[mirror] prune:', e.message));
    }, 24 * 60 * 60 * 1000);
    prune.unref?.();
  }
}

export const stopMirror = () => { if (timer) clearTimeout(timer); timer = null; };
