import { useCallback, useEffect, useMemo, useState } from 'react';
import Icon from '../Icon';
import { LoadError, SkeletonBlock } from '../LoadState';
import AuctionFigures from './AuctionFigures';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { club, clubs as clubsApi } from '../../lib/club';
import { fmtMoney } from '../../lib/money';
import { saveBlob, safeName } from '../../lib/download';
import { fmtDate, fmtWhen } from '../../lib/night';

/**
 * The trading night.
 *
 * Until now every club figure was all-time: the Report summed the ledger from the day the club was
 * created. A club cannot use a calendar date for this, because its night crosses midnight — a night
 * that opens 21:00 Friday and ends 04:00 Saturday is ONE night, and Friday's. So a night here is
 * the venue's local date shifted back by its cutover hour.
 *
 * Opening is not a chore anyone has to remember: the first movement of money opens the night by
 * itself. Only closing is deliberate, because only a person can say service is over — and closing
 * is what freezes the z-report, so a correction made two days later cannot quietly rewrite a night
 * the manager has already signed off.
 */
export default function NightSection({ clubId, clubName, clubRecord, canWrite = true, onClubChanged }) {
  const toast = useToast();
  const dialog = useDialog();
  const [sessions, setSessions] = useState(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(null);
  const [busy, setBusy] = useState('');

  const load = useCallback(async (signal) => {
    try {
      const { sessions: rows } = await club.sessions(clubId, { signal });
      setSessions(rows);
      setError('');
      // Default to the night that is running, or failing that the most recent one.
      setPicked((p) => (rows.some((r) => r.id === p) ? p : rows.find((r) => r.status === 'open')?.id || rows[0]?.id || null));
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setSessions(null);
    setPicked(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const open = useMemo(() => sessions?.find((s) => s.status === 'open') || null, [sessions]);
  // An older night left open is the thing a manager most needs pointed out: its z-report is not
  // frozen yet, so its figures are still moving.
  const stale = useMemo(
    () => (sessions || []).filter((s) => s.status === 'open' && s.id !== open?.id),
    [sessions, open],
  );

  const startNight = async () => {
    setBusy('open');
    try {
      const r = await club.openSession(clubId);
      toast.ok(r.already ? 'Tonight is already open' : `Night of ${r.session.businessDate} opened`);
      await load();
    } catch (e) { toast.error(e.message); } finally { setBusy(''); }
  };

  const closeNight = async (s, force = false) => {
    setBusy(s.id);
    try {
      const r = await club.closeSession(clubId, s.id, force ? { force: true } : {});
      toast.ok(`Night of ${s.businessDate} closed. Loaded ${fmtMoney(r.report?.loadedMinor || 0)}, billed ${fmtMoney(r.report?.billedMinor || 0)}.`);
      await load();
    } catch (e) {
      // 409 `unsettled` is not an error so much as a question: closing over a card that still holds
      // value is legitimate, so offer it rather than making the admin find a force switch.
      if (e.status === 409 && e.data?.code === 'unsettled') {
        const ok = await dialog.confirm({
          title: `Close the night of ${s.businessDate} anyway?`,
          message: `${e.message} The z-report will record what was left outstanding.`,
          confirmLabel: 'Close and freeze the z-report',
        });
        if (ok) { setBusy(''); return closeNight(s, true); }
      } else {
        toast.error(e.message);
      }
    } finally { setBusy(''); }
  };

  if (error) return <LoadError what="the nights" message={error} onRetry={() => load()} />;
  if (!sessions) return <div className="card glass"><SkeletonBlock lines={4} /></div>;

  return (
    <>
      <TradingDay club={clubRecord} canWrite={canWrite} onSaved={onClubChanged} />

      <div className="card glass" style={{ marginBottom: '1.25rem' }}>
        <div className="creds-head">
          <h3 className="card-title" style={{ margin: 0 }}>Tonight</h3>
          <button type="button" className="btn btn-secondary" onClick={() => load()}>
            <Icon name="refresh" size={15} />Refresh
          </button>
        </div>

        {open ? (
          <>
            <p style={{ margin: '0 0 .6rem' }}>
              <b>{fmtDate(open.businessDate)}</b>
              {open.seq > 1 && <span className="chip" style={{ marginLeft: '.4rem' }}>session {open.seq}</span>}
              <span className="chip" style={{ marginLeft: '.4rem' }}>open</span>
            </p>
            <p className="muted" style={{ fontSize: '.82rem' }}>
              Opened {fmtWhen(open.openedAt)}{open.openedByName ? ` by ${open.openedByName}` : ' by the first movement of money'}.
            </p>
            {canWrite && (
              <div className="sheet-actions">
                <button type="button" className="btn" disabled={busy === open.id} onClick={() => closeNight(open)}>
                  <Icon name="check" size={15} />{busy === open.id ? 'Closing…' : 'Close the night (z-report)'}
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <p className="muted" style={{ margin: '0 0 .6rem' }}>
              No night is running. The first top-up, round or bill will open one by itself — open it here
              only if you want the floor screen to show the date before service starts.
            </p>
            {canWrite && (
              <div className="sheet-actions">
                <button type="button" className="btn btn-secondary" disabled={busy === 'open'} onClick={startNight}>
                  <Icon name="plus" size={15} />{busy === 'open' ? 'Opening…' : 'Open tonight'}
                </button>
              </div>
            )}
          </>
        )}

        {stale.length > 0 && (
          <div className="alert alert-warn" role="status" style={{ marginTop: '.9rem' }}>
            <Icon name="alert" size={16} />
            <span>
              {stale.length === 1 ? 'An earlier night was never closed' : `${stale.length} earlier nights were never closed`}
              {' '}({stale.map((s) => fmtDate(s.businessDate)).join(', ')}). Their figures are not frozen yet — close
              them below to sign them off.
            </span>
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="card glass">
          <h3 className="card-title">The nights</h3>
          {sessions.length === 0 ? (
            <p className="muted">No night has traded yet.</p>
          ) : (
            <ul className="club-list">
              {sessions.map((s) => (
                <li key={s.id} className={picked === s.id ? 'on' : ''}>
                  <button type="button" className="cl-name" style={{ background: 'none', border: 0, textAlign: 'left', cursor: 'pointer', color: 'inherit' }}
                    onClick={() => setPicked(s.id)}>
                    <b>{fmtDate(s.businessDate)}</b>
                    {s.seq > 1 && <small className="muted"> · session {s.seq}</small>}
                    {s.status === 'open'
                      ? <span className="chip" style={{ marginLeft: '.4rem' }}>open</span>
                      : <small className="muted"> · {fmtMoney(s.billedMinor || 0)} billed</small>}
                  </button>
                  {s.status === 'open' && (
                    <span className="row-actions">
                      {canWrite && (
                        <button type="button" className="btn btn-secondary" disabled={busy === s.id} onClick={() => closeNight(s)}>
                          {busy === s.id ? 'Closing…' : 'Close'}
                        </button>
                      )}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <ZReport clubId={clubId} clubName={clubName} sessionId={picked} />
      </div>
    </>
  );
}

/**
 * Where the club is, and when its night rolls over. These two settings decide which night every
 * rupee is filed under, so they belong next to the nights themselves rather than buried in the
 * money settings.
 */
function TradingDay({ club: c, canWrite = true, onSaved }) {
  const toast = useToast();
  const [tz, setTz] = useState('');
  const [hour, setHour] = useState('6');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTz(c?.timezone || 'Asia/Kolkata');
    setHour(String(c?.dayCutoverHour ?? 6));
  }, [c?.id, c?.timezone, c?.dayCutoverHour]);

  const zones = useMemo(() => {
    try { return Intl.supportedValuesOf('timeZone'); } catch { return []; }
  }, []);

  if (!c) return null;
  const dirty = tz !== (c.timezone || 'Asia/Kolkata') || Number(hour) !== (c.dayCutoverHour ?? 6);

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await clubsApi.update(c.id, { timezone: tz, dayCutoverHour: Number(hour) });
      toast.ok('Trading day saved');
      onSaved?.();
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  return (
    <form className="card glass sheet-form" onSubmit={save} style={{ maxWidth: 560, marginBottom: '1.25rem' }}>
      <h3 className="card-title" style={{ marginTop: 0 }}>The trading day</h3>

      <label htmlFor="td-tz">The venue&apos;s timezone</label>
      {zones.length ? (
        <select id="td-tz" className="input" value={tz} onChange={(e) => setTz(e.target.value)} style={{ maxWidth: 280 }}>
          {!zones.includes(tz) && <option value={tz}>{tz}</option>}
          {zones.map((z) => <option key={z} value={z}>{z}</option>)}
        </select>
      ) : (
        <input id="td-tz" className="input" value={tz} onChange={(e) => setTz(e.target.value)} maxLength={64} style={{ maxWidth: 280 }} />
      )}
      <p className="muted" style={{ fontSize: '.8rem' }}>
        The server runs on UTC. Every night is dated in the venue&apos;s own time, not the server&apos;s.
      </p>

      <label htmlFor="td-hour">A new night starts at</label>
      <select id="td-hour" className="input" value={hour} onChange={(e) => setHour(e.target.value)} style={{ maxWidth: 180 }}>
        {Array.from({ length: 24 }, (_, h) => (
          <option key={h} value={String(h)}>{String(h).padStart(2, '0')}:00</option>
        ))}
      </select>
      <p className="muted" style={{ fontSize: '.8rem' }}>
        Local time. At 06:00 — the usual choice — a night that runs from 21:00 Friday to 04:00 Saturday counts
        entirely as Friday, which is how the takings are actually read. Set it to 00:00 to use the calendar date.
      </p>

      {canWrite && (
        <div className="sheet-actions">
          <button className="btn" type="submit" disabled={busy || !dirty}>
            <Icon name="save" size={15} />{busy ? 'Saving…' : 'Save the trading day'}
          </button>
        </div>
      )}
    </form>
  );
}

/** One night's z-report: the frozen snapshot once closed, computed live while it is still running. */
function ZReport({ clubId, clubName, sessionId }) {
  const toast = useToast();
  const [r, setR] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async (signal) => {
    if (!sessionId) { setR(null); return; }
    try {
      setR((await club.sessionReport(clubId, sessionId, { signal })).report);
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId, sessionId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setR(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  const dl = async (what, fn) => {
    try { saveBlob(await fn(), `club-${what}-${safeName(clubName || 'club')}-${r?.session?.businessDate || 'all'}.csv`); }
    catch (e) { toast.error(e.message); }
  };

  if (!sessionId) return <div className="card glass"><p className="muted">Pick a night to see its z-report.</p></div>;
  if (error) return <LoadError what="the z-report" message={error} onRetry={() => load()} />;
  if (!r) return <div className="card glass"><SkeletonBlock lines={5} /></div>;

  const s = r.session || {};
  return (
    <div className="card glass">
      <div className="creds-head">
        <h3 className="card-title" style={{ margin: 0 }}>{fmtDate(s.businessDate)}{s.seq > 1 ? ` · session ${s.seq}` : ''}</h3>
        <span className="chip">{s.status === 'closed' ? (s.frozen ? 'frozen' : 'closed') : 'still running'}</span>
      </div>

      <p className="muted" style={{ fontSize: '.8rem' }}>
        {s.status === 'closed'
          ? (s.frozen
            ? `Closed ${fmtWhen(s.closedAt)}${s.closedByName ? ` by ${s.closedByName}` : ''}. These are the figures as they stood at that moment and they will not change.`
            : 'Reconstructed from the ledger — this night traded before nightly sessions existed, so there is no snapshot from the time.')
          : 'Still open, so these figures are being computed now and will keep moving until the night is closed.'}
      </p>

      <ul className="breakdown">
        <Row label="Loaded onto cards" value={fmtMoney(r.loadedMinor)} />
        <Row label="Billed" value={fmtMoney(r.billedMinor)} extra={`${r.bills} bills`} />
        <Row label="Unused on closing" value={fmtMoney(r.refundedMinor)} />
        {r.adjustedMinor !== 0 && <Row label="Corrections" value={fmtMoney(r.adjustedMinor)} />}
        {r.tabsOpened != null && <Row label="Tabs opened" value={String(r.tabsOpened)} extra={r.tabsClosed != null ? `${r.tabsClosed} closed` : ''} />}
        <Row label="Cancelled rounds" value={String(r.voidOrders)} />
        <Row label="Pushed past a balance" value={String(r.overLimitOrders)} />
      </ul>

      {r.closedUnsettled && (
        <div className="alert alert-warn" role="status" style={{ marginTop: '.7rem' }}>
          <Icon name="alert" size={16} />
          <span>
            Closed with {r.unsettledOpenOrders || 0} round(s) unbilled and {r.unsettledCards || 0} card(s)
            still holding {fmtMoney(r.unsettledBalanceMinor || 0)}.
          </span>
        </div>
      )}

      <AuctionFigures clubId={clubId} sessionId={sessionId} flat />

      <div className="toolbar" style={{ marginBottom: 0 }}>
        <button type="button" className="btn btn-secondary" onClick={() => dl('ledger', () => club.exportLedger(clubId, sessionId))}>
          <Icon name="download" size={15} />Ledger CSV
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => dl('bills', () => club.exportBills(clubId, sessionId))}>
          <Icon name="download" size={15} />Bills CSV
        </button>
      </div>
    </div>
  );
}

function Row({ label, value, extra }) {
  return (
    <li>
      <span>{label}</span>
      {extra ? <small className="muted">{extra}</small> : <small />}
      <b>{value}</b>
    </li>
  );
}
