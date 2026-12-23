import { useCallback, useRef } from 'react';

/**
 * A stable idempotency key for one *intent*.
 *
 * Every club money call carries a requestId so the server can recognise a retry and not charge a
 * guest twice. That only works if the id survives the retry — and the retry here is always a human
 * one: `api.js` does not retry, so a lost response surfaces as "Request timed out", the button
 * re-enables, and the person taps again. If a fresh id were minted on that second tap the server
 * would see a brand-new action and apply it a second time.
 *
 * So: `current()` mints the id on first use and keeps returning the same one until the intent is
 * finished with. Call `done()` after a confirmed success, and `reset()` when the person abandons or
 * changes what they were doing (a different amount is a different intent and deserves its own id).
 *
 *   const req = useRequestId();
 *   await club.topUp(clubId, { ..., requestId: req.current() });
 *   req.done();                       // only on success
 *
 * A failure deliberately leaves the id in place — that is the whole point.
 */
export function useRequestId() {
  const id = useRef(null);

  const current = useCallback(() => {
    if (!id.current) {
      id.current = crypto.randomUUID ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`.padEnd(36, '0').slice(0, 36);
    }
    return id.current;
  }, []);

  const reset = useCallback(() => { id.current = null; }, []);

  return { current, done: reset, reset };
}

export default useRequestId;
