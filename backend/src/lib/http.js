// Express 4 does not catch rejected promises — wrap async handlers.
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

export const requireUuidParams = (...names) => (req, _res, next) => {
  for (const n of names) {
    if (!isUuid(req.params[n])) return next(new HttpError(400, `Invalid ${n}`));
  }
  next();
};

// Barcode normalisation shared by check-in, import and admin edits:
// trim, upper-case, strip Code39 start/stop asterisks.
export const normalizeCode = (v) => String(v ?? '').trim().toUpperCase().replace(/^\*+|\*+$/g, '');
