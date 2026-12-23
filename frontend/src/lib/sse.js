import { apiUrl, getToken } from './api';

/**
 * Server-sent events over fetch (EventSource can't send the Authorization header).
 * Reconnects automatically with backoff. Returns a function that stops the stream.
 *   onEvent(name, data)   called for every message
 *   onState(connected)    true once the stream has actually DELIVERED something, false when it drops.
 *                         Headers alone are not enough: some proxies (Cloudflare's quick tunnels)
 *                         answer 200 and then hold every byte back, and a page that believed the
 *                         headers would sit on its slow safety-net poll thinking it was live.
 *   token                 override the signed-in staff token - the auction's guest page holds a
 *                         bidding token of its own and must never send (or be logged out by) the
 *                         staff one. See lib/bid.js.
 */
export function openStream(path, { onEvent, onState, token } = {}) {
  let stopped = false;
  let ctrl = null;

  (async () => {
    let delay = 1000;
    while (!stopped) {
      ctrl = new AbortController();
      try {
        const auth = token || getToken();
        const res = await fetch(apiUrl(path), { headers: { Authorization: `Bearer ${auth}`, Accept: 'text/event-stream' }, signal: ctrl.signal });
        if (res.status === 401 || res.status === 403) { onState?.(false); return; } // not allowed: don't hammer the server
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        delay = 1000;
        let heard = false;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (!heard && buf.includes('\n\n')) { heard = true; onState?.(true); }
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const name = chunk.match(/^event: (.*)$/m)?.[1];
            const data = chunk.match(/^data: (.*)$/m)?.[1];
            if (name && data) { try { onEvent?.(name, JSON.parse(data)); } catch { /* bad frame */ } }
          }
        }
      } catch { /* network drop or abort */ }
      if (stopped) return;
      onState?.(false);
      await new Promise((r) => setTimeout(r, delay));
      // Capped at five seconds, not fifteen. Backoff exists to spare a server that is struggling,
      // but this one is in the same building as the people watching - and during an auction a
      // fifteen-second silence after a dropped stream is long enough for the price on a projector
      // to be wrong in front of a room.
      delay = Math.min(delay * 2, 5000);
    }
  })();

  return () => { stopped = true; ctrl?.abort(); };
}
