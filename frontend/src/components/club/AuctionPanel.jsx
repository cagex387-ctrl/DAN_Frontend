import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Modal from '../Modal';
import Icon from '../Icon';
import AuthImage from '../AuthImage';
import { LoadError, SkeletonBlock } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { auction as api, auctionStream, secondsLeft, clock } from '../../lib/auction';
import { openStream } from '../../lib/sse';
import { fmtMoney, parseMoney } from '../../lib/money';
import { fileToLotPhoto } from '../../lib/image';
import { feedback } from '../../lib/feedback';

// Running the silent auction from the back office: build the queue, put a lot up for a window you
// choose, watch the bids land, and take the money afterwards.
//
// The money here never touches a guest's bar card. A won lot becomes a debt in Settlements, paid at
// the counter - which is why there is no "charge to card" button anywhere on this screen.

// How long a lot may run for. The server and the database both allow anything from 10 seconds to
// a full day; these are just the choices worth one tap. A silent auction that runs the length of
// dinner wants an hour, not ten minutes, so the list goes all the way up.
const WINDOWS = [60, 120, 180, 300, 600, 900, 1200, 1800, 2700, 3600];

// Every auction record carries its exact moment: who bid when, when a lot was won, when it was paid.
// To the second, because "who was first at ₹80,000" is decided by seconds.
const when = (iso) => (iso
  ? new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit' })
  : '');

