import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import Icon from '../components/Icon';
import AuthImage from '../components/AuthImage';
import CrystalBall from '../components/CrystalBall';
import { auction as api, auctionStream, secondsLeft, clock } from '../lib/auction';
import { openStream } from '../lib/sse';
// The palace stage: gold arches either side, a spotlight at the top centre, a floor along the bottom.
import stage from '../assets/auction-stage.webp';
import stageAvif from '../assets/auction-stage.avif';

// The background as CSS: WebP for every browser, AVIF for those that can choose by type.
const STAGE_BG = { '--velvet': `url(${stage})`, '--velvet-set': `image-set(url(${stageAvif}) type("image/avif"), url(${stage}) type("image/webp"))` };
import { fmtMoney } from '../lib/money';

// The screen in the room. Rendered outside <Layout>, like /tv/:eventId, because every pixel of
// chrome is a pixel not spent on the figure people are craning to read.
//
// Three rules it is built to:
//   * readable from the back of the room - the lot and the price are the whole screen;
//   * a bidder is "Rohit S.", never a full name and never a card code. The screen is the most
//     photographed surface in the building, and a card code on it is the one piece of information
//     that would make bidding as somebody else easy;
//   * the countdown runs locally against the SERVER's clock, so a venue laptop three minutes fast
//     does not show a lot as finished while the room is still bidding.

/** What the winner screen shows, from a lot row. Public label and table only - never a card code. */
const soldFromLot = (l) => ({
  id: l.id,
  title: l.title,
  hasImage: l.hasImage,
  imageId: l.imageIds?.[0] || null,
  amountMinor: l.highMinor,
  who: l.highBidder || null,
  table: l.highTable || null,
});

// Gold sparks drifting down behind the winner. Laid out once, deterministically, so every render
// and every screen agrees; CSS does the movement and stands down under prefers-reduced-motion.
const SPARKS = Array.from({ length: 28 }, (_, i) => ({
  left: `${(i * 37) % 100}%`,
  '--d': `${((i * 7) % 28) / 10}s`,
  '--t': `${4 + ((i * 13) % 30) / 10}s`,
  '--s': `${4 + ((i * 5) % 7)}px`,
}));

