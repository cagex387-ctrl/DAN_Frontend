import { useCallback, useEffect, useState } from 'react';
import Icon from '../Icon';
import { LoadError, SkeletonBlock } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { auction, bidUrl } from '../../lib/auction';
import { saveBlob, safeName, toCsv } from '../../lib/download';

/**
 * The stickers for the tables.
 *
 * One QR per table, encoding the absolute `/bid/<token>` URL a guest's camera opens cold. This is
 * the only place in the app that shows a table's bidding token, and it is admin-only on both
 * sides: the token is half of what gets a phone onto the bidding page.
 *
 * The encoder is lazy-loaded. A QR is Reed-Solomon plus mask selection, so unlike the Code 39 in
 * lib/ticketImage.js it is not worth hand-rolling — but it is also ~50 KB that nobody who is not
 * printing stickers should ever download, which is why it is behind `import()` rather than a
 * top-level import.
 *
 * Printing hides the rest of the app by visibility rather than by display, because the sheet sits
 * deep inside the manage page and hiding its ancestors would hide it too. See `.qr-sheet` in
 * index.css.
 */
export default function TableQrSheet({ clubId, clubName, onClose }) {
  const toast = useToast();
  const dialog = useDialog();
  const [tables, setTables] = useState(null);
  const [error, setError] = useState('');
  const [codes, setCodes] = useState({});     // tableId -> data URL
  const [encodeError, setEncodeError] = useState('');

  const load = useCallback(async (signal) => {
    try {
      setTables((await auction.tableQr(clubId, { signal })).tables);
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setTables(null);
    load(ctrl.signal);
    return () => ctrl.abort();
  }, [load]);

  // Draw every code once the list lands. A club with 80 tables is 80 encodes, which is fast enough
  // to do in one pass but not fast enough to do on every render.
  useEffect(() => {
    if (!tables?.length) return undefined;
    let live = true;
    (async () => {
      try {
        const { default: QRCode } = await import('qrcode');
        const out = {};
        for (const t of tables) {
          if (!live) return;
          out[t.id] = await QRCode.toDataURL(bidUrl(t.token), {
            width: 320, margin: 1, errorCorrectionLevel: 'M',
            // Black on white whatever the app's theme is: this is going on paper.
            color: { dark: '#000000', light: '#ffffff' },
          });
        }
        if (live) { setCodes(out); setEncodeError(''); }
      } catch {
        // The CSV below is the whole point of saying this rather than showing a blank sheet.
        if (live) setEncodeError('The QR drawer could not be loaded. Export the CSV below and make the stickers with any QR tool.');
      }
    })();
    return () => { live = false; };
  }, [tables]);

  // Printing swaps the page out from under the browser, so the class has to be off again
  // afterwards even if the user cancels the dialog — `afterprint` fires either way.
  const print = () => {
    document.body.classList.add('qr-print');
    const off = () => { document.body.classList.remove('qr-print'); window.removeEventListener('afterprint', off); };
    window.addEventListener('afterprint', off);
    window.print();
  };

  // The fallback the plan kept: table -> URL, make the stickers with any QR tool. It is also what
  // a venue hands a printer, who will not be logging into this app.
  const csv = () => {
    const body = toCsv(['table', 'zone', 'url'], (tables || []).map((t) => [t.label, t.zone || '', bidUrl(t.token)]));
    saveBlob(new Blob([body], { type: 'text/csv;charset=utf-8' }), `club-table-qr-${safeName(clubName || 'club')}.csv`);
  };

  const rotate = async (t) => {
    if (!await dialog.confirm({
      title: `New QR for table ${t.label}?`,
      message: 'Every sticker already printed for this table stops working the moment you do this. Do it when one has been photographed and shared.',
      confirmLabel: 'Rotate it', danger: true,
    })) return;
    try {
      await auction.rotateTableQr(clubId, t.id);
      toast.ok(`Table ${t.label} has a new QR — reprint its sticker`);
      load();
    } catch (e) { toast.error(e.message); }
  };

  return (
    <div className="card glass qr-sheet">
      <div className="creds-head">
        <h3 className="card-title" style={{ margin: 0 }}>Bidding QR codes</h3>
        <div className="qr-actions">
          <button type="button" className="btn btn-secondary" onClick={print}><Icon name="printer" size={15} />Print</button>
          <button type="button" className="btn btn-secondary" onClick={csv}><Icon name="download" size={15} />CSV</button>
          <button type="button" className="btn btn-secondary" onClick={onClose}><Icon name="x" size={15} />Close</button>
        </div>
      </div>

      <p className="muted qr-note">
        One per table, for the silent auction. A guest points a camera at it, scans their own card
        on the page that opens, and bids. Keep them on the tables they belong to — a bid is recorded
        against the table whose code was scanned.
      </p>

      {error && <LoadError what="the table codes" message={error} onRetry={() => load()} />}
      {encodeError && <div className="alert alert-warn" role="status"><Icon name="alert" size={16} /><span>{encodeError}</span></div>}

      {!tables ? <SkeletonBlock lines={4} /> : !tables.length ? (
        <p className="muted">No tables yet. Lay out the floor first and the codes appear here.</p>
      ) : (
        <div className="qr-grid">
          {tables.map((t) => (
            <figure key={t.id} className={`qr-tile${t.active ? '' : ' off'}`}>
              <div className="qr-img">
                {codes[t.id]
                  ? <img src={codes[t.id]} alt={`Bidding QR for table ${t.label}`} width={320} height={320} />
                  : <span className="muted">…</span>}
              </div>
              <figcaption>
                <b>{t.label}</b>
                {t.zone && <small className="muted"> · {t.zone}</small>}
                {!t.active && <span className="chip">out of service</span>}
                <small className="muted qr-hint">Scan to bid</small>
              </figcaption>
              <button type="button" className="btn btn-secondary qr-rotate" onClick={() => rotate(t)}>
                <Icon name="refresh" size={14} />New code
              </button>
            </figure>
          ))}
        </div>
      )}
    </div>
  );
}
