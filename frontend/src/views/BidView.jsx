import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import Icon from '../components/Icon';
import { bid, getBidToken, setBidToken, reportProblem, setProblemTable } from '../lib/bid';
import { secondsLeft, clock } from '../lib/auction';
import { openStream } from '../lib/sse';
import { fmtMoney } from '../lib/money';
import { CARD_FORMATS } from '../lib/scanFormats';
import { useRequestId } from '../hooks/useRequestId';
import { useForcedPalette } from '../lib/theme';
import velvet from '../assets/guest-bg.webp';
import velvetAvif from '../assets/guest-bg.avif';

// The background as CSS: WebP for every browser, AVIF for those that can choose by type.
const VELVET_BG = { '--velvet': `url(${velvet})`, '--velvet-set': `image-set(url(${velvetAvif}) type("image/avif"), url(${velvet}) type("image/webp"))` };

const TicketScanner = lazy(() => import('../components/TicketScanner'));
const BillTab = lazy(() => import('../components/bid/BillTab'));

// The guest's page. Reached by scanning the QR on the table, so the first thing it ever sees is a
// stranger's phone, on venue wifi, in the dark, with one hand holding a drink.
//
// Everything about it follows from that: no sign-in, no app, no chrome, one decision on the screen
// at a time, and type big enough to read at arm's length. It is rendered outside <Layout> and
// outside ProtectedRoute, and it holds its own session token (see lib/bid.js) so that opening it on
// a phone that is also signed in as staff does not disturb that login.

