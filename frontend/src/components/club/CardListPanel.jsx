import { useCallback, useEffect, useRef, useState } from 'react';
import Icon from '../Icon';
import { SkeletonBlock, LoadError } from '../LoadState';
import { useToast } from '../../contexts/toastContext';
import { useDialog } from '../../hooks/useDialog';
import { club } from '../../lib/club';
import { saveBlob, safeName } from '../../lib/download';
import { readCodeFile } from '../../lib/codeList';

const PAGE = 50;
const BATCH = 5000; // the server takes this many codes per request

/**
 * The club's card list: every QR code it printed, and so the only cards it accepts.
 *
 * Laid out as the three things an admin does, in order - add the codes, check what was read,
 * switch protection on - so that someone setting this up for the first time the afternoon before
 * an event can follow it top to bottom without a manual. The list is codes only: who holds a card
 * and what is on it are taken at the counter when it is first used.
 */
export default function CardListPanel({ clubId, clubName, canWrite }) {
  const toast = useToast();
  const dialog = useDialog();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (signal) => {
    try {
      setData(await club.cardList(clubId, { q: q.trim(), limit }, { signal }));
      setError('');
    } catch (e) { if (!signal?.aborted) setError(e.message); }
  }, [clubId, q, limit]);

  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(() => load(ctrl.signal), q ? 250 : 0);   // let them finish typing
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [load, q]);

  const total = data?.total ?? 0;
  const enforced = !!data?.enforced;

  const setEnforced = async (on) => {
    const ok = await dialog.confirm(on ? {
      title: 'Only accept cards on the list?',
      message: `From now on the floor and the till will refuse any card that is not one of the ${total.toLocaleString()} on your list. Cards already in use tonight keep working.`,
      confirmLabel: 'Switch on',
    } : {
      title: 'Accept any card again?',
      message: 'Any QR code scanned at a table or the till will be accepted as a new card, including copies and cards from other venues.',
      confirmLabel: 'Switch off', danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await club.saveSettings(clubId, { listedCardsOnly: on });
      toast.ok(on ? 'Protection is on - only cards on the list are accepted.' : 'Protection is off - any card is accepted.');
      load();
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };

  const remove = async (code) => {
    if (!(await dialog.confirm({
      title: `Remove ${code} from the list?`,
      message: 'If this card is already in use tonight it keeps working. It just cannot be issued as a new card.',
      confirmLabel: 'Remove', danger: true,
    }))) return;
    try { await club.removeCardList(clubId, { codes: [code] }); toast.ok(`${code} removed from the list`); load(); }
    catch (e) { toast.error(e.message); }
  };

  const clearAll = async () => {
    if (!(await dialog.confirm({
      title: 'Clear the whole card list?',
      message: `All ${total.toLocaleString()} codes are removed. Cards in use are not affected. You can upload the list again at any time.`,
      confirmLabel: 'Clear the list', danger: true,
    }))) return;
    try { const r = await club.removeCardList(clubId, { all: true }); toast.ok(`${r.removed.toLocaleString()} codes removed`); load(); }
    catch (e) { toast.error(e.message); }
  };

  const download = async () => {
    try { saveBlob(await club.exportCardList(clubId), `card-list-${safeName(clubName || 'club')}.csv`); }
    catch (e) { toast.error(e.message); }
  };

  return (
    <div className="cardlist">
      {error && <LoadError what="the card list" message={error} onRetry={() => load()} />}

      <section className={`card glass cl-status ${enforced ? 'is-on' : ''}`} aria-live="polite">
        <div className="cl-status-icon"><Icon name={enforced ? 'shield' : 'alert'} size={26} /></div>
        <div className="cl-status-text">
          {!data ? <SkeletonBlock lines={2} /> : (
            <>
              <h2>{enforced ? 'Protected: only your cards are accepted' : total ? 'Not protected yet' : 'No card list yet'}</h2>
              <p className="muted">
                {enforced
                  ? `${total.toLocaleString()} cards on the list. A card that is not on it is refused at the tables and the till.`
                  : total
                    ? `${total.toLocaleString()} cards on the list, but any card is still accepted. Switch protection on when the list is complete.`
                    : 'Upload the QR codes of the cards you printed. Then only those cards can be used tonight - copies and cards from other venues are refused.'}
              </p>
            </>
          )}
        </div>
        {canWrite && data && total > 0 && (
          <button type="button" className={`btn ${enforced ? 'btn-secondary' : ''}`} disabled={busy} onClick={() => setEnforced(!enforced)}>
            {enforced ? 'Switch off' : 'Switch protection on'}
          </button>
        )}
      </section>

      {/* Only once the list has loaded: whether it starts open depends on whether there is a list. */}
      {canWrite && data && <AddCodes clubId={clubId} onAdded={load} hasList={total > 0} enforced={enforced} />}

      <section className="card glass">
        <div className="cl-head">
          <h3 className="club-sub">Cards on the list</h3>
          <div className="cl-actions">
            <button type="button" className="btn btn-secondary" onClick={download} disabled={!total}><Icon name="download" size={14} />Download</button>
            {canWrite && <button type="button" className="btn btn-secondary" onClick={clearAll} disabled={!total || enforced}
              title={enforced ? 'Switch protection off first' : ''}><Icon name="trash" size={14} />Clear all</button>}
          </div>
        </div>
        <div className="input-group" style={{ maxWidth: 320 }}>
          <span className="input-addon"><Icon name="search" size={15} /></span>
          <input className="input" value={q} onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }}
            placeholder="Find a card number" aria-label="Find a card number" inputMode="search" />
        </div>
        {!data ? <SkeletonBlock lines={4} /> : data.codes.length === 0 ? (
          <p className="muted cl-empty">{q ? `No card on the list matches "${q}".` : 'The list is empty.'}</p>
        ) : (
          <>
            <ul className="cl-list">
              {data.codes.map((c) => (
                <li key={c.code}>
                  <span className="cl-code">{c.code}</span>
                  <CardState card={c.card} />
                  {canWrite && <button type="button" className="icon-btn" aria-label={`Remove ${c.code}`} onClick={() => remove(c.code)}><Icon name="x" size={14} /></button>}
                </li>
              ))}
            </ul>
            <p className="muted cl-count">
              Showing {data.codes.length.toLocaleString()} of {data.matching.toLocaleString()}{q ? ' matching' : ''}
              {data.codes.length < data.matching && (
                <> · <button type="button" className="link-btn" onClick={() => setLimit((l) => l + PAGE * 2)}>Show more</button></>
              )}
            </p>
          </>
        )}
      </section>
    </div>
  );
}

