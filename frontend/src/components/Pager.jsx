import Icon from './Icon';

/** Prev / "3 / 12" / Next, plus a rows-per-page choice when `sizes` is given. */
export default function Pager({ page, pages, total, onPage, limit, sizes, onLimit, noun = 'items' }) {
  return (
    <div className="pager">
      <span style={{ color: 'var(--text-secondary)' }}>
        {Number(total || 0).toLocaleString()} {noun}
        {sizes && (
          <select className="input compact" style={{ marginLeft: '.75rem', width: 'auto', flex: 'none' }} value={limit} onChange={(e) => onLimit(Number(e.target.value))} aria-label="Rows per page">
            {sizes.map((n) => <option key={n} value={n}>{n} / page</option>)}
          </select>
        )}
      </span>
      <span>
        <button className="btn btn-secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}><Icon name="left" size={16} />Prev</button>
        <span style={{ margin: '0 1rem' }} aria-live="polite">{page} / {pages}</span>
        <button className="btn btn-secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next<Icon name="right" size={16} /></button>
      </span>
    </div>
  );
}
