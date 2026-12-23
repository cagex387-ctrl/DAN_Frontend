import { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '../lib/api';
import { store, userKey } from '../lib/storage';
import { useAuth } from './AuthContext';
import { EventsContext } from './eventsContext';

// One cached, scope-filtered events list for the whole app: shown instantly from the last copy on this device,
// refreshed in the background, with an honest error state (not "no events") when it cannot be loaded.
export default function EventsProvider({ children }) {
  const { user } = useAuth();
  const key = userKey('events', user);
  const [state, setState] = useState({ events: [], status: 'loading', error: '' });

  const reload = useCallback(async () => {
    if (!user) return;
    try {
      const d = await api.get('/api/events');
      store.setJson(key, d.events.map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'logo_url' && k !== 'poster_url'))));   // logos/posters are large: not cached on the device
      setState({ events: d.events, status: 'ready', error: '' });
    } catch (e) {
      setState((s) => ({ ...s, status: s.events.length ? 'ready' : 'error', error: e.message }));
    }
  }, [user, key]);

  useEffect(() => {
    if (!user) { setState({ events: [], status: 'loading', error: '' }); return; }
    const cached = store.getJson(key, null);
    setState(cached?.length ? { events: cached, status: 'ready', error: '' } : { events: [], status: 'loading', error: '' });
    reload();
  }, [user, key, reload]);

  const value = useMemo(() => ({ ...state, reload }), [state, reload]);
  return <EventsContext.Provider value={value}>{children}</EventsContext.Provider>;
}
