// localStorage that never throws (private windows, blocked storage, previews) and keys that belong to one user,
// so two people sharing a phone do not inherit each other's selections.
export const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) {
    try { if (value === null || value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* ignore */ }
  },
  getJson(key, fallback = null) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  setJson(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ } },
};

export const userKey = (name, user) => `dan_${name}:${user?.id || 'anon'}`;