export default function AuctionScreenView() {
  const { clubId, auctionId } = useParams();
  const [params] = useSearchParams();
  const [auction, setAuction] = useState(null);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState(false);
  const [offsetMs, setOffsetMs] = useState(0);
  const [left, setLeft] = useState(null);
  const [extended, setExtended] = useState(false);
  const [full, setFull] = useState(!!document.fullscreenElement);
  // The sold moment. A lot that simply disappeared into "Next up" gave the room nothing to clap
  // at, and gave the winner no idea it was them. It stays up until someone closes it, and is kept in
  // sessionStorage so a projector that reloads mid-applause comes back to the same winner.
  const soldKey = `dan_screen_sold_${auctionId}`;
  const [sold, setSold] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(soldKey)) || null; } catch { return null; }
  });
  useEffect(() => {
    try { sold ? sessionStorage.setItem(soldKey, JSON.stringify(sold)) : sessionStorage.removeItem(soldKey); } catch { /* storage blocked */ }
  }, [sold, soldKey]);

  const lot = useMemo(() => (auction?.lots || []).find((l) => l.status === 'live') || null, [auction]);

  // The last ten bids on the lot that is up. Re-read whenever the lot's top line moves - which the
  // stream or the re-read below will tell us - so the list follows the room even when the stream
  // itself delivers nothing.
  const [bids, setBids] = useState({ lotId: null, rows: [] });
  useEffect(() => {
    if (!lot?.id) return undefined;
    const ctrl = new AbortController();
    api.bids(clubId, lot.id, { signal: ctrl.signal })
      .then((d) => setBids({ lotId: lot.id, rows: d.bids.filter((b) => b.status === 'placed').slice(0, 10) }))
      .catch(() => { /* keep what is shown */ });
    return () => ctrl.abort();
  }, [clubId, lot?.id, lot?.bidsCount, lot?.highMinor]);
  const lotBids = lot && bids.lotId === lot.id ? bids.rows : [];

  const next = useMemo(
    () => (auction?.lots || []).filter((l) => l.status === 'queued').sort((a, b) => a.position - b.position)[0] || null,
    [auction],
  );

  // The live event is the fast path to the winner screen, but not the only one: a stream that
  // dropped the close (a tunnel, a proxy, a laptop that slept) would otherwise fall straight through
  // to "Thank you". So every read also checks whether the lot that was live has since sold.
  const liveIdRef = useRef(null);
  const load = useCallback(async (signal) => {
    try {
      const d = await api.get(clubId, auctionId, { signal });
      const lots = d.auction?.lots || [];
      const was = liveIdRef.current && lots.find((l) => l.id === liveIdRef.current);
      if (was && was.status === 'sold') {
        setSold((cur) => (cur?.id === was.id ? cur : soldFromLot(was)));
      }
      liveIdRef.current = lots.find((l) => l.status === 'live')?.id || null;
      setAuction(d.auction);
      setOffsetMs(new Date(d.auction.serverTime).getTime() - Date.now());
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId, auctionId]);

  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  // The same safety net the guest page has, and it matters more here: this screen is at the front
  // of the room with nobody sitting at it, so a stream that quietly stopped - a proxy that buffers,
  // a tunnel reissued mid-evening, a laptop that slept - would leave a dead price in front of an
  // audience, and the first person to notice would be the auctioneer. Eight seconds is far slower
  // than the stream and far faster than somebody walking over to press F5.
  // When the stream is delivering nothing at all, this IS the live view, so it runs every two seconds.
  useEffect(() => {
    const t = setInterval(() => load(), connected ? 8000 : 2000);
    return () => clearInterval(t);
  }, [load, connected]);

  // Replace the live lot in place rather than reloading the whole auction on every bid: a screen
  // that flickers through a loading state each time somebody bids looks broken from across a room.
  const mergeLot = useCallback((l) => {
    setAuction((a) => (a ? { ...a, lots: (a.lots || []).map((x) => (x.id === l.id ? l : x)) } : a));
  }, []);

  useEffect(() => {
    const stop = openStream(auctionStream(clubId, auctionId), {
      onState: setConnected,
      onEvent: (name, m) => {
        if (name === 'hello') { setOffsetMs(new Date(m.serverTime).getTime() - Date.now()); return; }
        if (m.lot) mergeLot(m.lot);
        // A lot closing or being retracted can change more than the lot row, so re-read once.
        if (name === 'bid' && m.retracted) load();
        if (name === 'extended') { setExtended(true); setTimeout(() => setExtended(false), 4000); }
        if (name === 'lot') {
          // Hold the result up before the screen moves on. The payload is already stripped to the
          // public label by the server (see publicWinner in lib/auction.js) - there is no card
          // code and no full name here to put on a wall.
          if (m.closed && m.sold && m.lot) {
            setSold({ ...soldFromLot(m.lot), amountMinor: m.winner?.amountMinor ?? m.lot.highMinor, who: m.winner?.label || m.lot.highBidder || null });
          }
          load();
        }
      },
    });
    return stop;
  }, [clubId, auctionId, mergeLot, load]);

  useEffect(() => {
    if (!lot) { setLeft(null); return undefined; }
    const tick = () => {
      const s = secondsLeft(lot.closesAt, offsetMs);
      setLeft(s);
      // The server's own ticker closes the lot; this just makes sure the screen notices promptly
      // rather than sitting on 0:00 until the next message happens to arrive.
      if (s === 0) load();
    };
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [lot, offsetMs, load]);

  // The winner stays on the wall until whoever runs the screen closes it - Esc on the projector's
  // keyboard, or the close button. A lot opening behind it does not knock it off.
  useEffect(() => {
    if (!sold) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setSold(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sold]);

  useEffect(() => {
    const onFs = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  if (error && !auction) {
    return <main className="screen auction-velvet auction-stage" style={STAGE_BG}><div className="screen-mid"><h1>{error}</h1></div></main>;
  }

  return (
    <main className={`screen auction-velvet auction-stage ${params.get('plain') === '1' ? 'is-plain' : ''}`} style={STAGE_BG}>
      {/* A small gold crystal ball, hanging in the spotlight and turning slowly. Decoration only. */}
      <CrystalBall className="stage-orb" />
      <header className="screen-head">
        <h2>{auction?.title || 'Silent auction'}</h2>
        <div className="screen-head-right">
          {/* Only when the screen really is out of date: with the stream down, the fast re-read keeps it current. */}
          {!connected && error && <span className="screen-offline" title="Reconnecting">Reconnecting…</span>}
          {!full && (
            <button className="icon-btn" onClick={() => document.documentElement.requestFullscreen?.()} aria-label="Full screen">
              <Icon name="maximize" size={20} />
            </button>
          )}
        </div>
      </header>

      {sold
        ? (
          <div className="screen-sold" role="status">
            <div className="sold-sparks" aria-hidden="true">
              {SPARKS.map((st, i) => <i key={i} style={st} />)}
            </div>
            <button className="screen-sold-close" onClick={() => setSold(null)} aria-label="Close the winner screen" title="Close (Esc)">
              <Icon name="x" size={22} />
            </button>
            {sold.hasImage
              ? (
                // "SOLD" hangs beside the painting, level with its middle; the painting stays centred.
                <div className="screen-sold-pic">
                  <p className="screen-sold-cap">Sold</p>
                  <AuthImage className="screen-sold-img" src={sold.imageId ? api.lotImageUrl(clubId, sold.id, sold.imageId) : api.lotImage(clubId, sold.id)} />
                </div>
              )
              : <p className="screen-sold-cap">Sold</p>}
            <h1 className="screen-sold-title">{sold.title}</h1>
            <p className="screen-sold-price">{fmtMoney(sold.amountMinor)}</p>
            {sold.who && (
              <p className="screen-sold-who">
                Congratulations, {sold.who}
                {sold.table && <span className="screen-table">{sold.table}</span>}
              </p>
            )}
          </div>
        )
        : !lot
        ? (
          <div className="screen-mid">
            <h1 className="screen-idle">{next ? 'Next up' : 'Thank you'}</h1>
            {next
              ? <p className="screen-next-title">{next.title}</p>
              : <p className="muted">That is every lot for tonight.</p>}
          </div>
        )
        : (
          <div className={`screen-lot${lot.hasImage ? '' : ' no-image'}`}>
            <aside className="screen-bids" aria-live="polite">
              <span className="screen-cap">Latest bids</span>
              {lotBids.length
                ? lotBids.map((b, i) => (
                  <div key={b.id} className={`screen-bid-row${i === 0 ? ' is-top' : ''}`}>
                    <span className="sb-who">
                      {b.label}
                      {b.tableLabel && <span className="screen-table">{b.tableLabel}</span>}
                    </span>
                    <strong className="sb-amt">{fmtMoney(b.amountMinor)}</strong>
                    <span className="sb-at">{new Date(b.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
                  </div>
                ))
                : <p className="screen-hint">No bids yet — scan the code on your table to join.</p>}
            </aside>
            {lot.hasImage && (
              <div className="screen-lot-art">
                <AuthImage className="screen-lot-img" src={lot.imageIds?.[0] ? api.lotImageUrl(clubId, lot.id, lot.imageIds[0]) : api.lotImage(clubId, lot.id)} />
              </div>
            )}
            <div className="screen-lot-info">
              <h1 className="screen-lot-title">{lot.title}</h1>
              {lot.maker && <p className="screen-lot-maker">By {lot.maker}</p>}
              {lot.description && <p className="screen-lot-desc">{lot.description}</p>}
              <span className="screen-lot-rule" aria-hidden="true" />
              <div className="screen-live">
                <div className="screen-high">
                  <span className="screen-cap">{lot.bidsCount ? 'Highest bid' : 'Starting at'}</span>
                  <strong>{fmtMoney(lot.bidsCount ? lot.highMinor : lot.startMinor)}</strong>
                  {lot.highBidder
                    ? (
                      <span className="screen-bidder">
                        {lot.highBidder}
                        {lot.highTable && <span className="screen-table">{lot.highTable}</span>}
                      </span>
                    )
                    : <span className="screen-hint">Scan the code on your table to bid</span>}
                </div>
                <div className="screen-timer">
                  <span className="screen-cap">Time left</span>
                  <div className={`screen-clock ${left !== null && left <= 10 ? 'is-urgent' : ''}`}>{clock(left)}</div>
                  {extended && <span className="screen-extended">EXTENDED</span>}
                </div>
              </div>
              {next && <p className="screen-next">Next: {next.title}</p>}
            </div>
          </div>
        )}
    </main>
  );
}