function CardState({ card }) {
  if (!card) return <span className="chip cl-chip">Not used yet</span>;
  if (card.status === 'active') return <span className={`chip cl-chip good ${card.tier ? `tier-${card.tier}` : ''}`}>In use{card.tier ? ` · ${card.tier === 'gold' ? 'Gold' : 'Silver'}` : ''}</span>;
  return <span className="chip cl-chip">{card.status === 'closed' ? 'Used, settled' : card.status}</span>;
}

/** Step 1 and 2: give us the codes, see what we read, then add them. */
function AddCodes({ clubId, onAdded, hasList, enforced }) {
  const toast = useToast();
  const fileRef = useRef(null);
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [codes, setCodes] = useState(null);     // what was read from the file or the box
  const [preview, setPreview] = useState(null); // what the server says would happen
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(!hasList);
  useEffect(() => { if (!hasList) setOpen(true); }, [hasList]);

  const reset = () => { setText(''); setFileName(''); setCodes(null); setPreview(null); if (fileRef.current) fileRef.current.value = ''; };

  const check = async (list, name = '') => {
    if (!list.length) { toast.error('No card numbers found. Put one card number per line, or a column called card_code.'); return; }
    setBusy(true);
    try {
      // Preview each batch and add the counts up: a long list still gets one clear summary.
      const sum = { new: 0, already: 0, duplicates: 0, invalidCount: 0, invalid: [], sample: [] };
      for (let i = 0; i < list.length; i += BATCH) {
        const r = await club.addCardList(clubId, list.slice(i, i + BATCH), { dryRun: true });
        sum.new += r.new || 0; sum.already += r.already || 0; sum.duplicates += r.duplicates || 0; sum.invalidCount += r.invalidCount || 0;
        sum.invalid.push(...(r.invalid || []));
        if (sum.sample.length < 10) sum.sample.push(...(r.sample || []).slice(0, 10 - sum.sample.length));
      }
      setCodes(list); setFileName(name); setPreview(sum);
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };

  const pickFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.size > 2_000_000) { toast.error('That file is over 2 MB. Split it into smaller files.'); return; }
    try { await check(readCodeFile(await f.text()), f.name); }
    catch (err) { toast.error(err.message); }
  };

  const commit = async () => {
    setBusy(true);
    try {
      let added = 0;
      for (let i = 0; i < codes.length; i += BATCH) added += (await club.addCardList(clubId, codes.slice(i, i + BATCH))).added || 0;
      toast.ok(added ? `${added.toLocaleString()} card${added === 1 ? '' : 's'} added to the list` : 'Nothing new - every card was already on the list');
      reset(); onAdded(); setOpen(false);
    } catch (e) { toast.error(e.message); } finally { setBusy(false); }
  };

  const template = () => {
    const sample = 'card_code\nDAN-0001\nDAN-0002\nDAN-0003\n';
    saveBlob(new Blob([sample], { type: 'text/csv' }), 'card-list-template.csv');
  };

  if (!open) {
    return (
      <button type="button" className="btn btn-block cl-open" onClick={() => setOpen(true)}>
        <Icon name="plus" size={16} />Add more cards to the list
      </button>
    );
  }

  return (
    <section className="card glass cl-add">
      <div className="cl-head">
        <h3 className="club-sub">{hasList ? 'Add more cards' : 'Add your cards'}</h3>
        {hasList && <button type="button" className="icon-btn" aria-label="Close" onClick={() => { reset(); setOpen(false); }}><Icon name="x" size={16} /></button>}
      </div>

      {!preview ? (
        <>
          <ol className="cl-steps">
            <li><b>Upload the file</b> your printer gave you (CSV or text), <b>or paste</b> the card numbers below - one per line.</li>
            <li><b>Check</b> what we read before anything is saved.</li>
            <li>{enforced
              ? <>Added cards <b>work straight away</b> - protection is already on.</>
              : <><b>Switch protection on</b> above, so only these cards work.</>}</li>
          </ol>
          <div className="cl-pick">
            <button type="button" className="btn" disabled={busy} onClick={() => fileRef.current?.click()}><Icon name="file" size={15} />Choose a file</button>
            <input ref={fileRef} type="file" accept=".csv,.txt,text/csv,text/plain" hidden onChange={pickFile} />
            <button type="button" className="link-btn" onClick={template}>Download a sample file</button>
          </div>
          <label className="label" htmlFor="cl-paste">Or paste card numbers</label>
          <textarea id="cl-paste" className="input cl-paste" rows={5} value={text} onChange={(e) => setText(e.target.value)}
            placeholder={'DAN-0001\nDAN-0002\nDAN-0003'} spellCheck={false} autoCapitalize="characters" />
          <button type="button" className="btn btn-block" disabled={busy || !text.trim()} onClick={() => check(readCodeFile(text), '')}>
            {busy ? 'Reading…' : 'Check these numbers'}
          </button>
        </>
      ) : (
        <div className="cl-preview" aria-live="polite">
          <p className="muted">{fileName ? <>From <b>{fileName}</b>: </> : null}we read {codes.length.toLocaleString()} line{codes.length === 1 ? '' : 's'}.</p>
          <dl className="cl-counts">
            <div className="good"><dt>New cards</dt><dd>{preview.new.toLocaleString()}</dd></div>
            <div><dt>Already on the list</dt><dd>{preview.already.toLocaleString()}</dd></div>
            {preview.duplicates > 0 && <div><dt>Listed twice in the file</dt><dd>{preview.duplicates.toLocaleString()}</dd></div>}
            {preview.invalidCount > 0 && <div className="bad"><dt>Not a card number</dt><dd>{preview.invalidCount.toLocaleString()}</dd></div>}
          </dl>
          {preview.sample.length > 0 && <p className="muted cl-sample">For example: {preview.sample.join(', ')}{preview.new > preview.sample.length ? ', …' : ''}</p>}
          {preview.invalid.length > 0 && (
            <div className="alert alert-error" role="alert">
              <Icon name="alert" size={16} />
              <span>These lines were skipped because they do not look like card numbers: <b>{preview.invalid.slice(0, 8).join(', ')}</b>{preview.invalid.length > 8 ? ' …' : ''}</span>
            </div>
          )}
          <div className="cl-confirm">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={reset}>Start again</button>
            <button type="button" className="btn" disabled={busy || !preview.new} onClick={commit}>
              {busy ? 'Adding…' : preview.new ? `Add ${preview.new.toLocaleString()} card${preview.new === 1 ? '' : 's'}` : 'Nothing new to add'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
