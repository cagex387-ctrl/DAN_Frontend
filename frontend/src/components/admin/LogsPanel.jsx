import { useState, useEffect, useCallback, Fragment } from 'react';
import { api } from '../../lib/api';
import Icon from '../Icon';
import { saveBlob } from '../../lib/download';
import Pager from '../Pager';
import { SkeletonRows, LoadError } from '../LoadState';
import { useDebounced } from '../../hooks/useDebounced';

const LIMIT = 50;
// Every action the server writes, grouped the way people look for them. The old flat list stopped
// at the gate and tickets, so nothing from a club or an auction could be picked here at all.
const ACTION_GROUPS = [
  ['Gate', ['SCAN_OK', 'SCAN_DUPLICATE', 'SCAN_NOT_FOUND', 'SCAN_WRONG_DAY', 'SCAN_VOID', 'SCAN_DENIED',
    'OFFLINE_CONFLICT', 'TWO_COUNTERS', 'CONFLICT_RESOLVED']],
  ['Tickets', ['TICKET_CREATE', 'TICKET_UPDATE', 'TICKET_OVERRIDE', 'TICKET_VOID', 'TICKET_RESTORE', 'TICKETS_BULK',
    'TICKET_DELETE', 'TICKETS_IMPORT', 'TICKETS_EXPORT', 'TICKET_WHATSAPP_ISSUE', 'TICKET_WHATSAPP_SENT']],
  ['Club money', ['CLUB_TOPUP', 'CLUB_TOPUP_REFUSED', 'CLUB_ORDER', 'CLUB_ORDER_VOID', 'CLUB_BILL', 'CLUB_ADJUST',
    'CLUB_INSUFFICIENT', 'CLUB_LOW_BALANCE']],
  ['Club cards & tables', ['CLUB_CARD_REGISTER', 'CLUB_CARD_ASSIGN', 'CLUB_CARD_UNSEAT', 'CLUB_CARD_UPDATE', 'CLUB_CARD_UPGRADE', 'CLUB_CARD_LIST_ADD', 'CLUB_CARD_LIST_REMOVE', 'CLUB_CARD_CLOSE',
    'CLUB_SERVICE_ACK', 'CLUB_TABLE_CREATE', 'CLUB_TABLE_UPDATE', 'CLUB_TABLE_DELETE', 'CLUB_TABLES_SEED', 'CLUB_TABLE_QR_ROTATE']],
  ['Club set-up', ['CLUB_CREATE', 'CLUB_UPDATE', 'CLUB_DELETE', 'CLUB_SETTINGS', 'CLUB_MENU_CREATE', 'CLUB_MENU_UPDATE',
    'CLUB_MENU_DELETE', 'CLUB_SESSION_OPEN', 'CLUB_SESSION_CLOSE', 'CLUB_EXPORT']],
  ['Auction', ['AUCTION_CREATE', 'AUCTION_UPDATE', 'AUCTION_LOT_ADD', 'AUCTION_LOT_UPDATE', 'AUCTION_LOT_DELETE',
    'AUCTION_LOT_IMAGE_ADD', 'AUCTION_LOT_IMAGE_DELETE', 'AUCTION_LOT_OPEN', 'AUCTION_LOT_CLOSE', 'AUCTION_BID',
    'AUCTION_BID_RETRACT', 'AUCTION_SETTLE', 'CLUB_AUCTION_HELP_ACK', 'AUCTION_GUEST_ERROR', 'AUCTION_GUEST_ERROR_RESOLVED']],
  ['Events & people', ['EVENT_CREATE', 'EVENT_UPDATE', 'EVENT_DELETE', 'USER_CREATE', 'USER_UPDATE', 'USER_DELETE',
    'LOGIN_OK', 'LOGIN_FAIL', 'PASSWORD_CHANGED', 'PASSWORD_CHANGE_FAIL']],
  ['System', ['SERVER_ERROR', 'CLIENT_ERROR', 'MIRROR_ERROR', 'REPORT_EXPORT']],
];
const levelColor = { info: 'var(--text-secondary)', warn: 'var(--warn-color, #f59e0b)', error: 'var(--error-color)' };
const levelMark = { info: '', warn: '⚠ ', error: '✖ ' };   // not colour alone

