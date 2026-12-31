import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useClubs, useSelectedClub } from '../contexts/clubsContext';
import { useToast } from '../contexts/toastContext';
import ClubPicker from '../components/club/ClubPicker';
import Icon from '../components/Icon';
import { LoadError, SkeletonBlock } from '../components/LoadState';
import { useCardLookup } from '../hooks/useCardLookup';
import CardSheet from '../components/club/CardSheet';
import TableSheet from '../components/club/TableSheet';
import TopUpTill from '../components/club/TopUpTill';
import ScanCardButton from '../components/club/ScanCardButton';
import GuestsPanel from '../components/club/GuestsPanel';
import Modal from '../components/Modal';
import { club, tableState, STATE_LABELS, seatSizes, loungesOf } from '../lib/club';
import { fmtMoney } from '../lib/money';
import { fmtDate } from '../lib/night';
import { canViewClub, canTopUpClub, canOrderClub, canBillClub, canAdminClub, canSeatClub, canAuditClub } from '../lib/roles';

const REFRESH_MS = 8000;

/**
 * The club floor. Every table is a tile showing the card on it and what that card can still spend;
 * tapping one (or scanning its card) opens the sheet where the night's work happens.
 *
 * This screen knows nothing about events. It picks a CLUB, and the roles that decide what can be
 * done come from club membership - a gate scanner has no business here, and a waiter has none at
 * the door.
 */
