import { createContext, useContext, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from './AuthContext';
import { store, userKey } from '../lib/storage';

// The clubs this user works at (the server already filters them). The club world's counterpart to
// eventsContext - deliberately the same shape, so neither screen has to know about the other.
//   { clubs, status: 'loading' | 'ready' | 'error', error, reload }
export const ClubsContext = createContext({ clubs: [], status: 'loading', error: '', reload: () => {} });
export const useClubs = () => useContext(ClubsContext);

/**
 * The club a screen works on: remembered per user, kept in the URL as ?club=, falling back to the
 * first one they can see. Pass the list the screen allows (for example only the clubs they run).
 * @returns {[string, (id: string) => void]}
 */
export function useSelectedClub(list) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const key = userKey('club', user);
  const ok = (id) => !!id && list.some((c) => c.id === id);
  const urlId = params.get('club');
  const stored = store.get(key);
  const id = ok(urlId) ? urlId : ok(stored) ? stored : list[0]?.id || '';

  const select = useCallback((next) => {
    store.set(key, next || null);
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (next) n.set('club', next); else n.delete('club');
      n.delete('page');
      return n;
    }, { replace: true });
  }, [key, setParams]);

  return [id, select];
}
