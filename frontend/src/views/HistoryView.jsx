import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { api } from '../lib/api';
import Icon from '../components/Icon';
import { hasRole } from '../lib/roles';

const LIMIT = 30;
const RESULTS = {
  SCAN_OK: ['Admitted', 'var(--success-color)'],
  SCAN_DUPLICATE: ['Already used', '#f59e0b'],
  SCAN_NOT_FOUND: ['Not found', 'var(--error-color)'],
  SCAN_WRONG_DAY: ['Wrong day', '#a78bfa'],
  SCAN_VOID: ['Cancelled', 'var(--error-color)'],
  SCAN_DENIED: ['Denied', 'var(--error-color)'],
};

export default function HistoryView() {
  const { user } = useAuth();
  const [f, setF] = useState({ search: '', result: '', from: '', to: '' });
  const [search, setSearch] = useState('');
  const [all, setAll] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ scans: [], total: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Debounce the search box
  useEffect(() => {
    const t = setTimeout(() => { setF((x) => ({ ...x, search })); setPage(1); }, 350);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ page, limit: LIMIT });
      if (f.search) qs.set('search', f.search);
      if (f.result) qs.set('result', f.result);
      if (f.from) qs.set('from', new Date(`${f.from}T00:00:00`).toISOString());
      if (f.to) qs.set('to', new Date(`${f.to}T23:59:59.999`).toISOString());
      if (all) qs.set('all', '1');
      setData(await api.get(`/api/checkin/history?${qs}`));
      setError('');
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [f, page, all]);

  useEffect(() => { load(); }, [load]);

  const change = (k) => (e) => { setPage(1); setF((x) => ({ ...x, [k]: e.target.value })); };
  const pages = Math.max(1, Math.ceil(data.total / LIMIT));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{all ? 'All Scans' : 'My Scans'}</h1>
          <p className="muted">Every ticket scanned from your account, newest first.</p>
        </div>
        {hasRole(user, 'admin') && (
          <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
            <input type="checkbox" checked={all} onChange={(e) => { setAll(e.target.checked); setPage(1); }} /> Show everyone's scans
          </label>
        )}
      </div>

      <div className="card glass">
        <div className="toolbar">
          <input className="input compact" placeholder="Search barcode or name…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <select className="input compact" value={f.result} onChange={change('result')} aria-label="Result">
            <option value="">All results</option>
            <option value="ok">Admitted</option>
            <option value="duplicate">Already used</option>
            <option value="notfound">Not found</option>
            <option value="wrongday">Wrong day</option>
            <option value="denied">Not allowed at this gate</option>
            <option value="void">Cancelled ticket</option>
          </select>
          <input type="date" className="input compact" value={f.from} onChange={change('from')} aria-label="From date" />
          <input type="date" className="input compact" value={f.to} onChange={change('to')} aria-label="To date" />
          <button className="btn btn-secondary" onClick={load}><Icon name="refresh" size={16} />Refresh</button>
        </div>

        {error && <div className="alert alert-error" role="alert">{error}</div>}

        <div style={{ overflowX: 'auto', opacity: loading ? 0.6 : 1 }}>
          <table className="table">
            <thead><tr><th>Time</th><th>Result</th><th>Barcode</th><th>Details</th>{all && <th>Scanner</th>}</tr></thead>
            <tbody>
              {data.scans.map((s) => {
                const [label, color] = RESULTS[s.action] || [s.action, 'inherit'];
                return (
                  <tr key={s.id}>
                    <td style={{ whiteSpace: 'nowrap', color: 'var(--text-secondary)' }}>{new Date(s.ts).toLocaleString()}</td>
                    <td style={{ color, fontWeight: 600, whiteSpace: 'nowrap' }}>{label}</td>
                    <td style={{ fontFamily: 'monospace' }}>{s.ticket_code || '—'}</td>
                    <td>{s.message}</td>
                    {all && <td>{s.actor_name}</td>}
                  </tr>
                );
              })}
              {!loading && data.scans.length === 0 && (
                <tr><td colSpan={5} style={{ textAlign: 'center', padding: '2rem', color: 'var(--text-secondary)' }}>No scans found.</td></tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="pager">
          <span style={{ color: 'var(--text-secondary)' }}>{data.total} scans</span>
          <span>
            <button className="btn btn-secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}><Icon name="left" size={16} />Prev</button>
            <span style={{ margin: '0 1rem' }}>{page} / {pages}</span>
            <button className="btn btn-secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next<Icon name="right" size={16} /></button>
          </span>
        </div>
      </div>
    </div>
  );
}
