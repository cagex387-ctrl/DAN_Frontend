import { useState, useEffect, useRef, useCallback } from 'react';
import TicketScanner from '../components/TicketScanner';
import Icon from '../components/Icon';
import { EventBanner } from '../components/EventLogo';
import { useAuth } from '../contexts/AuthContext';
import { api, ApiError } from '../lib/api';
import { feedback, isSoundOn, setSoundOn, unlock } from '../lib/feedback';
import { fmtDay } from '../lib/events';
import useOfflineSync from '../hooks/useOfflineSync';
import SyncStatus from '../components/SyncStatus';
import { store } from '../lib/storage';

const tallyKey = (uid, eid) => `dan_tally:${uid}:${eid}:${new Date().toLocaleDateString('en-CA')}`;

const RESULT_MS = 1500; // short pause so gate staff can scan the next person quickly
const ls = {
  get: (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`.padEnd(36, '0'));
const timeOf = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

// Map an API response onto one of three visually/audibly distinct outcomes.
function classify(err) {
  const reason = err?.data?.reason;
  if (reason === 'ALREADY_CHECKED_IN') return 'duplicate';
  if (reason === 'WRONG_DAY') return 'wrongday';
  if (reason === 'VOID') return 'void';
  if (reason === 'NOT_FOUND' || reason === 'WRONG_EVENT') return 'invalid';
  return 'error';
}
const TITLES = { success: 'Access granted', duplicate: 'Already used', wrongday: 'Not valid today', void: 'Ticket cancelled', invalid: 'Invalid ticket', error: 'Error' };
const ICONS = { success: 'check', duplicate: 'repeat', wrongday: 'calendar', void: 'ban', invalid: 'x', error: 'alert' };

export default function ScannerView() {
  const { user } = useAuth();
  const [events, setEvents] = useState([]);
  const [selectedEventId, setSelectedEventId] = useState(ls.get('dan_selected_event'));
  const [gateId, setGateId] = useState(ls.get('dan_gate_id') || user?.displayName || '');
  const [scanResult, setScanResult] = useState(null); // { kind, message, data }
  const [isProcessing, setIsProcessing] = useState(false);
  const [counts, setCounts] = useState({ ok: 0, bad: 0 });
  const [manual, setManual] = useState('');
  const [sound, setSound] = useState(isSoundOn());

  // Refs keep the scan handler stable while always reading current values.
  const busyRef = useRef(false);
  const stateRef = useRef({});
  useEffect(() => { stateRef.current = { selectedEventId, gateId, userId: user?.id }; }, [selectedEventId, gateId, user?.id]);

  // The tally survives a refresh: kept on the device per person + event + day, and topped up from the server's own record
  // of today's scans (so it is right even after the app was closed, or on another phone).
  useEffect(() => {
    if (!user?.id || !selectedEventId) { setCounts({ ok: 0, bad: 0 }); return undefined; }
    const key = tallyKey(user.id, selectedEventId);
    setCounts(store.getJson(key, { ok: 0, bad: 0 }));
    let alive = true;
    const from = new Date(); from.setHours(0, 0, 0, 0);
    const q = `eventId=${selectedEventId}&from=${encodeURIComponent(from.toISOString())}&limit=1`;
    Promise.all([api.get(`/api/checkin/history?${q}&result=ok`), api.get(`/api/checkin/history?${q}`)]).then(([ok, all]) => {
      if (!alive) return;
      setCounts((c) => {
        const n = { ok: Math.max(c.ok, ok.total), bad: Math.max(c.bad, all.total - ok.total) };
        store.setJson(key, n);
        return n;
      });
    }).catch(() => { /* offline: the saved tally is shown */ });
    return () => { alive = false; };
  }, [user?.id, selectedEventId]);
  const bump = (field) => setCounts((c) => {
    const { selectedEventId: eid, userId } = stateRef.current;
    const n = { ...c, [field]: c[field] + 1 };
    if (eid && userId) store.setJson(tallyKey(userId, eid), n);
    return n;
  });
  const timerRef = useRef(null);

  // Offline cache + two-way sync with the database for the selected event.
  const sync = useOfflineSync(selectedEventId, user?.id);
  const syncRef = useRef(sync);
  useEffect(() => { syncRef.current = sync; });

  // Browsers only allow audio after a tap — unlock on the first touch anywhere on this page.
  useEffect(() => {
    const once = () => unlock();
    window.addEventListener('pointerdown', once, { once: true });
    return () => window.removeEventListener('pointerdown', once);
  }, []);

  useEffect(() => {
    let alive = true;
    const apply = (list) => {
      setEvents(list);
      setSelectedEventId((cur) => {
        if (user?.assignedEventId) return user.assignedEventId;
        if (list.some((e) => e.id === cur)) return cur;
        return list[0]?.id || '';
      });
    };
    api.get('/api/events').then((data) => {
      if (!alive) return;
      ls.set('dan_events', JSON.stringify(data.events));
      apply(data.events);
    }).catch((e) => {
      if (!alive) return;
      let cached = null;
      try { cached = JSON.parse(ls.get('dan_events') || 'null'); } catch { /* ignore */ }
      if (cached?.length) apply(cached);            // offline start: use the last known event list
      else setScanResult({ kind: 'error', message: e.message });
    });
    return () => { alive = false; clearTimeout(timerRef.current); };
  }, [user]);

  useEffect(() => { if (selectedEventId) ls.set('dan_selected_event', selectedEventId); }, [selectedEventId]);
  useEffect(() => { ls.set('dan_gate_id', gateId); }, [gateId]);

  const handleScan = useCallback(async (decodedText) => {
    if (busyRef.current) return;
    const { selectedEventId: eventId, gateId: gate } = stateRef.current;
    busyRef.current = true;
    setIsProcessing(true);

    try {
      if (!eventId) throw new ApiError('Please select an event first', 0);
      const s = syncRef.current;
      const scanId = newId();            // the same id is used online and in the offline queue, so a retry can never double-count
      const g = gate || 'Unknown Gate';
      let data = null;

      if (navigator.onLine && s.reachable !== false) {
        try {
          data = await api.post('/api/checkin', { ticketCode: decodedText, eventId, gateId: g, scanId }, { timeout: 4000 });
          s.noteServer(data);                                        // keep the offline copy in step with the server's answer
        } catch (e) {
          if (e.status !== 0 && e.status < 500) { s.noteServer(e.data); throw e; }   // a real answer (duplicate, wrong day...): show it
          // status 0 = no network / too slow, 5xx = server hiccup: decide with the saved ticket list below and upload later
          // (the same scanId is reused, so the server can never count it twice)
        }
      }
      if (!data) {
        const off = await s.scanOffline({ code: decodedText, gate: g, scanId });
        if (!off.ok) throw Object.assign(new ApiError(off.data.message, 0), { data: off.data });
        data = off.data;
        s.flush();                                                   // upload right away if the connection is actually back
      }
      setScanResult({ kind: 'success', message: TITLES.success, data });
      bump('ok');
      feedback('success');
    } catch (e) {
      const kind = classify(e);
      const message = kind === 'error' ? e.message : (kind === 'duplicate' && e.data?.scope === 'today' ? 'Already entered today' : TITLES[kind]);
      setScanResult({ kind, message, detail: e.data?.message, data: e.data });
      bump('bad');
      feedback(kind === 'wrongday' || kind === 'void' ? 'invalid' : kind);
    } finally {
      timerRef.current = setTimeout(() => {
        setScanResult(null);
        busyRef.current = false;
        setIsProcessing(false);
      }, RESULT_MS);
    }
  }, []);

  const submitManual = (e) => {
    e.preventDefault();
    const code = manual.trim();
    if (!code) return;
    setManual('');
    handleScan(code);
  };

  const toggleSound = () => {
    const next = !sound;
    setSound(next);
    setSoundOn(next);
    if (next) feedback('success'); // audible confirmation (also unlocks audio)
  };

  const r = scanResult;
  const d = r?.data;
  const event = events.find((e) => e.id === selectedEventId);
  const canPick = !user?.assignedEventId;   // only a one-event gate is locked to its event

  return (
    <div className="scan-page">
      <EventBanner event={event || user?.assignedEvent} />

      <div className="scanner-bar">
        {canPick && (
          <select className="input" aria-label="Event" value={selectedEventId} onChange={(e) => setSelectedEventId(e.target.value)}>
            <option value="">Select event…</option>
            {events.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        )}
        <input className="input gate-input" aria-label="Gate name" value={gateId} onChange={(e) => setGateId(e.target.value)} placeholder="Gate" maxLength={60} />
        <div className="chips" aria-label="This session">
          <span className="chip chip-ok"><Icon name="check" size={14} />{counts.ok}</span>
          <span className="chip chip-bad"><Icon name="x" size={14} />{counts.bad}</span>
          <SyncStatus sync={sync} />
          <button type="button" className={`chip chip-btn ${sound ? '' : 'muted-chip'}`} onClick={toggleSound} aria-pressed={sound} aria-label={sound ? 'Mute sound' : 'Turn on sound'}>
            <Icon name={sound ? 'volume' : 'volumeOff'} size={16} />
          </button>
        </div>
      </div>

      {sync.conflicts.length > 0 && (
        <div className="alert alert-warn" role="alert" style={{ margin: '.6rem 1rem 0' }}>
          <Icon name="alert" size={16} />
          <span style={{ flex: 1 }}>
            {sync.conflicts.length} scan{sync.conflicts.length === 1 ? '' : 's'} admitted offline {sync.conflicts.length === 1 ? 'was' : 'were'} rejected on upload (ticket already used elsewhere): {sync.conflicts.map((c) => c.code).join(', ')}
          </span>
          <button type="button" className="icon-btn" onClick={sync.dismissConflicts} aria-label="Dismiss"><Icon name="x" size={14} /></button>
        </div>
      )}

      <div className="scanner-stage">
        <TicketScanner onScanSuccess={handleScan} isProcessing={isProcessing} />

        <form className="manual" onSubmit={submitManual}>
          <input className="input" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Can't scan? Type the number"
            inputMode="text" autoCapitalize="characters" autoComplete="off" spellCheck={false} maxLength={100} aria-label="Ticket number" />
          <button className="btn" disabled={!manual.trim() || isProcessing}>Check in</button>
        </form>

        {r && (
          <div className={`result result-${r.kind}`} role="status" aria-live="assertive">
            <div className="result-icon"><Icon name={ICONS[r.kind]} size={44} strokeWidth={3} /></div>
            <div className="result-title">{r.message}</div>
            {d?.offline && r.kind === 'success' && <div className="result-tag"><Icon name="wifiOff" size={14} />Saved offline · will sync</div>}
            {r.kind === 'success' && d?.people > 0 && (
              <div className="result-people"><Icon name="users" size={26} />Admit {d.people} {d.people === 1 ? 'person' : 'people'}</div>
            )}
            {d?.attendeeName && <div className="result-name">{d.attendeeName}</div>}
            {(d?.ticketType || d?.ticketCode) && <div className="result-meta">{[d.ticketType, d.ticketCode].filter(Boolean).join(' · ')}</div>}
            {r.kind === 'success' && d?.perks && <div className="result-meta">{d.perks}</div>}
            {r.kind === 'duplicate' && (
              <div className="result-meta">First scanned {timeOf(d?.checkedInAt)}{d?.checkedInBy ? ` at ${d.checkedInBy}` : ''}</div>
            )}
            {r.kind === 'wrongday' && d?.validDays?.length > 0 && (
              <div className="result-meta">Valid on {d.validDays.map(fmtDay).join(', ')}</div>
            )}
            {r.kind === 'void' && <div className="result-meta">Refunded or cancelled on the platform — do not admit</div>}
            {r.kind === 'invalid' && r.detail && <div className="result-meta">{r.detail}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
