import { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '../lib/api';
import { store, userKey } from '../lib/storage';
import { useAuth } from './AuthContext';
import { hasAnyClubRole } from '../lib/roles';
import { ClubsContext } from './clubsContext';

/**
 * One cached list of the clubs this person works at: shown instantly from the last copy on this
 * device, refreshed in the background, with an honest error state rather than "no clubs" when it
 * cannot be loaded. The same arrangement as EventsProvider, kept separate on purpose - a gate
 * scanner never fetches clubs, and floor staff never fetch events.
 */
export default function ClubsProvider({ children }) {
  const { user } = useAuth();
  const key = userKey('clubs', user);
  const works = hasAnyClubRole(user);
  const [state, setState] = useState({ clubs: [], status: 'loading', error: '' });

  const reload = useCallback(async () => {
    if (!user || !works) return;
    try {
      const d = await api.get('/api/clubs');
      store.setJson(key, d.clubs);
      setState({ clubs: d.clubs, status: 'ready', error: '' });
    } catch (e) {
      setState((s) => ({ ...s, status: s.clubs.length ? 'ready' : 'error', error: e.message }));
    }
  }, [user, key, works]);

  useEffect(() => {
    // Nobody with no club job should be making this request at all.
    if (!user || !works) { setState({ clubs: [], status: 'ready', error: '' }); return; }
    const cached = store.getJson(key, null);
    setState(cached?.length ? { clubs: cached, status: 'ready', error: '' } : { clubs: [], status: 'loading', error: '' });
    reload();
  }, [user, key, works, reload]);

  const value = useMemo(() => ({ ...state, reload }), [state, reload]);
  return <ClubsContext.Provider value={value}>{children}</ClubsContext.Provider>;
}
