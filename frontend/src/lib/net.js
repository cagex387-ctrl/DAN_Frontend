// Did the last call reach the server? navigator.onLine only knows whether the phone has a network,
// not whether that network reaches the internet - venue wifi with a dead uplink reports "online" all
// night. So every API client reports here: a call that failed for want of a connection raises the
// banner at once, and the next call that gets any answer from the server lowers it.

let down = null;   // null while calls are getting through; { write, timedOut, at } after a failure

const emit = () => window.dispatchEvent(new CustomEvent('net:change', { detail: down }));

/** A call never got an answer. `write` - it tried to change something; `timedOut` - it was sent but not answered. */
export function netFailed({ method = 'GET', timedOut = false } = {}) {
  const write = method !== 'GET';
  // A failed write outranks a failed poll: it is the one the person has to know about.
  if (down && down.write && !write) return;
  down = { write, timedOut, at: Date.now() };
  emit();
}

/** Any answer at all - even a 4xx - means the connection works. */
export function netOk() {
  if (!down) return;
  down = null;
  emit();
}

export const netState = () => down;

/** The words for a failed call, so a toast says the same thing as the banner. */
export function netMessage({ method = 'GET', timedOut = false } = {}) {
  if (method === 'GET') return 'No internet connection. Showing the last data you had.';
  return timedOut
    ? 'No answer — the connection dropped. It may not have gone through: check before doing it again.'
    : 'No internet — that did not go through. Nothing was changed. Try again when the signal is back.';
}
