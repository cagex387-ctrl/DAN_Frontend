import { apiUrl, ApiError } from './api';
import { netFailed, netOk } from './net';

// The guest's half of the silent auction.
//
// This deliberately does NOT go through lib/api.js. That client reads the staff token out of
// localStorage, attaches it to every call, and clears it on any 401 - so a manager opening the bid
// page on their own phone to show a guest how it works would be signed out of the floor mid-service.
// The two sessions have to coexist on one device, which is what the separate key below is for.
//
// The token is kept in localStorage, not sessionStorage. sessionStorage was the first choice, on
// the reasoning that a bidding session belongs to one tab - but on a phone that is simply wrong. A
// guest locks their screen, takes a call, closes the tab by accident, and comes back to a page
// demanding they find their card and scan it again in a dark room. localStorage is safe here
// precisely because the token is not long-lived: signBidToken in backend/src/middleware/auth.js
// gives it six hours, so it lasts the evening and expires on its own afterwards.

const KEY = 'dan_bid_token';

export const getBidToken = () => {
  try { return localStorage.getItem(KEY); } catch { return null; }
};
export const setBidToken = (t) => {
  try { t ? localStorage.setItem(KEY, t) : localStorage.removeItem(KEY); } catch { /* storage blocked */ }
};

async function call(path, { method = 'GET', body, signal } = {}) {
  const headers = {};
  const token = getBidToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  signal?.addEventListener('abort', () => ctrl.abort());

  let res;
  try {
    res = await fetch(apiUrl(path), {
      method, headers, signal: ctrl.signal,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    const timedOut = ctrl.signal.aborted;
    netFailed({ method, timedOut });
    throw new ApiError(method === 'GET' ? 'No signal. Move somewhere with better reception.'
      : timedOut ? 'No answer — the signal dropped. It may not have gone through: check before trying again.'
        : 'No signal — that did not go through. Move somewhere with better reception and try again.', 0);
  } finally {
    clearTimeout(timer);
  }
  netOk();

  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    // A dead session clears itself, so the page falls back to "scan your card" rather than
    // retrying forever against a token that will never work again.
    if (res.status === 401) setBidToken(null);
    throw new ApiError(data?.error || `Something went wrong (${res.status})`, res.status, data);
  }
  return data;
}

export const bid = {
  /** Exchange the table's QR token and a scanned card for a bidding session. */
  start: (tableToken, cardCode) => call('/api/bid/session', { method: 'POST', body: { tableToken, cardCode } }),
  /** The lot currently up, whether this guest is winning it, and their own bids on it. */
  state: (opts) => call('/api/bid/state', opts),
  place: (body) => call('/api/bid/place', { method: 'POST', body }),
  /** The "My bill" tab: this guest's card, their table's tab tonight, settled bills and auction wins. */
  bill: (opts) => call('/api/bid/bill', opts),

  /** Ask a waiter to come to the table. Needs no bidding session - only the table's QR token -
   *  because insisting somebody scan a card before they may ask for service would be strange. */
  service: (tableToken) => call('/api/bid/service', { method: 'POST', body: { tableToken } }),
  /** "Help with the auction" - the same call, routed to the auction team instead of a waiter. */
  auctionHelp: (tableToken) => call('/api/bid/service', { method: 'POST', body: { tableToken, kind: 'auction' } }),
  /** "Bring us the bill" and "top up my card at the table" - the same call, with what they want. */
  askBill: (tableToken) => call('/api/bid/service', { method: 'POST', body: { tableToken, kind: 'bill' } }),
  askTopUp: (tableToken) => call('/api/bid/service', { method: 'POST', body: { tableToken, kind: 'topup' } }),

  /** One of the lot's pictures, as an object URL. Fetched rather than put in an <img src> because
   *  the bidding session lives in a header, not a cookie - and a token in a URL ends up in logs,
   *  in the referrer and in the screenshot somebody posts. The caller owns the URL and revokes it.
   *  `imageId` omitted means the first picture. */
  async image(lotId, imageId, { signal } = {}) {
    const headers = {};
    const token = getBidToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const path = imageId ? `/api/bid/lot/${lotId}/image/${imageId}` : `/api/bid/lot/${lotId}/image`;
    const res = await fetch(apiUrl(path), { headers, signal });
    if (!res.ok) throw new ApiError('No picture', res.status);
    return URL.createObjectURL(await res.blob());
  },
};

// ── Telling the auction team when something goes wrong ─────────────────────
// A guest who cannot bid tells nobody - they put the phone away. So the page reports what it showed
// them: where it happened and the message. Fire-and-forget (a report that fails is dropped, never
// shown), and the same message from the same place is sent at most once every 30 seconds, so a phone
// whose wifi is flapping does not fill the log.
let problemTable = null;
const recent = new Map();
export const setProblemTable = (tableToken) => { problemTable = tableToken || null; };
export function reportProblem(where, e) {
  const message = String(e?.message || e || 'Something went wrong').slice(0, 240);
  const key = `${where}|${message}`;
  const now = Date.now();
  if ((recent.get(key) || 0) > now - 30_000) return;
  recent.set(key, now);
  call('/api/bid/problem', {
    method: 'POST',
    body: { tableToken: problemTable, where, message, status: Number.isInteger(e?.status) ? e.status : null },
  }).catch(() => { /* a report about a failure must never become one */ });
}
