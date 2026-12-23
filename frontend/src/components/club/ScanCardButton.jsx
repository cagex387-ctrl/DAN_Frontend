import { lazy, Suspense, useState } from 'react';
import Modal from '../Modal';
import Icon from '../Icon';
import { unlock } from '../../lib/feedback';
import { CARD_FORMATS } from '../../lib/scanFormats';

// The camera and its decoder are a large download; they load only when someone opens the scanner.
const TicketScanner = lazy(() => import('../TicketScanner'));

/**
 * Scan a table card's QR code, or type the number when it will not read (a scratched card, a dead
 * camera) - the floor cannot stop for either.
 *
 * `onCode(code)` resolves true when the code was accepted, which closes the sheet. Returning false
 * keeps the camera open so the next card can be tried without reopening anything.
 */
export default function ScanCardButton({ onCode, label = 'Scan card', className = 'btn btn-secondary', title, extra }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState('');

  const submit = async (code) => {
    const clean = String(code || '').trim();
    if (!clean || busy) return;
    setBusy(true);
    unlock();   // first gesture of the night: lets the result tone play afterwards
    const ok = await onCode(clean);
    setBusy(false);
    if (ok) { setOpen(false); setManual(''); }
  };

  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)} title={title}>
        <Icon name="scan" size={16} />{label}
      </button>

      {open && (
        <Modal label="Scan a table card" onClose={() => setOpen(false)} className="club-scan-sheet">
          <div className="sheet-head">
            <h2>Scan a table card</h2>
            <button type="button" className="icon-btn" onClick={() => setOpen(false)} aria-label="Close"><Icon name="x" size={18} /></button>
          </div>

          <Suspense fallback={<div className="scanner-loading">Starting the camera…</div>}>
            {/* QR only. The gate reads 1D symbologies too; the floor never should - see lib/scanFormats. */}
            <TicketScanner onScanSuccess={submit} isProcessing={busy} formats={CARD_FORMATS} />
          </Suspense>

          {/* Anything the caller needs taken WITH the card - the guest's name and number when a
              card is being seated. It sits above the code box so it is filled in before the scan
              rather than chased down afterwards. */}
          <form className="sheet-form" onSubmit={(e) => { e.preventDefault(); submit(manual); }}>
            {extra}
            <label htmlFor="club-manual-code">Or type the card number</label>
            <div className="input-group">
              <input id="club-manual-code" className="input" value={manual} autoComplete="off"
                onChange={(e) => setManual(e.target.value)} placeholder="e.g. CARD-014" inputMode="text" />
              <button type="submit" className="btn" disabled={!manual.trim() || busy}>Open</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}