export default function LogsPanel({ events }) {
  const [filters, setFilters] = useState({ level: '', action: '', eventId: '', clubId: '', search: '' });
  const [clubs, setClubs] = useState([]);
  useEffect(() => { api.get('/api/clubs').then((r) => setClubs(r.clubs || []), () => setClubs([])); }, []);
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ logs: [], total: 0 });
  const [summary, setSummary] = useState(null);
  const [live, setLive] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(null);
  const search = useDebounced(filters.search, 300);   // one request when typing stops, not one per key

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ page, limit: LIMIT });
      for (const [k, v] of Object.entries({ level: filters.level, action: filters.action, eventId: filters.eventId, clubId: filters.clubId, search })) if (v) qs.set(k, v);
      const [logs, sum] = await Promise.all([api.get(`/api/logs?${qs}`), api.get('/api/logs/summary')]);
      setData(logs);
      setSummary(sum.last24h);
      setError('');
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [filters.level, filters.action, filters.eventId, filters.clubId, search, page]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => { if (!document.hidden) load(); }, 5000);
    return () => clearInterval(t);
  }, [live, load]);

  const setF = (k) => (e) => { setPage(1); setFilters((f) => ({ ...f, [k]: e.target.value })); };
  const exportCsv = async () => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...filters, search })) if (v) qs.set(k, v);
    try { saveBlob(await api.download(`/api/logs/export?${qs}`), 'logs.csv'); } catch (e) { setError(e.message); }
  };
  const pages = Math.max(1, Math.ceil((data.total || 0) / LIMIT));
  const eventName = (id) => events.find((e) => e.id === id)?.name;
  const clubName = (id) => clubs.find((c) => c.id === id)?.name;
  const filtered = Boolean(filters.level || filters.action || filters.eventId || filters.clubId || filters.search);
  const clearFilters = () => { setPage(1); setFilters({ level: '', action: '', eventId: '', clubId: '', search: '' }); };

  return (
    <>
      {summary && (
        <div className="stat-grid" style={{ marginBottom: '1.5rem' }}>
          <Tile label="Admitted (24h)" value={summary.scansOk} color="var(--success-color)" />
          <Tile label="Duplicate scans (24h)" value={summary.duplicates} color="#f59e0b" />
          <Tile label="Unknown tickets (24h)" value={summary.notFound} color="#f59e0b" />
          <Tile label="Errors (24h)" value={summary.errors} color="var(--error-color)" />
        </div>
      )}

      <div className="card glass">
        <div className="toolbar">
          <select className="input compact" value={filters.level} onChange={setF('level')} aria-label="Level">
            <option value="">All levels</option><option value="info">Info</option><option value="warn">Warnings</option><option value="error">Errors</option>
          </select>
          <select className="input compact" value={filters.action} onChange={setF('action')} aria-label="Action">
            <option value="">All actions</option>
            {ACTION_GROUPS.map(([group, actions]) => (
              <optgroup key={group} label={group}>
                {actions.map((a) => <option key={a} value={a}>{a.replace(/_/g, ' ').toLowerCase()}</option>)}
              </optgroup>
            ))}
          </select>
          <select className="input compact" value={filters.eventId} onChange={setF('eventId')} aria-label="Event">
            <option value="">All events</option>
            {events.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
          {clubs.length > 0 && (
            <select className="input compact" value={filters.clubId} onChange={setF('clubId')} aria-label="Club">
              <option value="">All clubs</option>
              {clubs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          <input className="input compact" placeholder="Search barcode, user, message…" aria-label="Search logs" value={filters.search} onChange={setF('search')} />
          {filtered && <button type="button" className="btn btn-secondary compact" onClick={clearFilters}><Icon name="x" size={14} />Clear</button>}
          <label style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Live
          </label>
          <button className="btn btn-secondary" onClick={exportCsv}><Icon name="download" size={16} />Export CSV</button>
        </div>

        {error && <LoadError what="the logs" message={error} onRetry={load} />}

        <div style={{ overflowX: 'auto' }} aria-busy={loading}>
          <table className="table">
            <thead><tr><th scope="col">Time</th><th scope="col">Action</th><th scope="col">By</th><th scope="col">Barcode</th><th scope="col">Message</th></tr></thead>
            <tbody>
              {loading && !data.logs.length && <SkeletonRows rows={6} cols={5} />}
              {data.logs.map((l) => (
                <Fragment key={l.id}>
                  <tr role="button" tabIndex={0} aria-expanded={open === l.id}
                    onClick={() => setOpen(open === l.id ? null : l.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(open === l.id ? null : l.id); } }}>
                    <td style={{ whiteSpace: 'nowrap', color: 'var(--text-secondary)' }}>{new Date(l.ts).toLocaleString()}</td>
                    <td style={{ color: levelColor[l.level], fontWeight: 600, whiteSpace: 'nowrap' }}>{levelMark[l.level]}{l.action}</td>
                    <td>{l.actor_name || '—'}</td>
                    <td style={{ fontFamily: 'monospace' }}>{l.ticket_code || ''}</td>
                    <td>{l.message}</td>
                  </tr>
                  {open === l.id && (
                    <tr key={`${l.id}-d`}>
                      <td colSpan={5}>
                        <pre className="log-detail">{JSON.stringify({ event: eventName(l.event_id) || l.event_id || undefined, club: clubName(l.club_id) || l.club_id || undefined, ip: l.ip, ...l.meta }, null, 2)}</pre>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
              {!loading && data.logs.length === 0 && <tr><td colSpan={5} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-secondary)' }}>No log entries.</td></tr>}
            </tbody>
          </table>
        </div>

        <Pager page={page} pages={pages} total={data.total} onPage={setPage} noun="entries" />
      </div>
    </>
  );
}

function Tile({ label, value, color }) {
  return (
    <div className="card glass" style={{ borderTop: `4px solid ${color}` }}>
      <div style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>{label}</div>
      <div className="stat" style={{ fontSize: '2.5rem' }}>{value}</div>
    </div>
  );
}
