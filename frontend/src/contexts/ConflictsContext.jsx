import { createContext, useContext, useEffect, useState, useCallback, useMemo } from 'react';
import { useAuth } from './AuthContext';
import { api } from '../lib/api';
import { openStream } from '../lib/sse';
import { feedback } from '../lib/feedback';
import { hasRole, hasAnyClubRole, adminClubIds } from '../lib/roles';

// Admin-only: tickets flagged for review (admitted twice by two offline phones, or scanned at two counters).
// Loaded once, kept live by the server-sent alert stream, and persisted in the database until an admin reviews them.
const ConflictsContext = createContext({
  conflicts: [], open: 0, latest: null, dismissLatest: () => {}, resolve: async () => {},
  clubAlert: null, dismissClub: () => {},
});

// Club-floor notifications that ride the same admin stream: a card that cannot cover what a waiter
// is serving, a tab pushed past its balance, or a balance running low.
const CLUB_ACTIONS = {
  CLUB_INSUFFICIENT: 'Card cannot cover the order',
  CLUB_OVER_LIMIT: 'Tab pushed past its balance',
  CLUB_LOW_BALANCE: 'Card balance running low',
  CLUB_SERVICE_CALL: 'A table is asking for service',
  CLUB_AUCTION_HELP: 'A table needs help with the auction',
};

export function ConflictsProvider({ children }) {
  const { user } = useAuth();
  const admin = hasRole(user, 'admin');
  // A club admin gets floor alerts but no flagged-ticket list; an event admin the other way round.
  const clubAdmin = hasAnyClubRole(user) && (adminClubIds(user) === null || adminClubIds(user).length > 0);
  const streaming = admin || clubAdmin;
  const [conflicts, setConflicts] = useState([]);
  const [latest, setLatest] = useState(null);
  const [clubAlert, setClubAlert] = useState(null);

  const load = useCallback(async () => {
    try { setConflicts((await api.get('/api/conflicts?status=open')).conflicts); } catch { /* keep what we have */ }
  }, []);

  useEffect(() => {
    if (!streaming) { setConflicts([]); setClubAlert(null); return undefined; }
    if (admin) load();
    const refresh = setInterval(() => { if (!document.hidden && admin) load(); }, 30000);   // picks up attempt-count changes
    let down = false;
    const stop = openStream('/api/alerts/stream', {
      onState: (connected) => { if (connected && down && admin) load(); down = !connected; },  // catch up after a drop
      onEvent: (_name, a) => {
        if (CLUB_ACTIONS[a?.action]) {
          setClubAlert({ ...a, title: CLUB_ACTIONS[a.action] });
          feedback(a.level === 'error' ? 'invalid' : 'duplicate');
          return;
        }
        if (a?.action !== 'TICKET_FLAGGED' || !a.conflict) return;
        setConflicts((prev) => [a.conflict, ...prev.filter((c) => c.id !== a.conflict.id)]);
        setLatest({ ...a.conflict, message: a.message });
        feedback('invalid');                                                         // audible / vibrate cue
      },
    });
    return () => { stop(); clearInterval(refresh); };
  }, [admin, streaming, load]);

  const resolve = useCallback(async (id, note) => {
    await api.patch(`/api/conflicts/${id}/resolve`, { note: note || undefined });
    setConflicts((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const value = useMemo(() => ({
    conflicts, open: conflicts.length, latest, dismissLatest: () => setLatest(null), resolve,
    clubAlert, dismissClub: () => setClubAlert(null),
  }), [conflicts, latest, resolve, clubAlert]);

  return <ConflictsContext.Provider value={value}>{children}</ConflictsContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export const useConflicts = () => useContext(ConflictsContext);