export default function BidView() {
  useForcedPalette('club');
  const { tableToken } = useParams();
  // Problems this page reports carry the table, so the auction team knows where to walk to.
  useEffect(() => { setProblemTable(tableToken); }, [tableToken]);
  const [session, setSession] = useState(null);     // { guest, lot, auction, winning }
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [offsetMs, setOffsetMs] = useState(0);
  const [left, setLeft] = useState(null);
  const [streamOk, setStreamOk] = useState(false);
  const [flash, setFlash] = useState('');
  // Two tabs: the main screen, and the guest's own bill. The page always opens on the main screen:
  // the bill is something a guest goes to look at, never the first thing a phone shows the table.
  const [tab, setTab] = useState('auction');
  const [outbid, setOutbid] = useState(null);       // { lotId, title } while the guest has been outbid
  const stopRef = useRef(null);
  // The last figure this phone sent, so its own bid can be recognised when it comes back off the
  // shared stream a moment later.
  const myBidRef = useRef(null);

  const lot = session?.lot || null;
  // Only Gold cards take part in the auction; the server sends a Silver card nothing of it.
  const noAccess = session?.auctionAccess === false;
  const live = lot?.status === 'live';

  // ── the session ──────────────────────────────────────────────────────────
  const refresh = useCallback(async (signal) => {
    try {
      const d = await bid.state({ signal });
      setSession((s) => ({ ...s, ...d }));
      setOffsetMs(new Date(d.serverTime).getTime() - Date.now());
      setError('');
    } catch (e) {
      if (signal?.aborted) return;
      if (e.status === 401) { setSession(null); setBidToken(null); }
      else { setError(e.message); reportProblem('refresh', e); }
    }
  }, []);

  useEffect(() => {
    if (!getBidToken()) return undefined;
    const ctrl = new AbortController();
    refresh(ctrl.signal);
    return () => ctrl.abort();
  }, [refresh]);

  const scan = async (code) => {
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      const d = await bid.start(tableToken, code);
      setBidToken(d.token);
      setSession(d);
      setOffsetMs(new Date(d.serverTime).getTime() - Date.now());
      return true;
    } catch (e) {
      setError(e.message);
      reportProblem('scan card', e);
      return false;      // keep the camera open so the next try needs no extra tap
    } finally {
      setBusy(false);
    }
  };

  // A flurry of bids in the last ten seconds is one re-read, not six.
  const refreshTimer = useRef(null);
  const queueRefresh = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => refresh(), 400);
  }, [refresh]);
  useEffect(() => () => clearTimeout(refreshTimer.current), []);

  // ── live ─────────────────────────────────────────────────────────────────
  // The stream is what makes this feel like a room rather than a form. It carries events, never a
  // tick: the countdown below runs locally against the server's clock.
  useEffect(() => {
    if (!session?.auction?.id) return undefined;
    stopRef.current = openStream('/api/bid/live', {
      token: getBidToken(),
      onState: setStreamOk,
      onEvent: (name, m) => {
        if (name === 'hello') { setOffsetMs(new Date(m.serverTime).getTime() - Date.now()); return; }
        if (!m.lot) return;
        // Paint the new price at once - this is the part the room feels. Working out whether THIS
        // phone is now winning is a separate question: the stream deliberately no longer carries
        // the winning card id, so the authoritative answer comes from the re-read queued below.
        //
        // In the meantime, assume a bid from the stream means somebody else went higher - EXCEPT
        // when the figure is the one this phone just bid. Without that exception a guest's own
        // winning bid comes back off the bus and tells them they have been outbid for the fraction
        // of a second before the re-read corrects it, which is both wrong and alarming.
        setSession((s) => {
          if (!s) return s;
          const mine = m.amountMinor != null && m.amountMinor === myBidRef.current;
          return { ...s, lot: m.lot, winning: mine ? s.winning : false };
        });
        if (name === 'extended') setFlash('More time added');
        if (name === 'lot' && m.closed) setFlash(m.sold ? 'Sold' : 'Closed');
        queueRefresh();
      },
    });
    return () => stopRef.current?.();
  }, [session?.auction?.id, queueRefresh]);

  // The safety net. A stream can be silently swallowed between here and the server - a proxy that
  // buffers, a tunnel, a captive portal, a phone that slept - and the failure looks exactly like a
  // quiet room, which is the one thing the page must never get wrong. So it also re-reads itself
  // on a slow timer. When the stream is healthy this costs one request every eight seconds and
  // changes nothing on screen; when the stream is dead it is the difference between a live auction
  // and a page somebody has to keep pulling down to refresh.
  // And when the stream is not delivering at all (see lib/sse.js), the re-read IS the live view,
  // so it runs every two seconds instead.
  useEffect(() => {
    if (!session?.auction?.id) return undefined;
    const t = setInterval(() => refresh(), streamOk ? 8000 : 2000);
    return () => clearInterval(t);
  }, [session?.auction?.id, refresh, streamOk]);

  // A locked phone runs no timers and holds no stream. The eight-second poll above would get there
  // eventually; unlocking to a stale price for even a few seconds is the moment a guest decides
  // the page is broken, so waking up is its own trigger.
  useEffect(() => {
    if (!session) return undefined;
    const wake = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [session, refresh]);

  // A lot that closes while nobody bids produces no message, so the page re-reads itself once the
  // clock runs out rather than sitting on a dead countdown.
  useEffect(() => {
    if (!live) { setLeft(null); return undefined; }
    const tick = () => {
      const s = secondsLeft(lot.closesAt, offsetMs);
      setLeft(s);
      if (s === 0) refresh();
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [live, lot?.closesAt, offsetMs, refresh]);

  // The result of a sale, on this phone: a congratulations for the winner, a thank-you for everyone
  // else who was part of it - anyone who bid on the lot, or watched it live here. A guest who walks
  // up after a lot sold is not shown a thank-you for something they never saw. Closing it is
  // remembered on the phone, so a refresh does not bring it back.
  const [seenLive, setSeenLive] = useState([]);
  if (lot?.id && !seenLive.includes(lot.id)) setSeenLive((v) => [...v, lot.id].slice(-50));
  const [dismissed, setDismissed] = useState(() => {
    try { return JSON.parse(localStorage.getItem('dan_bid_results_seen')) || []; } catch { return []; }
  });
  const result = session?.result;
  const showResult = !!result && !dismissed.includes(result.lotId)
    && (result.won || result.bid || seenLive.includes(result.lotId));
  const closeResult = () => {
    const next = [...dismissed, result.lotId].slice(-50);
    setDismissed(next);
    try { localStorage.setItem('dan_bid_results_seen', JSON.stringify(next)); } catch { /* storage blocked */ }
  };
  useEffect(() => {
    if (showResult && result.won) { try { navigator.vibrate?.([120, 60, 120, 60, 320]); } catch { /* not allowed */ } }
  }, [showResult, result?.won]);

  // "We will notify you": the moment a lot goes up after a quiet spell, say so - a banner, a buzz
  // on phones that allow it, and the tab title for a page left in the background. The first read
  // after scanning is not news, so it is skipped.
  const seenLot = useRef(undefined);
  useEffect(() => {
    const id = lot?.id || null;
    const before = seenLot.current;
    seenLot.current = id;
    if (before === undefined || !id || id === before) return undefined;
    setFlash(before === null ? 'The auction has started' : 'A new lot is up');
    try { navigator.vibrate?.([180, 90, 180]); } catch { /* not allowed */ }
    if (!document.hidden) return undefined;
    const was = document.title;
    document.title = '● Lot is up — bid now';
    const back = () => { if (!document.hidden) { document.title = was; document.removeEventListener('visibilitychange', back); } };
    document.addEventListener('visibilitychange', back);
    return () => { document.title = was; document.removeEventListener('visibilitychange', back); };
  }, [lot?.id]);

  // Outbid: the moment this phone stops being the highest bidder on a live lot, say so loudly - a
  // buzz, a banner, and a "Bid again" that brings them straight back from the bill tab.
  const wasWinning = useRef({ lotId: null, winning: false });
  useEffect(() => {
    const prev = wasWinning.current;
    const id = lot?.id || null;
    const winning = !!session?.winning;
    wasWinning.current = { lotId: id, winning };
    if (!id || !live) { setOutbid(null); return; }
    if (winning) { setOutbid(null); return; }
    if (prev.lotId === id && prev.winning) {
      setOutbid({ lotId: id, title: lot.title });
      setFlash('You have been outbid');
      try { navigator.vibrate?.([90, 50, 90, 50, 90]); } catch { /* not allowed */ }
    }
  }, [lot?.id, lot?.title, live, session?.winning]);

  useEffect(() => {
    if (!flash) return undefined;
    const t = setTimeout(() => setFlash(''), 4000);
    return () => clearTimeout(t);
  }, [flash]);

  if (!session) {
    return (
      <main className="bid-page auction-velvet" style={VELVET_BG}>
        <BidHead />
        <div className="bid-card">
          <h2>Scan your card to bid</h2>
          <p className="muted">Point the camera at the QR code on your table card.</p>
          <Suspense fallback={<div className="scanner-loading">Starting the camera…</div>}>
            <TicketScanner onScanSuccess={scan} isProcessing={busy} formats={CARD_FORMATS} />
          </Suspense>
          <ManualCode onCode={scan} busy={busy} />
          {error && <p className="bid-error" role="alert">{error}</p>}
        </div>
        <ServicePanel tableToken={tableToken} auction />
      </main>
    );
  }

  return (
    <main className="bid-page auction-velvet" style={VELVET_BG}>
      <BidHead who={session.guest} />
      {showResult && <ResultSheet result={result} guest={session.guest} onClose={closeResult} />}
      {flash && <div className="bid-flash" role="status">{flash}</div>}
      {/* Two tabs for everyone: the main screen, and the bill. The bill is never on the main screen -
          a guest opens it when they want it, and the main screen stays about the night. */}
      <nav className="bid-tabs" role="tablist" aria-label={noAccess ? 'Your table or your bill' : 'Auction or your bill'}>
        <button type="button" role="tab" aria-selected={tab !== 'bill'} className={tab !== 'bill' ? 'on' : ''} onClick={() => setTab('auction')}>
          <Icon name={noAccess ? 'users' : 'gavel'} size={18} />{noAccess ? 'My Table' : 'Auction'}
          {!noAccess && live && tab === 'bill' && <span className="bid-tab-live" aria-label="a lot is live" />}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'bill'} className={tab === 'bill' ? 'on' : ''} onClick={() => setTab('bill')}>
          <Icon name="receipt" size={18} />My Bill
        </button>
      </nav>
      {outbid && tab === 'bill' && (
        <div className="bid-outbid" role="alert">
          <span><b>You have been outbid</b> on {outbid.title}</span>
          <button type="button" className="btn btn-primary compact" onClick={() => setTab('auction')}>Bid again</button>
        </div>
      )}
      {tab === 'bill' ? (
        <Suspense fallback={<div className="bid-card"><p className="muted">Fetching your bill…</p></div>}>
          <BillTab onAskForBill={() => askForBill(tableToken, setFlash)} />
        </Suspense>
      ) : (
        <>
          {noAccess ? (
            <div className="bid-idle" role="status">
              <span className="tier-dot tier-gold" aria-hidden="true" />
              <div>
                <b>The auction is for Gold card holders</b>
                <p>Ask at the counter if you would like to upgrade your card. Your bill is in the My Bill tab.</p>
              </div>
            </div>
          ) : !lot && session.queuedLots > 0 ? (
            // The auction is running and lots are waiting: the first one is about to go up.
            <div className="bid-idle is-soon" role="status">
              <span className="bid-bell" aria-hidden="true"><Icon name="bell" size={20} /></span>
              <div>
                <b>The auction is about to start</b>
                <p>{session.queuedLots} lot{session.queuedLots === 1 ? '' : 's'} coming up. Keep this page open — the first one appears here the moment bidding opens.</p>
              </div>
            </div>
          ) : !lot ? (
            <div className="bid-idle" role="status">
              <span className="bid-idle-dot" aria-hidden="true" />
              <div>
                <b>Nothing is up just now</b>
                <p>We will let you know the moment the auction starts. Need anything meanwhile? Ask below.</p>
              </div>
            </div>
          ) : <Lot lot={lot} left={left} session={session} onBid={refresh} setFlash={setFlash} setSession={setSession} myBidRef={myBidRef} />}
          <ServicePanel tableToken={tableToken} auction={!noAccess} />
        </>
      )}
      {error && <p className="bid-error" role="alert">{error}</p>}
    </main>
  );
}

/** "Ask for the bill" is a call of its own kind, so the floor sees "bill" rather than "service". */
async function askForBill(tableToken, setFlash) {
  try { await bid.askBill(tableToken); setFlash('A waiter is bringing your bill'); }
  catch (e) { setFlash(e.message); reportProblem('ask for bill', e); }
}

function BidHead({ who }) {
  return (
    <header className="bid-head">
      <span className="bid-crest" aria-hidden="true"><Icon name="gavel" size={30} /></span>
      <span className="bid-brand">Silent Auction</span>
      <span className="bid-ornament" aria-hidden="true" />
      {who && (
        <span className="bid-who">
          {who.name || who.label}
          {/* The table is a chip rather than more grey text: it is the thing a guest looks for when
              a waiter asks where they are sitting, and the thing they read out loud. */}
          {who.tableLabel && <span className="bid-table">{who.tableLabel}</span>}
        </span>
      )}
    </header>
  );
}

// Asking for a waiter. No card scan required - see POST /api/bid/service - so this is offered
// before a guest has identified themselves as well as after.
//
// The second tap is the one that matters: the confirm step is there so a phone in a pocket cannot
// send somebody walking across the room, and the settled state afterwards is deliberately a dead
// end for a couple of minutes. A button that stays pressable is a button that gets drummed on, and
// the floor would rather know that one table is waiting than that one table is impatient.
// Two people a table can ask for: a waiter, or the auction team. Same shape - ask, confirm, then a
// settled "on their way" with a cooldown - so it reads as deliberate rather than as a thing to drum on.
const CALLS = {
  service: {
    // The one thing every table needs, so it is the gold button.
    look: 'btn-gold',
    label: 'Call for service', icon: 'users', confirm: 'Yes, call a waiter',
    sent: 'Someone is on their way to your table.', send: (t) => bid.service(t),
  },
  topup: {
    look: 'btn-secondary',
    label: 'Top up my card at the table', icon: 'plus', confirm: 'Yes, send someone to top up',
    sent: 'Someone from the counter is coming to top up your card.', send: (t) => bid.askTopUp(t),
  },
  auction: {
    look: 'btn-outline',
    label: 'Help with the auction', icon: 'flash', confirm: 'Yes, ask the auction team',
    sent: 'The auction team has been told — they will come to your table.', send: (t) => bid.auctionHelp(t),
  },
};

/** Everything a table can ask for, in one place under one heading. */
function ServicePanel({ tableToken, auction }) {
  return (
    <section className="bid-services" aria-label="Ask for something">
      <h3>Need something?</h3>
      <ServiceButton tableToken={tableToken} />
      <ServiceButton tableToken={tableToken} kind="topup" />
      {auction && <ServiceButton tableToken={tableToken} kind="auction" />}
    </section>
  );
}

function ServiceButton({ tableToken, kind = 'service' }) {
  const c = CALLS[kind];
  const [state, setState] = useState('idle');   // idle | asking | sent
  const [err, setErr] = useState('');

  useEffect(() => {
    if (state !== 'sent') return undefined;
    const t = setTimeout(() => setState('idle'), 120_000);
    return () => clearTimeout(t);
  }, [state]);

  const send = async () => {
    setErr('');
    try {
      await c.send(tableToken);
      setState('sent');
    } catch (e) {
      setErr(e.message);
      setState('idle');
      reportProblem(`${kind} call`, e);
    }
  };

  if (state === 'sent') {
    return (
      <div className="bid-service is-sent" role="status">
        <Icon name="check" size={16} />{c.sent}
      </div>
    );
  }
  return (
    <div className="bid-service">
      {err && <p className="bid-error" role="alert">{err}</p>}
      {state === 'asking'
        ? (
          <>
            <button type="button" className="btn btn-gold btn-block" onClick={send}>{c.confirm}</button>
            <button type="button" className="btn btn-secondary btn-block" onClick={() => setState('idle')}>
              Not now
            </button>
          </>
        )
        : (
          <button type="button" className={`btn ${c.look} btn-block`} onClick={() => setState('asking')}>
            <Icon name={c.icon} size={15} />{c.label}
          </button>
        )}
    </div>
  );
}

function ManualCode({ onCode, busy }) {
  const [v, setV] = useState('');
  return (
    <form
      className="bid-manual"
      onSubmit={(e) => { e.preventDefault(); if (v.trim()) onCode(v.trim()); }}
    >
      <label htmlFor="bid-code">Or type the number on your card</label>
      <div className="input-group">
        <input id="bid-code" className="input" value={v} onChange={(e) => setV(e.target.value)}
          autoComplete="off" inputMode="text" placeholder="e.g. CARD-014" />
        <button className="btn" type="submit" disabled={!v.trim() || busy}>Go</button>
      </div>
    </form>
  );
}

// The piece itself, which is the whole reason anybody is on this page. A lot may have up to three
// photographs - the front, a detail, the signature - and they are swiped between.
//
// Scroll-snap rather than a carousel component: the browser already does momentum, rubber-banding
// and the flick gesture better than any library would, and this way the strip costs nothing to
// download. The dots follow the scroll instead of driving it, so dragging halfway and letting go
// cannot leave the dots disagreeing with the picture.
// Gold sparks, laid out once and deterministically - the same as the big screen's.
const SPARKS = Array.from({ length: 18 }, (_, i) => ({
  left: `${(i * 41) % 100}%`,
  '--d': `${((i * 7) % 24) / 10}s`,
  '--t': `${3.5 + ((i * 13) % 25) / 10}s`,
  '--s': `${3 + ((i * 5) % 5)}px`,
}));

/** The moment a lot sells, on a guest's phone. */
function ResultSheet({ result, guest, onClose }) {
  const first = String(guest?.name || '').trim().split(/\s+/)[0];
  return (
    <div className={`bid-result ${result.won ? 'is-won' : 'is-thanks'}`} role="dialog" aria-modal="true"
      aria-label={result.won ? 'You won' : 'Thank you'}>
      {result.won && (
        <div className="sold-sparks" aria-hidden="true">{SPARKS.map((st, i) => <i key={i} style={st} />)}</div>
      )}
      <div className="bid-result-body">
        {result.won
          ? (
            <>
              <p className="bid-result-cap">You won</p>
              {result.hasImage && <GuestPicture lotId={result.lotId} imageId={result.imageIds?.[0]} />}
              <h2 className="bid-result-title">{result.title}</h2>
              <p className="bid-result-price">{fmtMoney(result.amountMinor)}</p>
              <p className="bid-result-who">Congratulations{first ? `, ${first}` : ''}!</p>
              <p className="bid-result-note">Please settle it at the counter — it is not taken from your table card.</p>
            </>
          )
          : (
            <>
              <p className="bid-result-cap">Sold</p>
              <h2 className="bid-result-title">Thank you for participating in the auction</h2>
              <p className="bid-result-note">We hope you are enjoying the evening.</p>
              <p className="bid-result-sold">
                {result.title} went for <b>{fmtMoney(result.amountMinor)}</b>
                {result.winner ? ` to ${result.winner}` : ''}{result.table ? ` (${result.table})` : ''}.
              </p>
            </>
          )}
        <button className="btn btn-primary btn-lg btn-block" onClick={onClose}>Continue</button>
      </div>
    </div>
  );
}

/** One lot picture, fetched with the guest's own token. */
function GuestPicture({ lotId, imageId }) {
  const [url, setUrl] = useState(null);
  useEffect(() => {
    const ctrl = new AbortController();
    let made = null;
    bid.image(lotId, imageId, { signal: ctrl.signal })
      .then((u) => { made = u; setUrl(u); })
      .catch(() => { /* no picture is fine */ });
    return () => { ctrl.abort(); if (made) URL.revokeObjectURL(made); };
  }, [lotId, imageId]);
  return url ? <img className="bid-result-img" src={url} alt="" /> : null;
}

function LotGallery({ lotId, imageIds, title }) {
  const [urls, setUrls] = useState([]);
  const [at, setAt] = useState(0);
  const stripRef = useRef(null);
  const key = (imageIds || []).join(',');

  useEffect(() => {
    const ids = key ? key.split(',') : [];
    if (!ids.length) { setUrls([]); return undefined; }
    const ctrl = new AbortController();
    let made = [];
    let alive = true;
    (async () => {
      const got = await Promise.all(ids.map((id) =>
        bid.image(lotId, id, { signal: ctrl.signal }).catch(() => null)));
      made = got.filter(Boolean);
      if (alive) { setUrls(made); setAt(0); } else made.forEach(URL.revokeObjectURL);
    })();
    return () => {
      alive = false;
      ctrl.abort();
      made.forEach(URL.revokeObjectURL);
      setUrls([]);
    };
  }, [lotId, key]);

  // Which picture is in front, read off the scroll position. Rounding on half a frame means the
  // dot changes when the picture does rather than the moment a finger moves.
  const onScroll = () => {
    const el = stripRef.current;
    if (el) setAt(Math.round(el.scrollLeft / Math.max(1, el.clientWidth)));
  };

  if (!urls.length) return null;
  return (
    <div className="bid-gallery">
      <div className="bid-strip" ref={stripRef} onScroll={onScroll}>
        {urls.map((u, i) => (
          <div className="bid-frame" key={u}>
            <img src={u} alt={i === 0 ? title : `${title}, picture ${i + 1}`} />
          </div>
        ))}
      </div>
      {urls.length > 1 && (
        <div className="bid-dots" aria-hidden="true">
          {urls.map((u, i) => <i key={u} className={i === at ? 'on' : ''} />)}
        </div>
      )}
    </div>
  );
}

function Lot({ lot, left, session, onBid, setFlash, setSession, myBidRef }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const req = useRequestId();
  const closed = lot.status !== 'live';
  const base = lot.nextMinor;                     // the least the server will accept right now
  const step = lot.incrementMinor || base || 1;
  const [amount, setAmount] = useState(base);

  // The price moves under the guest's thumb. If their chosen figure is still legal, leave it alone
  // - somebody who picked a big jump meant it - but if it has been overtaken, lift it to the new
  // minimum rather than letting them tap a bid the server will only refuse.
  useEffect(() => { setAmount((a) => (a < base ? base : a)); }, [base]);

  // A different amount is a different intent, so it gets its own id: otherwise a retry after the
  // price moved would replay the OLD bid and the guest would wonder why they are still losing.
  useEffect(() => { req.reset(); setErr(''); }, [amount, req]);

  // What each chip ADDS, not what it sets. The button above always shows the figure that will
  // actually be bid; these push it up. Tapping +10,000 three times is 30,000, and +50,000 then
  // +10,000 is 60,000 - so any combination is reachable without a number pad, which is the whole
  // point on a phone held in one hand in a dark room.
  const bumps = [1, 2, 5, 10].map((m) => m * step);

  const place = async () => {
    setBusy(true);
    setErr('');
    try {
      // Remembered before the request, not after: the bus can deliver this bid back to us before
      // the POST's own response arrives.
      myBidRef.current = amount;
      const d = await bid.place({ lotId: lot.id, amountMinor: amount, requestId: req.current() });
      req.done();
      setConfirming(false);
      setSession((s) => (s ? { ...s, lot: d.lot, winning: d.winning } : s));
      setFlash(d.winning ? 'You are winning' : 'Bid placed');
    } catch (e) {
      // Being outbid between tapping and confirming is the ordinary case, not an error worth
      // shouting about - the page already shows the new price, so just say so and let them retry.
      if (e.data?.code === 'too_low') {
        setErr(`Somebody got there first. The next bid is ${fmtMoney(e.data.minMinor)}.`);
        if (e.data.lot) setSession((s) => (s ? { ...s, lot: e.data.lot, winning: !!e.data.winning } : s));
        req.reset();
      } else {
        setErr(e.message);
        reportProblem('bid', e);
      }
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className={`bid-card bid-lot ${session.winning ? 'is-winning' : ''}`}>
        <LotGallery lotId={lot.id} imageIds={lot.imageIds} title={lot.title} />
        <h1 className="bid-title">{lot.title}</h1>
        {lot.maker && <p className="bid-maker">By {lot.maker}</p>}
        {lot.description && <p className="bid-desc">{lot.description}</p>}

        <div className="bid-figure">
          <span className="bid-label">{lot.bidsCount ? 'Highest bid' : 'Starts at'}</span>
          <strong className="bid-amount">{fmtMoney(lot.bidsCount ? lot.highMinor : lot.startMinor)}</strong>
          {lot.highBidder && <span className="bid-by">{session.winning ? 'You' : lot.highBidder}</span>}
        </div>

        {!closed && (
          <div className={`bid-clock ${left !== null && left <= 10 ? 'is-urgent' : ''}`}>
            <Icon name="activity" size={14} />{clock(left)} left
          </div>
        )}

        {session.winning && !closed && <p className="bid-state is-good">You are winning this lot.</p>}
        {!session.winning && lot.bidsCount > 0 && !closed && <p className="bid-state">You have been outbid.</p>}
        {closed && <p className="bid-state">Bidding has closed on this lot.</p>}
      </div>

      {!closed && (
        <div className="bid-actions">
          {err && <p className="bid-error" role="alert">{err}</p>}
          {confirming
            ? (
              <>
                {/* The figure is spelled out again on its own, because the tap that commits money
                    should never be the same tap that chose the amount. */}
                <p className="bid-confirm-q">Bid {fmtMoney(amount)}?</p>
                <button className="btn btn-lg btn-block" onClick={place} disabled={busy}>
                  {busy ? 'Bidding…' : `Yes, bid ${fmtMoney(amount)}`}
                </button>
                <button className="btn btn-secondary btn-block" onClick={() => setConfirming(false)} disabled={busy}>
                  Cancel
                </button>
              </>
            )
            : (
              <>
                <button className="btn btn-lg btn-block" onClick={() => setConfirming(true)} disabled={session.winning}>
                  {session.winning ? 'You are the highest bidder' : `Bid ${fmtMoney(amount)}`}
                </button>
                {!session.winning && (
                  <div className="bid-bumps" role="group" aria-label="Raise your bid">
                    {bumps.map((b) => (
                      <button type="button" key={b} className="bid-bump"
                        onClick={() => setAmount((a) => a + b)}>
                        +{fmtMoney(b)}
                      </button>
                    ))}
                    <button type="button" className="bid-bump is-reset" disabled={amount <= base}
                      onClick={() => setAmount(base)}>
                      Reset to {fmtMoney(base)}
                    </button>
                  </div>
                )}
              </>
            )}
          <p className="bid-note">
            Winning is paid at the counter. Nothing is taken from your table card.
          </p>
        </div>
      )}
      <MyBids mine={session.mine} onBid={onBid} />
    </>
  );
}

function MyBids({ mine }) {
  if (!mine?.length) return null;
  return (
    <div className="bid-card bid-mine">
      <h3>Your bids on this lot</h3>
      <ul>
        {mine.map((b) => (
          <li key={b.id} className={b.status === 'retracted' ? 'is-out' : ''}>
            <strong>{fmtMoney(b.amountMinor)}</strong>
            <span className="muted">
              {b.status === 'retracted' ? 'taken back' : new Date(b.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
