import { useMemo, useState } from 'react';
import Modal from '../Modal';
import Icon from '../Icon';
import { useToast } from '../../contexts/toastContext';
import { club, LOUNGES, VENUE_LAYOUT, STANDARD_SEATS, MAX_SEATS, validSeats } from '../../lib/club';

/** The next free number after a prefix: I1..I10 exist, so the next is I11. */
function nextLabel(tables, prefix) {
  const re = new RegExp(`^${prefix.replace(/[^A-Za-z0-9-]/g, '')}(\\d+)$`, 'i');
  let max = 0;
  for (const t of tables || []) {
    const m = re.exec(t.label);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${max + 1}`;
}

const count = (tables, zone, seats) => (tables || []).filter((t) => t.zone === zone && t.seats === seats).length;

/**
 * The floor, by lounge and table size: how many there are and how many there should be. Apply adds
 * only the shortfall, so raising a number on a busy night adds tables without touching the ones in
 * use. It never deletes - lowering a number is done by taking a table out of the list, on purpose:
 * a table may have guests and a tab on it.
 */
export function FloorLayoutModal({ clubId, tables, onClose, onDone }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [prefix, setPrefix] = useState(() => Object.fromEntries(LOUNGES.map((l) => [l.zone, l.prefix])));
  const [want, setWant] = useState(() => Object.fromEntries(LOUNGES.map((l) => [l.zone, Object.fromEntries(
    STANDARD_SEATS.map((s) => [s, Math.max(count(tables, l.zone, s), VENUE_LAYOUT[l.zone]?.[s] || 0)]),
  )])));

  const plan = useMemo(() => LOUNGES.flatMap((l) => STANDARD_SEATS.map((s) => ({
    zone: l.zone, seats: s, prefix: prefix[l.zone] || l.prefix,
    count: Math.max(0, (Number(want[l.zone][s]) || 0) - count(tables, l.zone, s)),
  }))).filter((g) => g.count > 0), [want, prefix, tables]);
  const adding = plan.reduce((a, g) => a + g.count, 0);

  const apply = async () => {
    if (!adding) { onClose(); return; }
    setBusy(true);
    try {
      const r = await club.seedTables(clubId, plan);
      toast.ok(`${r.created} table${r.created === 1 ? '' : 's'} added`);
      onDone();
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };

  return (
    <Modal label="Floor layout" onClose={onClose} className="floor-layout">
      <div className="sheet-head">
        <h2>Floor layout</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
      </div>
      <p className="muted" style={{ marginTop: 0, fontSize: '.86rem' }}>
        How many tables each lounge should have. Raise a number at any time and Apply adds the difference;
        tables already there - and anyone sitting at them - are left alone.
      </p>
      {LOUNGES.map((l) => (
        <fieldset key={l.zone} className="layout-lounge">
          <legend>{l.zone}</legend>
          <label className="layout-prefix">
            <span>Names start with</span>
            <input className="input compact" value={prefix[l.zone]} maxLength={6}
              onChange={(e) => setPrefix((p) => ({ ...p, [l.zone]: e.target.value.replace(/[^A-Za-z0-9-]/g, '').toUpperCase() }))} />
          </label>
          {STANDARD_SEATS.map((s) => {
            const have = count(tables, l.zone, s);
            const n = Number(want[l.zone][s]) || 0;
            return (
              <div key={s} className="layout-row">
                <span className="layout-size">Tables for {s}</span>
                <span className="layout-stepper">
                  <button type="button" className="icon-btn" aria-label={`Fewer ${s}-seat tables in ${l.short}`}
                    disabled={n <= have} onClick={() => setWant((w) => ({ ...w, [l.zone]: { ...w[l.zone], [s]: Math.max(have, n - 1) } }))}>−</button>
                  <input className="input compact" type="number" min={have} max={200} value={want[l.zone][s]}
                    aria-label={`${s}-seat tables in ${l.zone}`}
                    onChange={(e) => setWant((w) => ({ ...w, [l.zone]: { ...w[l.zone], [s]: e.target.value } }))}
                    onBlur={() => setWant((w) => ({ ...w, [l.zone]: { ...w[l.zone], [s]: Math.max(have, Number(w[l.zone][s]) || 0) } }))} />
                  <button type="button" className="icon-btn" aria-label={`More ${s}-seat tables in ${l.short}`}
                    onClick={() => setWant((w) => ({ ...w, [l.zone]: { ...w[l.zone], [s]: n + 1 } }))}>+</button>
                </span>
                <span className="muted layout-have">{have} now{n > have ? ` · +${n - have}` : ''}</span>
              </div>
            );
          })}
        </fieldset>
      ))}
      <div className="sheet-actions">
        <button type="button" className="btn" onClick={apply} disabled={busy}>
          <Icon name="plus" size={16} />{adding ? `Add ${adding} table${adding === 1 ? '' : 's'}` : 'Nothing to add'}
        </button>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
      </div>
    </Modal>
  );
}

/** One table, made on the night: which lounge, how many seats (2, 4, or any party size), and its name. */
export function NewTableModal({ clubId, tables, onClose, onDone }) {
  const toast = useToast();
  const [zone, setZone] = useState(LOUNGES[0].zone);
  const [seats, setSeats] = useState(4);
  const [custom, setCustom] = useState('');
  const lounge = LOUNGES.find((l) => l.zone === zone);
  const [label, setLabel] = useState(() => nextLabel(tables, LOUNGES[0].prefix));
  const [busy, setBusy] = useState(false);
  const seatsN = seats === 'other' ? parseInt(custom, 10) : seats;

  const pickZone = (z) => {
    setZone(z);
    const l = LOUNGES.find((x) => x.zone === z);
    if (l) setLabel(nextLabel(tables, l.prefix));
  };

  const save = async (e) => {
    e.preventDefault();
    if (!validSeats(seatsN)) { toast.error(`Seats must be a whole number from 1 to ${MAX_SEATS}.`); return; }
    if (!label.trim()) { toast.error('The table needs a name.'); return; }
    setBusy(true);
    try {
      await club.createTable(clubId, { label: label.trim(), seats: seatsN, zone });
      toast.ok(`Table ${label.trim()} added to ${lounge?.short || zone}`);
      onDone();
    } catch (err) { toast.error(err.message); } finally { setBusy(false); }
  };

  return (
    <Modal label="New table" onClose={onClose}>
      <form onSubmit={save}>
        <div className="sheet-head">
          <h2>New table</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
        </div>
        <div className="form-row">
          <span className="label">Lounge</span>
          <div className="chips" role="group" aria-label="Lounge">
            {LOUNGES.map((l) => (
              <button key={l.zone} type="button" className={`chip-btn ${zone === l.zone ? 'on' : ''}`} aria-pressed={zone === l.zone}
                onClick={() => pickZone(l.zone)}>{l.zone}</button>
            ))}
          </div>
        </div>
        <div className="form-row">
          <span className="label">Seats</span>
          <div className="chips" role="group" aria-label="Seats">
            {STANDARD_SEATS.map((s) => (
              <button key={s} type="button" className={`chip-btn ${seats === s ? 'on' : ''}`} aria-pressed={seats === s} onClick={() => setSeats(s)}>
                Table for {s}
              </button>
            ))}
            <button type="button" className={`chip-btn ${seats === 'other' ? 'on' : ''}`} aria-pressed={seats === 'other'} onClick={() => setSeats('other')}>
              Bigger party
            </button>
          </div>
          {seats === 'other' && (
            <input className="input" type="number" min={1} max={MAX_SEATS} value={custom} autoFocus
              placeholder={`Seats, up to ${MAX_SEATS}`} aria-label="Seats for the party" onChange={(e) => setCustom(e.target.value)}
              style={{ marginTop: '.5rem', maxWidth: 180 }} />
          )}
        </div>
        <div className="form-row">
          <label className="label" htmlFor="nt-label">Name</label>
          <input id="nt-label" className="input" value={label} maxLength={20} onChange={(e) => setLabel(e.target.value)} style={{ maxWidth: 180 }} />
        </div>
        <div className="sheet-actions">
          <button type="submit" className="btn" disabled={busy}><Icon name="plus" size={16} />Add table</button>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        </div>
      </form>
    </Modal>
  );
}