export default function ClubView() {
  const { user } = useAuth();
  const { clubs: all, status: clubStatus, error: clubError, reload } = useClubs();
  const clubList = useMemo(() => all.filter((c) => canViewClub(user, c.id)), [all, user]);
  const [clubId, setClubId] = useSelectedClub(clubList);
  const toast = useToast();

  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [openCardId, setOpenCardId] = useState(null);
  const [openTableId, setOpenTableId] = useState(null);
  const [guestsOpen, setGuestsOpen] = useState(false);
  const [seatFilter, setSeatFilter] = useState(0);
  const [query, setQuery] = useState('');
  const [onlyRunning, setOnlyRunning] = useState(false);
  const [onlyWaiting, setOnlyWaiting] = useState(false);
  // The floor is two levels. A waiter works one of them, so the choice is remembered on the phone.
  const [lounge, setLoungeState] = useState(() => { try { return localStorage.getItem('dan_floor_lounge') || ''; } catch { return ''; } });
  const setLounge = (z) => { setLoungeState(z); try { localStorage.setItem('dan_floor_lounge', z); } catch { /* blocked */ } };
  // The waiting time on each tile moves by the minute, not by the poll.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(t);
  }, []);

  const can = useMemo(() => ({
    topUp: canTopUpClub(user, clubId),
    order: canOrderClub(user, clubId),
    bill: canBillClub(user, clubId),
    seat: canSeatClub(user, clubId),
    audit: canAuditClub(user, clubId),
    admin: canAdminClub(user, clubId),
  }), [user, clubId]);

  // Someone whose only job is loading cards has no use for a floor plan: they work at a counter.
  // Give them the till instead - scan, amount, done - and their own running total. Anyone who is
  // ALSO a viewer is there to look at the room, so they keep the floor.
  const tillOnly = can.topUp && !can.order && !can.bill && !can.admin && !can.audit;

  // The floor is polled rather than streamed: it is one small aggregate query, and a dropped
  // connection then costs at most one refresh instead of a stale screen nobody notices.
  const live = useRef(true);
  // Tables waiting on a waiter, read on the same beat as the floor itself. A failure here is
  // swallowed on purpose: a service badge that could not load must never take the floor down with
  // it, and the next tick is eight seconds away.
  const [calls, setCalls] = useState([]);

  const load = useCallback(async (signal) => {
    if (!clubId) return;
    try {
      setData(await club.overview(clubId, { signal }));
      setError('');
    } catch (e) {
      if (!signal?.aborted) setError(e.message);
    }
    try {
      setCalls((await club.serviceCalls(clubId, { signal })).calls);
    } catch { /* a badge is not worth an error banner */ }
  }, [clubId]);

  const answer = useCallback(async (callId) => {
    setCalls((c) => c.filter((x) => x.id !== callId));   // it is answered the moment someone goes
    try { await club.ackServiceCall(clubId, callId); } finally { load(); }
  }, [clubId, load]);

  useEffect(() => {
    if (!clubId || tillOnly) return undefined;   // the till needs no floor poll
    const ctrl = new AbortController();
    setData(null);
    load(ctrl.signal);
    const timer = setInterval(() => { if (!document.hidden && live.current) load(); }, REFRESH_MS);
    return () => { ctrl.abort(); clearInterval(timer); };
  }, [clubId, load, tillOnly]);

  // Pause polling while a sheet is open: refreshing underneath someone mid-order would replace the
  // numbers they are reading - and under a biller mid-split it would move the total they are
  // allocating against.
  useEffect(() => { live.current = !openCardId && !openTableId; }, [openCardId, openTableId]);

  const settings = data?.settings;
  const currency = settings?.currency || 'INR';
  const low = settings?.lowBalanceMinor || 0;

  const tables = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.tables || []).filter((t) => {
      if (lounge && t.zone !== lounge) return false;
      if (seatFilter && t.seats !== seatFilter) return false;
      if (onlyRunning && !(t.cardCount && t.openMinor > 0)) return false;
      if (onlyWaiting && waitingMinutes(t, now) < WAITING_MIN) return false;
      if (!q) return true;
      // Any card at the table matches the table: a biller looking for "Vishwakarma" wants the
      // table he is sitting at, not a dead end because his is the third card on it.
      return t.label.toLowerCase().includes(q)
        || (t.zone || '').toLowerCase().includes(q)
        || (t.cards || []).some((c) => (c.cardCode || '').toLowerCase().includes(q)
          || (c.guestName || '').toLowerCase().includes(q)
          || (c.guestPhone || '').toLowerCase().includes(q));
    });
  }, [data, seatFilter, query, onlyRunning, onlyWaiting, now, lounge]);
  const waitingCount = useMemo(
    () => (data?.tables || []).filter((t) => waitingMinutes(t, now) >= WAITING_MIN).length, [data, now]);

  /**
   * Where a tap on a table goes. One card is almost always one guest leaving or ordering, so it
   * opens that card directly; several means the tap is about the group, so it opens the table.
   */
  const openTable = useCallback((tb) => {
    if (!tb.cardCount) {
      if (can.seat) { setOpenTableId(tb.id); return; }
      toast.error(`Table ${tb.label} has nobody on it yet`);
      return;
    }
    if (tb.cardCount === 1) setOpenCardId(tb.cards[0].id);
    else setOpenTableId(tb.id);
  }, [toast, can.seat]);

  /** A card was scanned: open its sheet - a table card or a bar card, served and billed the same way. */
  const lookup = useCardLookup(clubId, { canRegister: can.topUp || can.seat });
  const onScan = useCallback(async (code) => {
    const card = await lookup(code);
    if (card) setOpenCardId(card.id);
    return !!card;
  }, [lookup]);

  if (clubStatus === 'error') return <div className="page"><LoadError what="your clubs" message={clubError} onRetry={reload} /></div>;
  if (clubStatus === 'loading') return <div className="page"><div className="card glass"><SkeletonBlock lines={4} /></div></div>;

  if (!clubList.length) {
    return (
      <div className="page">
        <h1 className="page-title">Floor</h1>
        <div className="card glass">
          <p className="muted">
            You are not on a club&apos;s staff yet. A master admin creates the club and gives you a role on it
            {canAdminClub(user, null) ? '' : ' — ask them for a till, waiter or biller role.'}
          </p>
        </div>
      </div>
    );
  }

  const t = data?.totals;
  const thisClub = clubList.find((c) => c.id === clubId);
  // Zeros rather than blanks before the first rupee of the night: nothing has happened yet is a
  // true answer, and the session opens itself the moment something does.
  const night = data?.tonight || { loadedMinor: 0, billedMinor: 0, refundedMinor: 0, bills: 0, tabsOpened: 0 };

  if (tillOnly) {
    const tillCurrency = clubList.find((c) => c.id === clubId)?.currency || 'INR';
    return (
      <div className="page">
        <div className="page-head">
          <h1 className="page-title">Top up</h1>
          {clubList.length > 1 && (
            <div className="toolbar" style={{ margin: 0 }}>
              <ClubPicker clubs={clubList} value={clubId} onChange={setClubId} style={{ maxWidth: 240 }} />
            </div>
          )}
        </div>
        <TopUpTill clubId={clubId} currency={tillCurrency} />
      </div>
    );
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title">Floor</h1>
        <div className="toolbar" style={{ margin: 0 }}>
          {/* Which night the floor is filing its money under. Before the first movement there is no
              session row yet, so the date comes from the club's own trading day either way. */}
          {data?.businessDate && (
            <span className="chip" title={data.session
              ? `Open since ${new Date(data.session.openedAt).toLocaleTimeString()}`
              : 'No money has moved yet tonight. The first top-up, round or bill opens the night.'}>
              <Icon name="calendar" size={13} />{fmtDate(data.businessDate)}{data.session ? '' : ' · not started'}
            </span>
          )}
          <ClubPicker clubs={clubList} value={clubId} onChange={setClubId} style={{ maxWidth: 240 }} />
          <ScanCardButton onCode={onScan} label="Scan card" />
          <button type="button" className="btn btn-secondary" onClick={() => setGuestsOpen(true)}>
            <Icon name="users" size={16} />Guests
          </button>
          {(thisClub?.canAdmin || thisClub?.canAudit) && (
            <Link className="btn btn-secondary" to={`/club/manage?club=${clubId}`}>
              <Icon name="shield" size={16} />{thisClub?.canAdmin ? 'Set up' : 'Records'}
            </Link>
          )}
        </div>
      </div>

      {error && <LoadError what="the floor" message={error} onRetry={() => load()} />}
      {!data && !error && <div className="card glass"><SkeletonBlock lines={5} /></div>}

      {t && (
        <div className="club-kpis">
          <Kpi label="Tables in use" value={`${t.occupied} / ${t.tables}`} sub={`${t.seatsOccupied} of ${t.seats} seats`} />
          {/* Guests, not tables: with a card per person this is the headcount in the room, and the
              standing figure says how far past the seating it has run. */}
          <Kpi label="Cards on the floor" value={String(t.cards)}
            sub={t.standing > 0 ? `${t.standing} standing` : 'all seated'} tone={t.standing > 0 ? 'warn' : ''} />
          {/* Tonight, and it really is tonight: these sum the movements tagged with this trading
              session, so they do not fall as tabs close and they do not count last Saturday. */}
          <Kpi label="Loaded tonight" value={fmtMoney(night.loadedMinor, currency)} sub={`${night.tabsOpened} tab${night.tabsOpened === 1 ? '' : 's'} opened`} />
          <Kpi label="Billed tonight" value={fmtMoney(night.billedMinor, currency)} sub={`${night.bills} bill${night.bills === 1 ? '' : 's'}`} />
          {/* These two are the floor as it stands right now, not a figure for the night. */}
          <Kpi label="On the cards" value={fmtMoney(t.balanceMinor, currency)} sub="still to spend" />
          <Kpi label="Served, unbilled" value={fmtMoney(t.openMinor, currency)} sub="open items to settle" tone={t.openMinor > 0 ? 'warn' : ''} />
          {(t.lowCards > 0 || t.negativeCards > 0) && (
            <Kpi label="Need attention" value={String(t.lowCards + t.negativeCards)}
              sub={t.negativeCards > 0 ? `${t.negativeCards} over balance` : 'low balance'} tone={t.negativeCards > 0 ? 'bad' : 'warn'} />
          )}
        </div>
      )}

      {data && (
        <>
          <div className="toolbar club-filters">
            <div className="input-group" style={{ maxWidth: 260 }}>
              <span className="input-addon"><Icon name="search" size={15} /></span>
              <input className="input" placeholder="Table, card or guest" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Find a table" />
            </div>
            {/* One group, so a phone can give the seven filters a single swipeable row instead of
                wrapping them into three. On a wide screen it is still just a flex row. */}
            {loungesOf(data.tables).some((z) => data.tables.some((t) => t.zone === z)) && (
              <div className="lounge-tabs" role="tablist" aria-label="Lounge">
                {['', ...loungesOf(data.tables)].map((z) => {
                  const here = data.tables.filter((t) => !z || t.zone === z);
                  const busy = here.filter((t) => t.cardCount > 0).length;
                  return (
                    <button key={z || 'all'} type="button" role="tab" aria-selected={lounge === z}
                      className={lounge === z ? 'on' : ''} onClick={() => setLounge(z)}>
                      <b>{z || 'Whole floor'}</b>
                      <small>{busy}/{here.length} tables in use</small>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="filter-chips">
              <div className="chips" role="group" aria-label="Filter by seats">
                {[0, ...seatSizes(data.tables)].map((s) => (
                  <button key={s} type="button" className={`chip-btn ${seatFilter === s ? 'on' : ''}`} onClick={() => setSeatFilter(s)}>
                    {s === 0 ? 'All sizes' : `${s}-seat`}
                  </button>
                ))}
              </div>
              <button type="button" className={`chip-btn ${onlyRunning ? 'on' : ''}`} onClick={() => setOnlyRunning((v) => !v)}>
                <Icon name="alert" size={14} />Unbilled only
              </button>
              {(waitingCount > 0 || onlyWaiting) && (
                <button type="button" className={`chip-btn ${onlyWaiting ? 'on' : ''}`} aria-pressed={onlyWaiting}
                  onClick={() => setOnlyWaiting((v) => !v)} title={`Unbilled for ${WAITING_MIN} minutes or more`}>
                  <Icon name="history" size={14} />Waiting for the bill · {waitingCount}
                </button>
              )}
            </div>
          </div>

          {data.tables.length === 0 ? (
            <div className="card glass">
              <p className="muted">
                This club has no tables yet.
                {thisClub?.canAdmin
                  ? <> Lay out the floor in <Link to={`/club/manage?club=${clubId}`}>Set up</Link>.</>
                  : ' An admin needs to lay out the floor.'}
              </p>
            </div>
          ) : tables.length === 0 ? (
            <div className="card glass"><p className="muted">No table matches that.</p></div>
          ) : (
            <div className="table-grid">
              {tables.map((tb) => (
                <TableTile key={tb.id} t={tb} currency={currency} low={low} onOpen={() => openTable(tb)}
                  calls={calls.filter((c) => c.tableId === tb.id)} onAnswer={answer} now={now} />
              ))}
            </div>
          )}
        </>
      )}

      {openTableId && !openCardId && (
        <TableSheet
          clubId={clubId} tableId={openTableId} can={can} currency={currency} lowBalanceMinor={low}
          onOpenCard={(id) => setOpenCardId(id)}
          onClose={() => { setOpenTableId(null); load(); }}
          onChanged={() => load()}
        />
      )}

      {openCardId && (
        <CardSheet
          clubId={clubId} cardId={openCardId} can={can} currency={currency} lowBalanceMinor={low}
          allowCustomItems={settings?.allowCustomItems !== false} settings={settings}
          onClose={() => { setOpenCardId(null); load(); }}
          onChanged={() => load()}
        />
      )}
      <Modal open={guestsOpen} onClose={() => setGuestsOpen(false)} title="Guests">
        <GuestsPanel clubId={clubId} currency={currency} canWrite={can.seat} />
      </Modal>
    </div>
  );
}

function Kpi({ label, value, sub, tone = '' }) {
  return (
    <div className={`card glass club-kpi ${tone}`}>
      <div className="label">{label}</div>
      <div className="stat">{value}</div>
      {sub && <div className="muted" style={{ fontSize: '.8rem' }}>{sub}</div>}
    </div>
  );
}

/**
 * One table, and the people on it.
 *
 * Each guest carries their own card, so the tile is a small stack rather than a single tab: the
 * group's combined spendable money is the big number, and under it are the first two or three names
 * with their own balances. Anyone past the table's seat count is counted as standing.
 */
// A table whose oldest unbilled round is older than this is flagged: they have probably finished,
// and nobody has brought the bill.
const WAITING_MIN = 30;
const waitingMinutes = (t, now) => (t.openMinor > 0 && t.oldestOpenAt
  ? Math.floor((now - new Date(t.oldestOpenAt).getTime()) / 60000) : 0);

// What a table can ask for from its QR, as the floor reads it.
const CALL_TEXT = { service: 'Service', bill: 'Bill please', topup: 'Top-up at table' };
const CALL_ICON = { service: 'users', bill: 'receipt', topup: 'plus' };

function TableTile({ t, currency, low, onOpen, calls = [], onAnswer, now }) {
  const call = calls[0];
  const state = tableState(t, low);
  const waited = waitingMinutes(t, now);
  const waiting = waited >= WAITING_MIN;
  const cards = t.cards || [];
  const shown = cards.slice(0, 3);
  const extra = cards.length - shown.length;
  const label = `Table ${t.label}, ${t.seats} seats, `
    + (t.cardCount ? `${t.cardCount} card${t.cardCount === 1 ? '' : 's'}${t.standing ? `, ${t.standing} standing` : ''}, ` : '')
    + STATE_LABELS[state];

  return (
    <button type="button" className={`table-tile is-${state} ${call ? 'is-calling' : ''} ${waiting ? 'is-waiting' : ''}`} onClick={onOpen}
      title={t.label} aria-label={`${label}${calls.length ? `. Asking for: ${calls.map((c) => CALL_TEXT[c.kind] || 'Service').join(', ')}` : ''}${waiting ? `. Unbilled for ${waited} minutes` : ''}`}>
      {/* A table asking for a waiter. It is deliberately the loudest thing on the tile and it sits
          above everything else, because somebody is sitting there waiting - and tapping it is the
          whole interaction: you press it on your way over. The inner element is a span, not a
          nested button, because the tile is already a button and a button inside a button is not
          valid HTML and does not reliably fire. */}
      {calls.map((c) => (
        <span key={c.id} className={`tt-calling is-${c.kind || 'service'}`}
          onClick={(e) => { e.stopPropagation(); onAnswer(c.id); }}
          role="button" tabIndex={0} aria-label={`${CALL_TEXT[c.kind] || 'Service'} - tap when you go`}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onAnswer(c.id); } }}>
          <Icon name={CALL_ICON[c.kind] || 'users'} size={13} />{CALL_TEXT[c.kind] || 'Service'} — tap when you go
        </span>
      ))}
      <span className="tt-head">
        <b className="tt-label">{t.label}</b>
        <span className="tt-seats"><Icon name="users" size={13} />{t.cardCount ? `${t.cardCount}/${t.seats}` : t.seats}</span>
        {/* The open-order count sits in the header row rather than floating over the tile's corner:
            pinned there it landed on the seat count, and on the label itself once a long label
            wrapped. The tile's aria-label already says what state the table is in, so this stays
            hidden from a screen reader. */}
        {t.openOrders > 0 && <span className="tt-badge" aria-hidden="true">{t.openOrders}</span>}
      </span>

      {t.cardCount ? (
        <>
          <span className="tt-amount">{fmtMoney(t.availableMinor, currency)}</span>
          <span className="tt-sub">spendable{t.cardCount > 1 ? ' across the table' : ''}</span>
          {t.openMinor > 0 && (
            <span className={`tt-held${waiting ? ' is-late' : ''}`}>
              {waiting && <Icon name="history" size={12} />}
              {fmtMoney(t.openMinor, currency)} unbilled{waiting ? ` · ${waited >= 120 ? `${Math.floor(waited / 60)}h` : `${waited} min`}` : ''}
            </span>
          )}
          <span className="tt-guests">
            {shown.map((c) => (
              <span key={c.id} className={`tt-guest${c.standing ? ' is-standing' : ''}`}>
                <span className="tt-guest-name">{c.tier && <span className={`tier-dot tier-${c.tier}`} title={c.tier === 'gold' ? 'Gold card' : 'Silver card'} />}{c.guestName || c.cardCode}</span>
                <span className="tt-guest-amt">{fmtMoney(c.availableMinor, currency)}</span>
              </span>
            ))}
            {extra > 0 && <span className="tt-guest tt-more">+{extra} more</span>}
          </span>
          {t.standing > 0 && <span className="tt-standing">{t.standing} standing</span>}
        </>
      ) : (
        <>
          <span className="tt-amount tt-empty">&mdash;</span>
          <span className="tt-sub">no cards</span>
        </>
      )}
    </button>
  );
}
