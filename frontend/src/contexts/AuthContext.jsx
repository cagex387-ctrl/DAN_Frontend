import { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import { api, getToken, setToken } from '../lib/api';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    (async () => {
      if (getToken()) {
        try {
          const data = await api.get('/api/auth/me');
          try { localStorage.setItem('dan_user', JSON.stringify(data.user)); } catch { /* ignore */ }
          if (alive) setUser(data.user);
        } catch (e) {
          // Only drop the session when the server rejected it. With no connection, keep working from the saved profile.
          if (e.status === 401) setToken(null);
          else if (e.status === 0) {
            try { const cached = JSON.parse(localStorage.getItem('dan_user') || 'null'); if (cached && alive) setUser(cached); } catch { /* ignore */ }
          }
        }
      }
      if (alive) setLoading(false);
    })();

    const onExpired = () => setUser(null);
    window.addEventListener('auth:expired', onExpired);
    return () => { alive = false; window.removeEventListener('auth:expired', onExpired); };
  }, []);

  const login = useCallback(async (username, password) => {
    const data = await api.post('/api/auth/login', { username, password });
    setToken(data.token);
    try { localStorage.setItem('dan_user', JSON.stringify(data.user)); } catch { /* ignore */ }
    setUser(data.user);
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
  }, []);

  // replace the signed-in user (after a password change the server returns the fresh profile)
  const updateUser = useCallback((u) => {
    try { localStorage.setItem('dan_user', JSON.stringify(u)); } catch { /* ignore */ }
    setUser(u);
  }, []);

  const value = useMemo(() => ({ user, login, logout, loading, updateUser }), [user, login, logout, loading, updateUser]);

  return (
    <AuthContext.Provider value={value}>
      {loading ? <div className="page-loading">Loading…</div> : children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => useContext(AuthContext);