const windowLabel = (s) => {
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${s / 60} min`;
  const h = s / 3600;
  return h === 1 ? '1 hour' : `${h} hours`;
};

export default function AuctionPanel({ clubId, canWrite = true }) {
  const toast = useToast();
  const dialog = useDialog();
  const [list, setList] = useState(null);
  const [id, setId] = useState('');
  const [error, setError] = useState('');

  const loadList = useCallback(async (signal) => {
    try {
      const d = await api.list(clubId, { signal });
      setList(d.auctions);
      // Default to whatever is running, else the most recent - the thing somebody opening this
      // screen mid-service almost always wants.
      setId((cur) => cur || d.auctions.find((a) => a.status === 'live')?.id || d.auctions[0]?.id || '');
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setList(null); setId('');
    loadList(ctrl.signal);
    return () => ctrl.abort();
  }, [loadList]);

  const create = async () => {
    const title = String(await dialog.prompt('What is this auction called?') || '').trim();
    if (!title) return;
    try {
      const d = await api.create(clubId, { title });
      await loadList();
      setId(d.auction.id);
      toast.ok('Auction created');
    } catch (e) { toast.error(e.message); }
  };

  if (error) return <LoadError what="the auctions" message={error} />;
  if (!list) return <div className="card glass"><SkeletonBlock lines={3} /></div>;

  return (
    <>
      <div className="panel-bar">
        {list.length > 0 && (
          <select className="input" value={id} onChange={(e) => setId(e.target.value)} aria-label="Auction">
            {list.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}{a.status === 'live' ? ' — running' : a.status === 'closed' ? ' — finished' : ''}
              </option>
            ))}
          </select>
        )}
        {canWrite && <button className="btn" onClick={create}><Icon name="plus" size={15} />New auction</button>}
        {/* The audience display. A new window, not a route change: the person running the auction
            keeps this panel in front of them and throws the other window at the projector. Without
            this button the screen is only reachable by typing the URL, which is how it came to
            look as though it had never been built. */}
        {id && (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => window.open(`/club/${clubId}/auction/${id}/screen`, 'dan-auction-screen', 'noopener')}
          >
            <Icon name="monitor" size={15} />Open the audience screen
          </button>
        )}
      </div>

      <TableHelp clubId={clubId} canWrite={canWrite} />

      {!list.length
        ? (
          <div className="card glass empty">
            <p>No auction yet.</p>
            <p className="muted">
              Make one, add the lots in the order they will go up, then put each one up for as long
              as you want bidding to run. Guests bid by scanning the QR on their table.
            </p>
          </div>
        )
        : id && <Auction key={id} clubId={clubId} auctionId={id} canWrite={canWrite} />}

      <Settlements clubId={clubId} canWrite={canWrite} />
    </>
  );
}

function Auction({ clubId, auctionId, canWrite }) {
  const toast = useToast();
  const dialog = useDialog();
  const [a, setA] = useState(null);
  const [error, setError] = useState('');
  const [offsetMs, setOffsetMs] = useState(0);
  const [streamOk, setStreamOk] = useState(false);
  const [left, setLeft] = useState(null);
  const [busy, setBusy] = useState('');
  const [adding, setAdding] = useState(false);

  const lots = useMemo(() => [...(a?.lots || [])].sort((x, y) => x.position - y.position), [a]);
  const liveLot = lots.find((l) => l.status === 'live') || null;

  const load = useCallback(async (signal) => {
    try {
      const d = await api.get(clubId, auctionId, { signal });
      setA(d.auction);
      setOffsetMs(new Date(d.auction.serverTime).getTime() - Date.now());
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId, auctionId]);

  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  // The same stream the big screen reads, so this panel and the room never disagree about who is
  // winning - which is the argument you do not want to have at the counter afterwards.
  useEffect(() => {
    const stop = openStream(auctionStream(clubId, auctionId), {
      onState: setStreamOk,
      onEvent: (name, m) => {
        if (name === 'hello') { setOffsetMs(new Date(m.serverTime).getTime() - Date.now()); return; }
        if (m.lot) setA((cur) => (cur ? { ...cur, lots: (cur.lots || []).map((x) => (x.id === m.lot.id ? m.lot : x)) } : cur));
        if (name === 'lot') load();
      },
    });
    return stop;
  }, [clubId, auctionId, load]);

  // A stream that delivers nothing (see lib/sse.js) would leave the auctioneer looking at a stale
  // high bid until the lot closed. While a lot is up and the stream is silent, re-read every 3s.
  const anyLive = !!a?.lots?.some((l) => l.status === 'live');
  useEffect(() => {
    if (streamOk || !anyLive) return undefined;
    const t = setInterval(() => load(), 3000);
    return () => clearInterval(t);
  }, [streamOk, anyLive, load]);

  useEffect(() => {
    if (!liveLot) { setLeft(null); return undefined; }
    const tick = () => {
      const s = secondsLeft(liveLot.closesAt, offsetMs);
      setLeft(s);
      if (s === 0) load();
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [liveLot, offsetMs, load]);

  const act = async (key, fn, ok) => {
    setBusy(key);
    try { await fn(); await load(); if (ok) toast.ok(ok); }
    catch (e) { toast.error(e.message); }
    finally { setBusy(''); }
  };

  const open = (lot, secs) => act(`open-${lot.id}`, () => api.openLot(clubId, lot.id, secs), `"${lot.title}" is up for ${secs}s`);
  const close = (lot) => act(`close-${lot.id}`, () => api.closeLot(clubId, lot.id));
  const remove = async (lot) => {
    if (!await dialog.confirm(`Remove "${lot.title}" from the queue?`)) return;
    act(`del-${lot.id}`, () => api.deleteLot(clubId, lot.id), 'Lot removed');
  };
  // A lot is very often entered before anyone has taken the photograph, so the pictures cannot
  // only be settable at the moment the lot is created.
  const [photoLot, setPhotoLot] = useState(null);
  const [historyLot, setHistoryLot] = useState(null);
  const move = (lot, by) => {
    const i = lots.findIndex((l) => l.id === lot.id);
    const swap = lots[i + by];
    if (!swap) return;
    // Two updates, not a transaction: positions are unique, so they are swapped through a free slot
    // rather than straight past each other.
    act(`move-${lot.id}`, async () => {
      await api.updateLot(clubId, swap.id, { position: -1 });
      await api.updateLot(clubId, lot.id, { position: swap.position });
      await api.updateLot(clubId, swap.id, { position: lot.position });
    });
  };

  if (error) return <LoadError what="the auction" message={error} />;
  if (!a) return <div className="card glass"><SkeletonBlock lines={4} /></div>;

  return (
    <>
      {liveLot && <LiveLot clubId={clubId} lot={liveLot} left={left} streamOk={streamOk} canWrite={canWrite} onClose={() => close(liveLot)} busy={busy === `close-${liveLot.id}`} />}

      <div className="card glass">
        <div className="panel-head">
          <h3>The queue</h3>
          <span className="muted">{lots.length} lot{lots.length === 1 ? '' : 's'} · {a.bidders} bidder{a.bidders === 1 ? '' : 's'} · {fmtMoney(a.hammerMinor)} sold</span>
        </div>

        {!lots.length && <p className="muted">No lots yet. Add the first one below.</p>}

        {lots.length > 0 && (
          <table className="table rows t-lots">
            <thead>
              <tr>
                <th>Lot</th><th>From</th><th>State</th><th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {lots.map((l, i) => (
                <tr className={`is-${l.status}`} key={l.id}>
                  <td>
                    <strong>{l.position}. {l.title}</strong>
                    {l.maker && <span className="muted"> · {l.maker}</span>}
                    {l.bidsCount > 0 && <div className="muted">{l.bidsCount} bid{l.bidsCount === 1 ? '' : 's'}</div>}
                  </td>
                  <td className="num">
                    {fmtMoney(l.startMinor)}
                    <div className="muted">+{fmtMoney(l.incrementMinor)}</div>
                  </td>
                  <td>
                    {l.status === 'live' && <span className="chip chip-ok">up now</span>}
                    {l.status === 'sold' && <span className="chip chip-ok">sold {fmtMoney(l.highMinor)}</span>}
                    {l.status === 'unsold' && <span className="chip">no bids</span>}
                    {l.status === 'withdrawn' && <span className="chip">withdrawn</span>}
                    {l.status === 'queued' && <span className="muted">waiting</span>}
                  </td>
                  <td className="row-actions">
                    {canWrite && (l.status === 'queued' || l.status === 'unsold') && !liveLot && (
                      <OpenLot onOpen={(sec) => open(l, sec)} busy={busy === `open-${l.id}`} />
                    )}
                    {l.bidsCount > 0 && (
                      <button type="button" className="icon-btn" onClick={() => setHistoryLot(l)}
                        title="Bid history" aria-label={`Bid history for ${l.title}`}>
                        <Icon name="history" size={15} />
                      </button>
                    )}
                    {canWrite && (l.status === 'queued' || l.status === 'live') && (
                      <button type="button" className={`icon-btn ${l.hasImage ? 'is-on' : ''}`}
                        onClick={() => setPhotoLot(l)}
                        title={l.hasImage ? 'Pictures' : 'Add a picture'} aria-label="Pictures">
                        <Icon name="image" size={15} />
                      </button>
                    )}
                    {canWrite && l.status === 'queued' && (
                      <>
                        <button className="icon-btn" onClick={() => move(l, -1)} disabled={i === 0} aria-label="Move up"><Icon name="left" size={15} /></button>
                        <button className="icon-btn" onClick={() => move(l, 1)} disabled={i === lots.length - 1} aria-label="Move down"><Icon name="right" size={15} /></button>
                        <button className="icon-btn danger" onClick={() => remove(l)} aria-label="Remove"><Icon name="trash" size={15} /></button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {photoLot && (
          <LotPhotos clubId={clubId} lot={photoLot} onClose={() => { setPhotoLot(null); load(); }} />
        )}
        {historyLot && <BidHistory clubId={clubId} lot={historyLot} onClose={() => setHistoryLot(null)} />}

        {canWrite && (adding
          ? <AddLot clubId={clubId} auctionId={auctionId} onDone={() => { setAdding(false); load(); }} onCancel={() => setAdding(false)} />
          : <button className="btn btn-secondary" onClick={() => setAdding(true)}><Icon name="plus" size={15} />Add a lot</button>)}
      </div>
    </>
  );
}

/** Put a lot up. The window is the decision, so it is the control - not a field in a form. */
function OpenLot({ onOpen, busy }) {
  const [secs, setSecs] = useState(120);
  return (
    <span className="open-lot">
      <select className="input" value={secs} onChange={(e) => setSecs(Number(e.target.value))} aria-label="Bidding window">
        {WINDOWS.map((s) => <option key={s} value={s}>{windowLabel(s)}</option>)}
      </select>
      <button className="btn" onClick={() => onOpen(secs)} disabled={busy}>
        <Icon name="flash" size={15} />{busy ? 'Opening…' : 'Put it up'}
      </button>
    </span>
  );
}

function LiveLot({ clubId, lot, left, streamOk, canWrite, onClose, busy }) {
  const toast = useToast();
  const dialog = useDialog();
  const [bids, setBids] = useState([]);
  const timer = useRef(null);

  const load = useCallback(async () => {
    try { setBids((await api.bids(clubId, lot.id)).bids); } catch { /* the stream is the live view */ }
  }, [clubId, lot.id]);

  useEffect(() => {
    load();
    // A slow safety net only: the figures above come off the stream. This catches a retraction made
    // from another device, which changes the list rather than the top line.
    timer.current = setInterval(load, streamOk ? 15000 : 3000);
    return () => clearInterval(timer.current);
  }, [load, lot.bidsCount, streamOk]);

  const retract = async (b) => {
    const why = await dialog.prompt(`Take back ${fmtMoney(b.amountMinor)} from ${b.label}? Say why:`);
    if (why === null) return;
    try {
      await api.retract(clubId, b.id, why);
      await load();
      toast.ok('Bid retracted');
    } catch (e) { toast.error(e.message); }
  };

  return (
    <div className="card glass live-lot">
      <div className="panel-head">
        <h3>Up now — {lot.title}</h3>
        <span className={`live-clock ${left !== null && left <= 10 ? 'is-urgent' : ''}`}>{clock(left)}</span>
      </div>
      <div className="live-figure">
        <span className="muted">{lot.bidsCount ? 'Highest bid' : 'Starting at'}</span>
        <strong>{fmtMoney(lot.bidsCount ? lot.highMinor : lot.startMinor)}</strong>
        {lot.highBidder && <span className="live-bidder">{lot.highBidder}</span>}
      </div>

      {bids.length > 0
        ? (
          <table className="table rows t-bids">
            <thead>
              <tr><th>Bidder</th><th className="num">Bid</th><th>At</th><th aria-label="Actions" /></tr>
            </thead>
            <tbody>
              {bids.slice(0, 12).map((b) => (
                <tr className={b.status === 'retracted' ? 'is-out' : ''} key={b.id}>
                  <td>
                    <strong>{b.label}</strong>
                    {b.tableLabel && <div className="muted">{b.tableLabel}</div>}
                  </td>
                  <td className="num"><strong>{fmtMoney(b.amountMinor)}</strong></td>
                  <td className="muted">{when(b.at)}</td>
                  <td className="row-actions">
                    {canWrite && b.status === 'placed'
                      ? <button className="icon-btn danger" onClick={() => retract(b)} aria-label="Retract this bid"><Icon name="undo" size={15} /></button>
                      : <span className="muted">{b.status === 'retracted' ? 'taken back' : ''}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
        : <p className="muted">No bids yet.</p>}

      {canWrite && (
        <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
          <Icon name="check" size={15} />{busy ? 'Closing…' : 'Close the bidding now'}
        </button>
      )}
      <p className="muted" style={{ fontSize: '.8rem' }}>
        It closes by itself when the clock runs out. A bid in the last few seconds pushes the clock
        out, so the lot cannot be won on a fast connection alone.
      </p>
    </div>
  );
}

// Three per lot, matching MAX_LOT_IMAGES in backend/src/routes/auction.js. The server is the one
// that actually refuses a fourth; this only stops the button being offered.
const MAX_LOT_IMAGES = 3;

// Managing the pictures of a lot that is already in the queue. Separate from the picker on the add
// form because the two are genuinely different jobs: that one holds pictures locally until a lot
// exists to attach them to, this one talks to the server for every change.
/**
 * Every bid on one lot, newest first, each with its exact time - including bids that were taken back
 * and why. For the admin and the auctioneer settling "who bid first" or "did that bid count" after
 * the fact. No card codes here, as everywhere on this screen: the CSV export has them.
 */
function BidHistory({ clubId, lot, onClose }) {
  const [bids, setBids] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    api.bids(clubId, lot.id, { signal: ctrl.signal })
      .then((d) => setBids(d.bids))
      .catch((e) => { if (!ctrl.signal.aborted) setError(e.message); });
    return () => ctrl.abort();
  }, [clubId, lot.id]);
  // The winning bid is the highest one still standing, on a lot that sold.
  const top = lot.status === 'sold' ? bids?.find((b) => b.status === 'placed') : null;
  return (
    <Modal label={`Bid history for ${lot.title}`} onClose={onClose} className="bid-history">
      <div className="panel-head">
        <h3 style={{ margin: 0 }}>{lot.title}</h3>
        <button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
      </div>
      <p className="muted" style={{ fontSize: '.82rem', margin: '.2rem 0 .7rem' }}>
        Every bid, newest first, to the second.{lot.status === 'sold' ? ` Sold for ${fmtMoney(lot.highMinor)}.` : ''}
      </p>
      {error ? <p className="bid-error">{error}</p> : !bids ? <SkeletonBlock lines={4} /> : !bids.length ? <p className="muted">No bids.</p> : (
        <table className="table rows t-bids">
          <thead>
            <tr><th>At</th><th>Bidder</th><th className="num">Bid</th><th aria-label="State" /></tr>
          </thead>
          <tbody>
            {bids.map((b) => (
              <tr className={b.status === 'retracted' ? 'is-out' : ''} key={b.id}>
                <td className="muted" style={{ whiteSpace: 'nowrap' }}>{when(b.at)}</td>
                <td>
                  <strong>{b.label}</strong>
                  {b.tableLabel && <div className="muted">{b.tableLabel}</div>}
                </td>
                <td className="num"><strong>{fmtMoney(b.amountMinor)}</strong></td>
                <td>
                  {b.id === top?.id && <span className="chip chip-ok">won</span>}
                  {b.status === 'retracted' && (
                    <span className="muted" title={b.retractReason || ''}>taken back{b.retractReason ? ` — ${b.retractReason}` : ''}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

function LotPhotos({ clubId, lot, onClose }) {
  const toast = useToast();
  const [images, setImages] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setImages((await api.lotImages(clubId, lot.id)).images); }
    catch (e) { toast.error(e.message); setImages([]); }
  }, [clubId, lot.id, toast]);

  useEffect(() => { load(); }, [load]);

  const add = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    setBusy(true);
    try {
      for (const file of files) await api.addLotImage(clubId, lot.id, await fileToLotPhoto(file));
      await load();
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  const drop = async (id) => {
    setBusy(true);
    try { await api.deleteLotImage(clubId, lot.id, id); await load(); }
    catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  const full = (images?.length || 0) >= MAX_LOT_IMAGES;
  return (
    <Modal label={`Pictures of ${lot.title}`} onClose={onClose}>
      <h3 style={{ margin: '0 0 .2rem' }}>{lot.title}</h3>
      <p className="muted" style={{ fontSize: '.82rem', margin: '0 0 .7rem' }}>
        Up to {MAX_LOT_IMAGES}. The first is the one the big screen shows; a guest swipes the rest.
      </p>
      {images === null
        ? <SkeletonBlock lines={3} />
        : (
          <div className="lot-photo-strip">
            {images.map((im, i) => (
              <div className="lot-photo-prev" key={im.id}>
                <AuthImage src={api.lotImageUrl(clubId, lot.id, im.id)} alt={`Picture ${i + 1}`} />
                <button type="button" className="lot-photo-x" disabled={busy}
                  aria-label={`Remove picture ${i + 1}`} onClick={() => drop(im.id)}>
                  <Icon name="x" size={13} />
                </button>
              </div>
            ))}
            {!full && (
              <label className="lot-photo-prev is-empty" title="Add a picture">
                <Icon name="image" size={20} />
                <input type="file" accept="image/png,image/jpeg,image/webp,image/avif" multiple hidden
                  onChange={add} disabled={busy} />
              </label>
            )}
          </div>
        )}
      <div className="sheet-actions">
        <button className="btn btn-secondary" onClick={onClose}>{busy ? 'Working…' : 'Done'}</button>
      </div>
    </Modal>
  );
}

// The lot's photographs, up to three: the front, a detail, the signature. On the night these are
// what fills a projector at the front of a room, so the picker is the first thing on the form
// rather than an afterthought at the bottom.
//
// Each one is resized in the browser before it is ever sent. A photo straight off a phone is four
// megabytes; the server takes a little under four hundred kilobytes.

function PhotoPick({ photos, onChange }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const pick = async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';           // so choosing the same file twice still fires
    if (!files.length) return;
    const room = MAX_LOT_IMAGES - photos.length;
    if (room <= 0) return;
    setBusy(true);
    try {
      const done = [];
      for (const file of files.slice(0, room)) done.push(await fileToLotPhoto(file));
      onChange([...photos, ...done]);
      if (files.length > room) toast.error(`A lot may have ${MAX_LOT_IMAGES} pictures.`);
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  return (
    <div className="lot-photo-pick">
      <div className="lot-photo-strip">
        {photos.map((src, i) => (
          <div className="lot-photo-prev" key={src.slice(-40)}>
            <img src={src} alt={`Picture ${i + 1}`} />
            <button type="button" className="lot-photo-x" aria-label={`Remove picture ${i + 1}`}
              onClick={() => onChange(photos.filter((p) => p !== src))}>
              <Icon name="x" size={13} />
            </button>
          </div>
        ))}
        {photos.length < MAX_LOT_IMAGES && (
          <label className="lot-photo-prev is-empty" title="Add a picture">
            <Icon name="image" size={20} />
            <input type="file" accept="image/png,image/jpeg,image/webp,image/avif" multiple hidden
              onChange={pick} disabled={busy} />
          </label>
        )}
      </div>
      <div className="muted" style={{ fontSize: '.78rem' }}>
        {busy
          ? 'Resizing…'
          : `Up to ${MAX_LOT_IMAGES}. Shown on the guest's phone and filling the screen in the room. Resized automatically.`}
      </div>
    </div>
  );
}

