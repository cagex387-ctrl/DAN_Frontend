import { netFailed, netOk, netMessage } from './net';

const BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');
const TIMEOUT_MS = 15000;

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export const apiUrl = (path) => `${BASE}${path}`;

export const getToken = () => {
  try { return localStorage.getItem('token'); } catch { return null; }
};
export const setToken = (t) => {
  try { t ? localStorage.setItem('token', t) : localStorage.removeItem('token'); } catch { /* storage blocked */ }
};

async function request(path, { method = 'GET', body, form, blob, rawBody, contentType, signal, timeout = TIMEOUT_MS } = {}) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (rawBody !== undefined) headers['Content-Type'] = contentType || 'application/octet-stream';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  signal?.addEventListener('abort', () => ctrl.abort());

  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method, headers, signal: ctrl.signal,
      body: form ?? rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    const timedOut = ctrl.signal.aborted;
    netFailed({ method, timedOut });
    throw new ApiError(netMessage({ method, timedOut }), 0);
  } finally {
    clearTimeout(timer);
  }
  netOk();

  if (blob && res.ok) return res.blob();

  let data = null;
  try { data = await res.json(); } catch { /* empty / non-JSON body */ }

  if (!res.ok) {
    if (res.status === 401 && token && !path.startsWith('/api/auth/login')) {
      setToken(null);
      window.dispatchEvent(new Event('auth:expired'));
    }
    throw new ApiError(data?.error || data?.message || `Request failed (${res.status})`, res.status, data);
  }
  return data;
}

export const api = {
  get: (p, o) => request(p, o),
  post: (p, body, o) => request(p, { method: 'POST', body, ...o }),
  patch: (p, body, o) => request(p, { method: 'PATCH', body, ...o }),
  del: (p, o) => request(p, { method: 'DELETE', ...o }),
  upload: (p, form) => request(p, { method: 'POST', form }),
  putBlob: (p, file, type = file.type || 'image/png') => request(p, { method: 'PUT', rawBody: file, contentType: type, timeout: 30000 }),
  download: (p) => request(p, { blob: true }),
};

// Report unexpected UI errors to the server audit log (best effort, de-duplicated).
const reported = new Set();
export function reportClientError(err) {
  try {
    if (!getToken()) return;
    const message = String(err?.message || err).slice(0, 300);
    if (reported.has(message) || reported.size > 20) return;
    reported.add(message);
    api.post('/api/logs/client', { message, stack: err?.stack, url: location.pathname }).catch(() => {});
  } catch { /* never throw from the reporter */ }
}
