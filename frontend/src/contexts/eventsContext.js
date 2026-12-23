import { createContext, useContext, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from './AuthContext';
import { store, userKey } from '../lib/storage';

// The events this user can see (the server already filters them by role). Shared by every screen.
//   { events, status: 'loading' | 'ready' | 'error', error, reload }
export const EventsContext = createContext({ events: [], status: 'loading', error: '', reload: () => {} });
export const useEvents = () => useContext(EventsContext);

/**
 * The event a screen works on: remembered per user, kept in the URL as ?event=, falls back to the first allowed one.
 * Pass the list the screen allows (for example only the events the user administers).
 * @returns {[string, (id: string) => void]}
 */
export function useSelectedEvent(list) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const key = userKey('event', user);
  const ok = (id) => !!id && list.some((e) => e.id === id);
  const urlId = params.get('event');
  const stored = store.get(key);
  const id = ok(urlId) ? urlId : ok(stored) ? stored : list[0]?.id || '';

  const select = useCallback((next) => {
    store.set(key, next || null);
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (next) n.set('event', next); else n.delete('event');
      n.delete('page');   // a page number only makes sense inside one event's list
      return n;
    }, { replace: true });
  }, [key, setParams]);

  return [id, select];
}