function AddLot({ clubId, auctionId, onDone, onCancel }) {
  const toast = useToast();
  const [f, setF] = useState({ title: '', maker: '', description: '', start: '', increment: '500' });
  const [photos, setPhotos] = useState([]);
  const [busy, setBusy] = useState(false);

  const save = async (e) => {
    e.preventDefault();
    const start = parseMoney(f.start || '0');
    const inc = parseMoney(f.increment);
    if (!f.title.trim()) { toast.error('Give the lot a name.'); return; }
    if (start === null || start < 0) { toast.error('The starting price is not an amount I can read.'); return; }
    if (inc === null || inc <= 0) { toast.error('The bid step has to be more than zero.'); return; }
    setBusy(true);
    try {
      // The lot first, then its pictures one at a time. They cannot ride along with the lot: the
      // only path with a body limit big enough for a photograph is .../lots/:lotId/images, which
      // needs a lot id to exist. See the note on MAX_IMAGE in backend/src/routes/auction.js.
      const { lot } = await api.addLot(clubId, auctionId, {
        title: f.title.trim(),
        description: f.description.trim() || null,
        startMinor: start, incrementMinor: inc,
        ...(f.maker.trim() ? { maker: f.maker.trim() } : {}),
      });
      let failed = 0;
      for (const p of photos) {
        try { await api.addLotImage(clubId, lot.id, p); } catch { failed += 1; }
      }
      // The lot is in either way - losing it because a photo would not upload would be worse than
      // a lot that needs its picture adding again from the queue.
      if (failed) toast.error(`Lot added, but ${failed} picture${failed === 1 ? '' : 's'} did not upload. Add ${failed === 1 ? 'it' : 'them'} from the queue.`);
      else toast.ok('Lot added');
      onDone();
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  return (
    <form className="sheet-form add-lot" onSubmit={save}>
      <PhotoPick photos={photos} onChange={setPhotos} />

      <label htmlFor="lot-title">What is it?</label>
      <input id="lot-title" className="input" value={f.title} maxLength={160} autoFocus
        onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="e.g. Signed shirt" />

      <label htmlFor="lot-maker">Who made or gave it (optional)</label>
      <input id="lot-maker" className="input" value={f.maker} maxLength={160}
        onChange={(e) => setF({ ...f, maker: e.target.value })} placeholder="e.g. Satyam Sharma" />
      <p className="muted" style={{ fontSize: '.8rem' }}>
        Shown as &ldquo;By …&rdquo; under the name, on the guest&apos;s phone and on the screen in the room.
      </p>

      <label htmlFor="lot-desc">A line about it (optional)</label>
      <input id="lot-desc" className="input" value={f.description} maxLength={200}
        onChange={(e) => setF({ ...f, description: e.target.value })} />

      <div className="two-up">
        <span>
          <label htmlFor="lot-start">Starts at</label>
          <input id="lot-start" className="input" value={f.start} inputMode="decimal"
            onChange={(e) => setF({ ...f, start: e.target.value })} placeholder="0" />
        </span>
        <span>
          <label htmlFor="lot-inc">Each bid goes up by</label>
          <input id="lot-inc" className="input" value={f.increment} inputMode="decimal"
            onChange={(e) => setF({ ...f, increment: e.target.value })} />
        </span>
      </div>

      <div className="sheet-actions">
        <button className="btn" type="submit" disabled={busy}>{busy ? 'Adding…' : 'Add the lot'}</button>
        <button className="btn btn-secondary" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/**
 * The auction team's inbox: tables asking for help with the auction, and anything that went wrong
 * on a guest's phone. Polled, not streamed - a few seconds late is fine for "walk over to table 5",
 * and it keeps working through proxies that swallow the stream. Says nothing when there is nothing.
 */
function TableHelp({ clubId, canWrite }) {
  const toast = useToast();
  const [calls, setCalls] = useState([]);
  const [problems, setProblems] = useState([]);
  const [showAll, setShowAll] = useState(false);
  const known = useRef(new Set());
  const primed = useRef(false);

  const load = useCallback(async (signal) => {
    const [c, p] = await Promise.allSettled([api.helpCalls(clubId, { signal }), api.problems(clubId, { signal })]);
    if (signal?.aborted) return;
    if (c.status === 'fulfilled') {
      // A new call gets a nudge as well as the pulsing card: the auctioneer is watching the room,
      // not this panel. Calls already on screen do not nudge again.
      const fresh = c.value.calls.filter((x) => !known.current.has(x.id));
      fresh.forEach((x) => known.current.add(x.id));
      if (primed.current && fresh.length) {
        feedback('duplicate');
        toast.error(fresh.length === 1 ? `Table ${fresh[0].tableLabel} needs help with the auction` : `${fresh.length} tables need help with the auction`);
      }
      primed.current = true;
      setCalls(c.value.calls);
    }
    if (p.status === 'fulfilled') setProblems(p.value.problems);
  }, [clubId, toast]);

  useEffect(() => {
    const ctrl = new AbortController();
    load(ctrl.signal);
    const t = setInterval(() => load(ctrl.signal), 5000);
    return () => { ctrl.abort(); clearInterval(t); };
  }, [load]);

  const answer = async (call) => {
    setCalls((cs) => cs.filter((x) => x.id !== call.id));
    try { await api.ackHelp(clubId, call.id); toast.ok(`On your way to ${call.tableLabel}`); } catch (e) { toast.error(e.message); }
    load();
  };

  const resolve = async (ids) => {
    // Gone at once; the next poll brings it back only if the server refused.
    setProblems((ps) => ps.filter((x) => !ids.includes(x.id)));
    try {
      await api.resolveProblems(clubId, ids);
      toast.ok(ids.length === 1 ? 'Marked as resolved' : `${ids.length} problems marked as resolved`);
    } catch (e) { toast.error(e.message); }
    load();
  };

  if (!calls.length && !problems.length) return null;
  const shown = showAll ? problems : problems.slice(0, 5);
  return (
    <div className="card glass table-help">
      {calls.length > 0 && (
        <>
          <h3><Icon name="flash" size={16} />Tables asking for help</h3>
          <ul className="help-calls">
            {calls.map((c) => (
              <li key={c.id} className="help-call">
                <span className="help-table">{c.tableLabel}</span>
                <span className="help-text">
                  <b>Table {c.tableLabel} needs help with the auction</b>
                  <small>{when(c.createdAt)}</small>
                </span>
                {canWrite && <button className="btn btn-primary" onClick={() => answer(c)}>On my way</button>}
              </li>
            ))}
          </ul>
        </>
      )}
      {problems.length > 0 && (
        <>
          <h3><Icon name="alert" size={16} />Problems on guests&apos; phones</h3>
          <ul className="help-problems">
            {shown.map((p) => (
              <li key={p.id}>
                <span className="help-problem-text">
                  <small>{when(p.at)}</small>
                  <span>{p.message}</span>
                </span>
                {canWrite && (
                  <button className="btn btn-secondary help-resolve" onClick={() => resolve([p.id])}>
                    <Icon name="check" size={15} />Mark as resolved
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="help-problem-actions">
            {problems.length > 5 && (
              <button className="btn btn-secondary" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Show fewer' : `Show all ${problems.length}`}
              </button>
            )}
            {canWrite && problems.length > 1 && (
              <button className="btn btn-secondary" onClick={() => resolve(problems.map((p) => p.id))}>
                Mark all {problems.length} as resolved
              </button>
            )}
          </div>
          <p className="muted" style={{ fontSize: '.78rem', margin: '.4rem 0 0' }}>
            The last 12 hours, until marked resolved. Every one stays in the audit log.
          </p>
        </>
      )}
    </div>
  );
}

function Settlements({ clubId, canWrite }) {
  const toast = useToast();
  const dialog = useDialog();
  const [rows, setRows] = useState(null);
  const [onlyOwed, setOnlyOwed] = useState(true);

  const load = useCallback(async (signal) => {
    try {
      const d = await api.settlements(clubId, { status: onlyOwed ? 'owed' : undefined }, { signal });
      setRows(d.settlements);
    } catch (e) { if (!signal?.aborted) toast.error(e.message); }
  }, [clubId, onlyOwed, toast]);

  useEffect(() => {
    const ctrl = new AbortController();
    setRows(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const take = async (s) => {
    const method = await dialog.prompt(`How is ${s.guestName || s.cardCode} paying ${fmtMoney(s.amountMinor)}? (cash, card, upi)`);
    if (method === null) return;
    try {
      await api.pay(clubId, s.id, { method: method.trim() || 'cash' });
      await load();
      toast.ok('Payment recorded');
    } catch (e) { toast.error(e.message); }
  };

  return (
    <div className="card glass">
      <div className="panel-head">
        <h3>Won lots</h3>
        <label className="role-pick">
          <input type="checkbox" checked={onlyOwed} onChange={(e) => setOnlyOwed(e.target.checked)} />
          Still to pay
        </label>
      </div>
      <p className="muted" style={{ fontSize: '.82rem' }}>
        Auction money is taken at the counter and is kept apart from the bar tab — winning a lot
        never comes off a guest&apos;s table card.
      </p>

      {!rows ? <SkeletonBlock lines={2} /> : !rows.length
        ? <p className="muted">{onlyOwed ? 'Nothing outstanding.' : 'No lots have been won yet.'}</p>
        : (
          <table className="table rows t-settle">
            <thead>
              <tr><th>Lot</th><th>Won at</th><th className="num">Owed</th><th>State</th><th aria-label="Actions" /></tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.lotTitle}</strong>
                    <div className="muted">{s.guestName || s.cardCode || 'a guest'}</div>
                  </td>
                  <td className="muted" style={{ whiteSpace: 'nowrap' }}>{when(s.createdAt)}</td>
                  <td className="num"><strong>{fmtMoney(s.amountMinor)}</strong></td>
                  <td>
                    {s.status === 'paid'
                      ? (
                        <>
                          <span className="chip chip-ok">paid{s.method ? ` · ${s.method}` : ''}</span>
                          {s.paidAt && <div className="muted" style={{ fontSize: '.78rem', whiteSpace: 'nowrap' }}>{when(s.paidAt)}{s.takenByName ? ` · ${s.takenByName}` : ''}</div>}
                        </>
                      )
                      : <span className="chip chip-bad">to pay</span>}
                  </td>
                  <td className="row-actions">
                    {canWrite && s.status === 'owed' && (
                      <button className="btn btn-secondary" onClick={() => take(s)}>Take payment</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </div>
  );
}
