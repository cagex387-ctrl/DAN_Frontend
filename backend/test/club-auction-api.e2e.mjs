// The silent auction over HTTP, both halves: staff running it, and a guest bidding from a phone.
//
//   node --test backend/test/club-auction-api.e2e.mjs      (needs the backend running on TEST_URL)
//
// club-auction.e2e.mjs proves the database functions. This proves the things that only exist above
// them and cannot be seen from SQL:
//
//   * a guest gets in with nothing but a table QR and a card, and gets a token that is NOT a staff
//     token - the one mistake in this feature that would be worth exploiting;
//   * a bid placed on a phone reaches the live stream, which is what the screen in the room reads;
//   * the guest surface leaks no card code and no phone number.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';

const envPath = path.join(import.meta.dirname, '..', '.env');
const env = Object.fromEntries(
  (fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '')
    .split('\n').map((l) => l.trim().match(/^([A-Z_]+)=(.*)$/)).filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
);
const URL_ = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
const BASE = process.env.TEST_URL || `http://127.0.0.1:${env.PORT || 3001}`;
const DBH = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const rep = { Prefer: 'return=representation' };
const R = (rupees) => rupees * 100;

async function db(method, p, body, extra) {
  const res = await fetch(URL_ + p, {
    method, headers: { ...DBH, ...extra }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return text.trim() ? JSON.parse(text) : null;
}

/** An API call that returns both the status and the parsed body. */
async function api(token, method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, data };
}


/** Read an SSE stream in the background, the way the big screen does. Returns what arrived. */
function readEvents(token, url) {
  const ctrl = new AbortController();
  const got = [];
  const done = (async () => {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
      signal: ctrl.signal,
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done: fin } = await reader.read();
        if (fin) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const name = chunk.match(/^event: (.*)$/m)?.[1];
          const data = chunk.match(/^data: (.*)$/m)?.[1];
          if (name && data) got.push({ name, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted when the test is finished with it */ }
  })();
  // Wait for something to actually arrive rather than sleeping a guessed number of milliseconds.
  // A fixed sleep passes alone and fails the moment the suite runs the other files alongside it.
  const until = async (pred, ms = 10000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred(got)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  return { got, until, stop: async () => { ctrl.abort(); await done; } };
}

let reachable = false;
try { reachable = (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(3000) })).ok; } catch { /* down */ }
const skip = !URL_ || !KEY ? 'no Supabase credentials in backend/.env'
  : !reachable ? `no backend running on ${BASE}` : false;

test('silent auction over HTTP', { skip }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const PASS = `Zz-${randomUUID().slice(0, 12)}`;
  const hash = await bcrypt.hash(PASS, 10);

  const [club] = await db('POST', '/rest/v1/clubs', { name: `ZZ auction api ${tag}` }, rep);
  const [admin] = await db('POST', '/rest/v1/app_users', {
    username: `zzauc_admin_${tag}`, password_hash: hash, display_name: 'ZZ auction admin',
    role: 'scanner', roles: ['scanner'], must_change_password: false,
  }, rep);
  await db('POST', '/rest/v1/club_members', [{ user_id: admin.id, club_id: club.id, role: 'admin' }]);

  const login = await api(null, 'POST', '/api/auth/login', { username: admin.username, password: PASS });
  assert.equal(login.status, 200, 'the admin can sign in');
  const TOKEN = login.data.token;

  try {
    // ── the room ─────────────────────────────────────────────────────────
    await db('POST', '/rest/v1/rpc/club_tables_seed', { p_club: club.id, p_spec: [{ seats: 4, count: 1, prefix: 'Q' }] });
    const [table] = await db('GET', `/rest/v1/club_tables?club_id=eq.${club.id}&select=id,label,bid_token`);

    const seat = async (code, name) => {
      const r = await db('POST', '/rest/v1/rpc/club_card_assign', {
        p_club: club.id, p_table: table.id, p_code: code, p_force: false, p_actor_name: 'admin',
      });
      // Table cards are Gold, and only Gold cards take part in the auction.
      await db('PATCH', `/rest/v1/club_cards?id=eq.${r.card.id}`, { guest_name: name, guest_phone: '9876500123', tier: 'gold' });
      return r.card.id;
    };
    const ROHIT = await seat('ZZQ-1', 'Rohit Sharma');
    const MEERA = await seat('ZZQ-2', 'Meera Iyer');

    // ── staff build and open a lot ───────────────────────────────────────
    let LOT;
    await t.test('an admin builds a queue and opens a lot', async () => {
      const made = await api(TOKEN, 'POST', `/api/clubs/${club.id}/auctions`,
        { title: 'ZZ api auction', snipeSeconds: 5 });
      assert.equal(made.status, 201);
      const AUCTION = made.data.auction.id;

      const lot = await api(TOKEN, 'POST', `/api/clubs/${club.id}/auctions/${AUCTION}/lots`,
        { title: 'ZZ Hamper', startMinor: R(500), incrementMinor: R(100), description: 'A nice hamper' });
      assert.equal(lot.status, 201);
      assert.equal(lot.data.lot.startMinor, R(500));
      LOT = lot.data.lot.id;

      const opened = await api(TOKEN, 'POST', `/api/clubs/${club.id}/lots/${LOT}/open`, { seconds: 300 });
      assert.equal(opened.status, 200);
      assert.equal(opened.data.lot.status, 'live');

      // A silly window is refused rather than quietly clamped - 2 seconds is a typo, not a choice.
      const silly = await api(TOKEN, 'POST', `/api/clubs/${club.id}/lots/${LOT}/open`, { seconds: 2 });
      assert.equal(silly.status, 400);
    });

    // ── a guest gets in ──────────────────────────────────────────────────
    let BID1;
    await t.test('a guest scans the table QR and their card, and is in', async () => {
      const bad = await api(null, 'POST', '/api/bid/session', { tableToken: 'x'.repeat(32), cardCode: 'ZZQ-1' });
      assert.equal(bad.status, 400, 'a token that is not 32 hex is refused before it reaches the database');

      const wrong = await api(null, 'POST', '/api/bid/session',
        { tableToken: randomUUID().replace(/-/g, ''), cardCode: 'ZZQ-1' });
      assert.equal(wrong.status, 404, 'a well-formed token for no table is refused');

      const s = await api(null, 'POST', '/api/bid/session', { tableToken: table.bid_token, cardCode: 'ZZQ-1' });
      assert.equal(s.status, 200);
      assert.ok(s.data.token, 'a bidding token comes back');
      assert.equal(s.data.guest.tableLabel, table.label);
      assert.equal(s.data.lot.title, 'ZZ Hamper');
      assert.equal(s.data.lot.nextMinor, R(500));
      BID1 = s.data.token;

      // An unknown card and an unseatable one give the SAME answer, so the page cannot be used to
      // discover which card codes exist.
      const unknown = await api(null, 'POST', '/api/bid/session', { tableToken: table.bid_token, cardCode: 'ZZQ-NOPE' });
      assert.equal(unknown.status, 403);
      assert.match(unknown.data.error, /ask a member of staff/i);
    });

    await t.test('a bidding token is not a staff token, and a staff token is not a bidding one', async () => {
      // The whole point of `kind` on the JWT. Both directions, because either one being wrong is a
      // hole: a guest reading the club's takings, or a card code being accepted as a login.
      for (const p of [
        `/api/clubs/${club.id}/overview`,
        `/api/clubs/${club.id}/report`,
        `/api/clubs/${club.id}/guests`,
        '/api/auth/me',
      ]) {
        const r = await api(BID1, 'GET', p);
        assert.equal(r.status, 401, `a bidding token must not open ${p}`);
      }
      const staffOnGuest = await api(TOKEN, 'GET', '/api/bid/state');
      assert.equal(staffOnGuest.status, 401, 'a staff token is not a bidding session');
    });

    await t.test('the guest surface gives away no card code and no phone number', async () => {
      const s = await api(BID1, 'GET', '/api/bid/state');
      assert.equal(s.status, 200);
      const body = JSON.stringify(s.data);
      assert.ok(!body.includes('ZZQ-1'), 'no card code reaches the guest page');
      assert.ok(!body.includes('9876500123'), 'no phone number reaches the guest page');

      // Nor the card id. It unlocks nothing on its own - bidding needs the card CODE - but left in,
      // one phone could tell that the same stranger is top of lot 3 and of lot 7. The server works
      // out `winning` instead, which is the only part of it that is the guest's business.
      assert.ok(s.data.lot, 'a lot is up');
      assert.ok(!('highCardId' in s.data.lot), 'the winning card id is not handed to a guest');
      assert.equal(typeof s.data.winning, 'boolean', 'the guest is told whether they are winning');
      assert.ok(!body.includes(ROHIT) && !body.includes(MEERA), 'no card id anywhere in the guest payload');
    });

    await t.test('a lot takes three pictures and refuses a fourth', async () => {
      // A data URL whose bytes really start like a PNG: the route checks the bytes, not the label.
      const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const px = (c) => `data:image/png;base64,${Buffer.concat([PNG_SIG, Buffer.from(`png-${c}-padding`)]).toString('base64')}`;
      const add = (c) => api(TOKEN, 'POST', `/api/clubs/${club.id}/lots/${LOT}/images`, { imageB64: px(c) });

      const ids = [];
      for (const c of ['a', 'b', 'c']) {
        const r = await add(c);
        assert.equal(r.status, 201, 'three pictures are allowed');
        ids.push(r.data.image.id);
      }
      // An SVG is a document that can run script, so it never gets in - whatever it calls itself.
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
      for (const label of ['image/svg+xml', 'image/png']) {
        const bad = await api(TOKEN, 'POST', `/api/clubs/${club.id}/lots/${LOT}/images`, { imageB64: `data:${label};base64,${svg}` });
        assert.equal(bad.status, 400, `an SVG labelled ${label} is refused`);
      }
      const fourth = await add('d');
      assert.equal(fourth.status, 409, 'the fourth is refused, and says why');
      assert.match(fourth.data.error, /3 pictures/);

      // The ids reach the lot in order, and the bytes are fetched separately - never inline.
      const auctionId = (await api(TOKEN, 'GET', `/api/clubs/${club.id}/auctions`)).data.auctions[0].id;
      const lot = (await api(TOKEN, 'GET', `/api/clubs/${club.id}/auctions/${auctionId}`)).data
        .auction.lots.find((l) => l.id === LOT);
      assert.deepEqual(lot.imageIds, ids, 'the lot carries its picture ids, in order');
      assert.equal(lot.hasImage, true);
      assert.ok(!JSON.stringify(lot).includes('base64'), 'no picture bytes ride along in the lot JSON');

      const bytes = await fetch(`${BASE}/api/clubs/${club.id}/lots/${LOT}/images/${ids[1]}`,
        { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(bytes.status, 200);
      const got = Buffer.from(await bytes.arrayBuffer());
      assert.equal(got.subarray(8).toString(), 'png-b-padding', 'the right picture comes back');
      assert.equal(bytes.headers.get('content-type'), 'image/png');
      assert.equal(bytes.headers.get('x-content-type-options'), 'nosniff');

      // Removing one leaves the rest, in order.
      assert.equal((await api(TOKEN, 'DELETE', `/api/clubs/${club.id}/lots/${LOT}/images/${ids[0]}`)).status, 200);
      const after = (await api(TOKEN, 'GET', `/api/clubs/${club.id}/lots/${LOT}/images`)).data.images;
      assert.deepEqual(after.map((i) => i.id), ids.slice(1));
    });

    await t.test('a table calling for service needs no card, and four taps are one call', async () => {
      // No bidding token anywhere in this test: the whole point is that asking for a waiter does
      // not require a guest to identify themselves first.
      const call = () => api(null, 'POST', '/api/bid/service', { tableToken: table.bid_token });

      const first = await call();
      assert.equal(first.status, 200);
      assert.equal(first.data.already, false, 'the first tap raises it');
      assert.equal(first.data.tableLabel, table.label);

      for (let i = 0; i < 3; i += 1) {
        const again = await call();
        assert.equal(again.status, 200);
        assert.equal(again.data.already, true, 'an impatient guest does not raise a second call');
      }

      const open = await api(TOKEN, 'GET', `/api/clubs/${club.id}/service-calls`);
      assert.equal(open.status, 200);
      const mine = open.data.calls.filter((c) => c.tableId === table.id);
      assert.equal(mine.length, 1, 'four taps, one row on the floor');

      // A token nobody printed gets the same answer as a table that does not exist.
      const bogus = await api(null, 'POST', '/api/bid/service', { tableToken: 'f'.repeat(32) });
      assert.equal(bogus.status, 404);

      assert.equal((await api(TOKEN, 'POST', `/api/clubs/${club.id}/service-calls/${mine[0].id}/ack`)).status, 200);
      const cleared = await api(TOKEN, 'GET', `/api/clubs/${club.id}/service-calls`);
      assert.equal(cleared.data.calls.filter((c) => c.tableId === table.id).length, 0, 'answering clears it');
      // And it cannot be answered twice - two waiters both walking over is fine, two rows is not.
      assert.equal((await api(TOKEN, 'POST', `/api/clubs/${club.id}/service-calls/${mine[0].id}/ack`)).status, 404);
    });

    await t.test('a table can ask the auction team for help, apart from the waiters', async () => {
      const help = await api(null, 'POST', '/api/bid/service', { tableToken: table.bid_token, kind: 'auction' });
      assert.equal(help.status, 200, JSON.stringify(help.data));
      assert.equal(help.data.already, false);
      // A waiter call open at the same time is a different call, not "already".
      const waiter = await api(null, 'POST', '/api/bid/service', { tableToken: table.bid_token });
      assert.equal(waiter.data.already, false, 'help with the auction does not block asking for a drink');

      const panel = await api(TOKEN, 'GET', `/api/clubs/${club.id}/auction/help`);
      assert.equal(panel.status, 200);
      const mine = panel.data.calls.filter((c) => c.tableId === table.id);
      assert.equal(mine.length, 1, 'the auction panel shows the table');
      const floor = await api(TOKEN, 'GET', `/api/clubs/${club.id}/service-calls`);
      assert.equal(floor.data.calls.filter((c) => c.tableId === table.id).length, 1, 'the floor sees only the waiter call');

      // The floor's call cannot be cleared from the auction panel.
      const floorCall = floor.data.calls.find((c) => c.tableId === table.id);
      assert.equal((await api(TOKEN, 'POST', `/api/clubs/${club.id}/auction/help/${floorCall.id}/ack`)).status, 404);
      assert.equal((await api(TOKEN, 'POST', `/api/clubs/${club.id}/auction/help/${mine[0].id}/ack`)).status, 200);
      assert.equal((await api(TOKEN, 'GET', `/api/clubs/${club.id}/auction/help`)).data.calls.length, 0, 'answered');
      await api(TOKEN, 'POST', `/api/clubs/${club.id}/service-calls/${floorCall.id}/ack`);
    });

    await t.test('a problem on a guest phone reaches the auction panel, with the table', async () => {
      const r = await api(BID1, 'POST', '/api/bid/problem', {
        tableToken: table.bid_token, where: 'bid', message: `ZZ could not reach the server ${tag}`, status: 0,
      });
      assert.equal(r.status, 204);
      // Before a card is scanned there is no session - the table alone is enough.
      const pre = await api(null, 'POST', '/api/bid/problem', { tableToken: table.bid_token, where: 'scan card', message: `ZZ card not seated ${tag}` });
      assert.equal(pre.status, 204);
      // The audit write is fire-and-forget, so give it a moment to land.
      let got = [];
      for (let i = 0; i < 20 && got.length < 2; i += 1) {
        await new Promise((res) => setTimeout(res, 250));
        got = (await api(TOKEN, 'GET', `/api/clubs/${club.id}/auction/problems`)).data.problems.filter((p) => p.message.includes(tag));
      }
      assert.equal(got.length, 2, 'both reports are listed');
      assert.ok(got.every((p) => p.tableLabel === table.label), 'each says which table');
      assert.ok(got.some((p) => p.message.includes('Rohit S.')), 'a signed-in guest is named by their public label');
      assert.ok(!JSON.stringify(got).includes('ZZQ-'), 'no card code reaches the panel');

      // "Mark as resolved" takes one off the list; the other stays until it is dealt with.
      const nothing = await api(TOKEN, 'POST', `/api/clubs/${club.id}/auction/problems/resolve`, { ids: [] });
      assert.equal(nothing.status, 400);
      const stranger = await api(TOKEN, 'POST', `/api/clubs/${club.id}/auction/problems/resolve`, { ids: [1] });
      assert.equal(stranger.status, 404, 'an id that is not a problem on this club resolves nothing');
      const one = await api(TOKEN, 'POST', `/api/clubs/${club.id}/auction/problems/resolve`, { ids: [got[0].id] });
      assert.equal(one.status, 200);
      assert.deepEqual(one.data.resolved, [got[0].id]);
      let left = (await api(TOKEN, 'GET', `/api/clubs/${club.id}/auction/problems`)).data.problems.filter((p) => p.message.includes(tag));
      assert.deepEqual(left.map((p) => p.id), [got[1].id], 'only the unresolved one is left');
      await api(TOKEN, 'POST', `/api/clubs/${club.id}/auction/problems/resolve`, { ids: [got[1].id] });
      left = (await api(TOKEN, 'GET', `/api/clubs/${club.id}/auction/problems`)).data.problems.filter((p) => p.message.includes(tag));
      assert.equal(left.length, 0, 'all resolved');
    });

    await t.test('a guest may fetch the lot picture, and only with a bidding session', async () => {
      const st = await api(BID1, 'GET', '/api/bid/state');
      const lotId = st.data.lot.id;

      // No session at all, and a staff token, are both refused: /api/bid/* is one surface with one
      // kind of credential, and the picture must not be the hole in it.
      assert.equal((await api(null, 'GET', `/api/bid/lot/${lotId}/image`)).status, 401,
        'the picture needs a bidding session');
      assert.equal((await api(TOKEN, 'GET', `/api/bid/lot/${lotId}/image`)).status, 401,
        'a staff token is not a bidding session, here either');

      // The lot has pictures by now (the test above put them there), so the guest gets the first
      // one. Fetched with a real request rather than through api(), which parses JSON.
      const first = await fetch(`${BASE}/api/bid/lot/${lotId}/image`, {
        headers: { authorization: `Bearer ${BID1}` },
      });
      assert.equal(first.status, 200, 'a guest may see the lot');
      assert.match(first.headers.get('content-type') || '', /^image\//);

      // A picture id that belongs to no lot of this club is a 404, not a 500 and not somebody
      // else's photograph.
      const nope = await api(BID1, 'GET', `/api/bid/lot/${lotId}/image/${randomUUID()}`);
      assert.equal(nope.status, 404, 'an unknown picture says so');
    });

    // ── bidding, and the live stream ─────────────────────────────────────
    await t.test('a bid from a phone reaches the live stream the screen reads', async () => {
      const auctions = await api(TOKEN, 'GET', `/api/clubs/${club.id}/auctions`);
      const AUCTION = auctions.data.auctions[0].id;

      // Open the staff stream first, the way the big screen would, then bid and read what arrives.
      const ctrl = new AbortController();
      const streamed = [];
      const reading = (async () => {
        const res = await fetch(`${BASE}/api/clubs/${club.id}/auctions/${AUCTION}/live`, {
          headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
          signal: ctrl.signal,
        });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
              const name = chunk.match(/^event: (.*)$/m)?.[1];
              const data = chunk.match(/^data: (.*)$/m)?.[1];
              if (name && data) streamed.push({ name, data: JSON.parse(data) });
            }
          }
        } catch { /* aborted at the end of the test */ }
      })();

      // And a phone's ear on the same bus, so the one bid below proves both halves at once: that
      // the screen is fed, and that what a guest is fed has been stripped on the way out.
      const ear = readEvents(BID1, `${BASE}/api/bid/live`);

      // Give the stream a moment to attach before the bid, or there is nothing listening when it
      // is published and the test races its own setup.
      await new Promise((r) => setTimeout(r, 400));

      const req1 = randomUUID();
      const placed = await api(BID1, 'POST', '/api/bid/place',
        { lotId: LOT, amountMinor: R(500), requestId: req1 });
      assert.equal(placed.status, 200);
      assert.equal(placed.data.winning, true, 'the guest is told they are winning');
      assert.equal(placed.data.bidderLabel, 'Rohit S.');

      // The same tap again - a timeout on venue wifi - is one bid, not two.
      const again = await api(BID1, 'POST', '/api/bid/place',
        { lotId: LOT, amountMinor: R(500), requestId: req1 });
      assert.equal(again.status, 200);
      assert.equal(again.data.retry, true);

      // The guest's copy of that same bid. Stripping the card id from /state while leaving it on
      // the stream would have been no protection at all - the stream is where a phone spends the
      // whole evening. `stop()` in a finally, or a failed assertion leaves the socket open and
      // node never exits.
      try {
        assert.ok(await ear.until((g) => g.some((e) => e.name === 'bid')), 'the bid reaches the phone');
        const mine = ear.got.find((e) => e.name === 'bid');
        const seen = JSON.stringify(ear.got);
        assert.equal(mine.data.amountMinor, R(500), 'the price does reach the phone');
        assert.ok(!('highCardId' in mine.data.lot), 'no winning card id on the guest stream');
        assert.ok(!seen.includes(ROHIT) && !seen.includes(MEERA), 'no card id on the guest stream');
        assert.ok(!seen.includes('ZZQ-'), 'no card code on the guest stream');
        assert.ok(!seen.includes('9876500123'), 'no phone number on the guest stream');
      } finally {
        await ear.stop();
      }

      // Too low is refused with the figure the phone should offer instead.
      const low = await api(BID1, 'POST', '/api/bid/place',
        { lotId: LOT, amountMinor: R(550), requestId: randomUUID() });
      assert.equal(low.status, 409);
      assert.equal(low.data.code, 'too_low');
      assert.equal(low.data.minMinor, R(600));

      // A second guest outbids from their own phone.
      const s2 = await api(null, 'POST', '/api/bid/session', { tableToken: table.bid_token, cardCode: 'ZZQ-2' });
      const out = await api(s2.data.token, 'POST', '/api/bid/place',
        { lotId: LOT, amountMinor: R(600), requestId: randomUUID() });
      assert.equal(out.status, 200);
      assert.equal(out.data.winning, true);

      // And the first guest is now told they are not.
      const back = await api(BID1, 'GET', '/api/bid/state');
      assert.equal(back.data.winning, false);
      assert.equal(back.data.lot.highBidder, 'Meera I.');
      assert.equal(back.data.mine.length, 1, 'their own bid is still theirs to see');

      await new Promise((r) => setTimeout(r, 500));
      ctrl.abort();
      await reading;

      const bids = streamed.filter((m) => m.name === 'bid');
      assert.ok(bids.length >= 2, `the stream carried the bids, got ${JSON.stringify(streamed.map((m) => m.name))}`);
      assert.equal(bids[0].data.bidderLabel, 'Rohit S.');
      assert.ok(!JSON.stringify(bids).includes('ZZQ-1'), 'no card code goes out on the stream either');
      assert.ok(streamed.some((m) => m.name === 'hello'), 'the stream opens with the server clock');
    });

    await t.test('closing sells the lot and leaves a debt for the till', async () => {
      const auctions = await api(TOKEN, 'GET', `/api/clubs/${club.id}/auctions`);
      const AUCTION = auctions.data.auctions[0].id;

      // Watch the stream across the close: the screen's SOLD celebration is driven by this event,
      // and the event is also the thing most likely to leak the winner's details to a room.
      const live = readEvents(TOKEN, `${BASE}/api/clubs/${club.id}/auctions/${AUCTION}/live`);
      // `hello` is the server's own first frame, so it proves the stream is attached. Closing the
      // lot before that would publish into a room with nobody in it.
      assert.ok(await live.until((g) => g.some((m) => m.name === 'hello')), 'the stream attached');

      const closed = await api(TOKEN, 'POST', `/api/clubs/${club.id}/lots/${LOT}/close`);
      assert.equal(closed.status, 200);
      assert.equal(closed.data.sold, true);
      assert.equal(closed.data.amountMinor, R(600));

      const arrived = await live.until((g) => g.some((m) => m.name === 'lot' && m.data.closed));
      await live.stop();
      assert.ok(arrived, `the close never reached the stream: ${JSON.stringify(live.got.map((m) => m.name))}`);

      const shut = live.got.filter((m) => m.name === 'lot' && m.data.closed);
      assert.equal(shut.length, 1, 'the close reached the screen exactly once');
      assert.equal(shut[0].data.sold, true);
      assert.equal(shut[0].data.winner.label, 'Meera I.', 'the screen is told who won, by public label');
      assert.equal(shut[0].data.winner.amountMinor, R(600));
      // The card code and the full name are on the settlement and in the audit log, where staff
      // can see them. They must never ride the stream a screen in a public room is reading.
      const frame = JSON.stringify(shut[0]);
      assert.ok(!frame.includes('ZZQ-'), 'no card code in the close event');
      assert.ok(!frame.includes('Meera Iyer'), 'no full name in the close event');
      assert.ok(!frame.includes('9876500123'), 'no phone number in the close event');

      const owed = await api(TOKEN, 'GET', `/api/clubs/${club.id}/auction/settlements?status=owed`);
      assert.equal(owed.status, 200);
      assert.equal(owed.data.settlements.length, 1);
      assert.equal(owed.data.settlements[0].amountMinor, R(600));
      assert.equal(owed.data.settlements[0].lotTitle, 'ZZ Hamper');

      const paid = await api(TOKEN, 'POST',
        `/api/clubs/${club.id}/auction/settlements/${owed.data.settlements[0].id}/pay`, { method: 'cash' });
      assert.equal(paid.status, 200);

      // And the bar is untouched by all of it.
      const cards = await db('GET', `/rest/v1/club_cards?club_id=eq.${club.id}&select=balance_minor,held_minor,billed_minor`);
      for (const c of cards) {
        assert.equal(c.balance_minor, 0);
        assert.equal(c.held_minor, 0);
        assert.equal(c.billed_minor, 0);
      }
      void [ROHIT, MEERA];
    });

    await t.test('a bid once the lot has closed is refused', async () => {
      const r = await api(BID1, 'POST', '/api/bid/place',
        { lotId: LOT, amountMinor: R(5000), requestId: randomUUID() });
      assert.equal(r.status, 409);
      assert.ok(['not_live', 'closed'].includes(r.data.code), `got ${r.data.code}`);
    });

    // Last, because rotating the sticker is the one action that invalidates a way in.
    await t.test('the table QR is admin-only, printable, and rotatable', async () => {
      const sheet = await api(TOKEN, 'GET', `/api/clubs/${club.id}/table-qr`);
      assert.equal(sheet.status, 200);
      const row = sheet.data.tables.find((x) => x.id === table.id);
      assert.ok(row, 'the table is on the sheet');
      assert.match(row.token, /^[0-9a-f]{32}$/);
      assert.equal(row.token, table.bid_token, 'the sheet prints the token the database holds');

      // The floor plan must not carry it. GET /tables is readable by a read-only viewer, and the
      // token is half of what puts a phone on the bidding page.
      const floor = await api(TOKEN, 'GET', `/api/clubs/${club.id}/tables`);
      assert.equal(floor.status, 200);
      assert.ok(!JSON.stringify(floor.data).includes(table.bid_token),
        'the floor plan gives away no bidding token');

      const spun = await api(TOKEN, 'POST', `/api/clubs/${club.id}/table-qr/${table.id}/rotate`);
      assert.equal(spun.status, 200);
      assert.match(spun.data.table.token, /^[0-9a-f]{32}$/);
      assert.notEqual(spun.data.table.token, table.bid_token, 'rotating actually changes it');

      // The photographed sticker is dead, and the reprinted one works.
      const old = await api(null, 'POST', '/api/bid/session', { tableToken: table.bid_token, cardCode: 'ZZQ-1' });
      assert.equal(old.status, 404, 'the old sticker no longer reaches a table');
      const fresh = await api(null, 'POST', '/api/bid/session', { tableToken: spun.data.table.token, cardCode: 'ZZQ-1' });
      assert.equal(fresh.status, 200, 'the reprinted sticker works');
    });

  } finally {
    await db('DELETE', `/rest/v1/clubs?id=eq.${club.id}`);
    await db('DELETE', `/rest/v1/app_users?id=eq.${admin.id}`);
  }
});
