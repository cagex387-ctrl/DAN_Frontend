import { api } from './api';

const base = (clubId) => `/api/clubs/${clubId}`;

/** The staff side of the silent auction: building the queue, running it, and taking the money. */
export const auction = {
  list: (clubId, opts) => api.get(`${base(clubId)}/auctions`, opts),
  get: (clubId, auctionId, opts) => api.get(`${base(clubId)}/auctions/${auctionId}`, opts),
  create: (clubId, body) => api.post(`${base(clubId)}/auctions`, body),
  update: (clubId, auctionId, body) => api.patch(`${base(clubId)}/auctions/${auctionId}`, body),

  // ── the queue ────────────────────────────────────────────────────────────
  addLot: (clubId, auctionId, body) => api.post(`${base(clubId)}/auctions/${auctionId}/lots`, body),
  updateLot: (clubId, lotId, body) => api.patch(`${base(clubId)}/lots/${lotId}`, body),
  deleteLot: (clubId, lotId) => api.del(`${base(clubId)}/lots/${lotId}`),
  lotImage: (clubId, lotId) => `${base(clubId)}/lots/${lotId}/image`,
  /** One picture by id. Staff-only, and the API reads the token from the Authorization header
   *  alone - so render these through <AuthImage>, never a bare <img src>, which would get a 401. */
  lotImageUrl: (clubId, lotId, imageId) => `${base(clubId)}/lots/${lotId}/images/${imageId}`,
  lotImages: (clubId, lotId, opts) => api.get(`${base(clubId)}/lots/${lotId}/images`, opts),
  addLotImage: (clubId, lotId, imageB64) => api.post(`${base(clubId)}/lots/${lotId}/images`, { imageB64 }),
  deleteLotImage: (clubId, lotId, imageId) => api.del(`${base(clubId)}/lots/${lotId}/images/${imageId}`),

  // ── running it ───────────────────────────────────────────────────────────
  /** Put a lot up for `seconds`. Only one lot may be up at a time; the server enforces it. */
  openLot: (clubId, lotId, seconds) => api.post(`${base(clubId)}/lots/${lotId}/open`, { seconds }),
  closeLot: (clubId, lotId) => api.post(`${base(clubId)}/lots/${lotId}/close`, {}),
  bids: (clubId, lotId, opts) => api.get(`${base(clubId)}/lots/${lotId}/bids`, opts),
  retract: (clubId, bidId, reason) => api.post(`${base(clubId)}/bids/${bidId}/retract`, { reason }),

  // ── the money ────────────────────────────────────────────────────────────
  // Auction money is settled on its own, never against the guest's bar card.
  settlements: (clubId, { status } = {}, opts) => api.get(
    `${base(clubId)}/auction/settlements${status ? `?status=${status}` : ''}`, opts),
  pay: (clubId, id, body) => api.post(`${base(clubId)}/auction/settlements/${id}/pay`, body),

  // ── help and trouble at the tables ───────────────────────────────────────
  helpCalls: (clubId, opts) => api.get(`${base(clubId)}/auction/help`, opts),
  ackHelp: (clubId, callId) => api.post(`${base(clubId)}/auction/help/${callId}/ack`, {}),
  problems: (clubId, opts) => api.get(`${base(clubId)}/auction/problems`, opts),
  resolveProblems: (clubId, ids) => api.post(`${base(clubId)}/auction/problems/resolve`, { ids }),
  report: (clubId, { sessionId } = {}, opts) => api.get(
    `${base(clubId)}/auction/report${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`, opts),
  exportBids: (clubId) => api.download(`${base(clubId)}/auction/export/bids`),

  // ── the sticker on the table ──────────────────────────────────
  // Admin-only, and apart from club.tables() on purpose: the token is what puts a phone on the
  // bidding page, so it is handed only to whoever prints the stickers.
  tableQr: (clubId, opts) => api.get(`${base(clubId)}/table-qr`, opts),
  rotateTableQr: (clubId, tableId) => api.post(`${base(clubId)}/table-qr/${tableId}/rotate`, {}),
};

/** What the sticker encodes. Absolute, because a guest's camera opens it cold with no app around. */
export const bidUrl = (token) => `${window.location.origin}/bid/${token}`;

/** The live stream's path, shared by the admin panel and the big screen. */
export const auctionStream = (clubId, auctionId) => `${base(clubId)}/auctions/${auctionId}/live`;

/**
 * Seconds left on a lot, against the SERVER's clock rather than the phone's.
 *
 * A phone whose clock is three minutes fast would otherwise show a lot as closed while people are
 * still bidding on it. `offsetMs` is measured once when the stream connects (server time minus
 * local time) and applied to every tick after that.
 */
export function secondsLeft(closesAt, offsetMs = 0) {
  if (!closesAt) return null;
  return Math.max(0, Math.round((new Date(closesAt).getTime() - (Date.now() + offsetMs)) / 1000));
}

/** 95 -> "1:35". A countdown on a screen is read at a glance, not parsed. */
export function clock(secs) {
  if (secs === null || secs === undefined) return '--:--';
  const m = Math.floor(secs / 60);
  return `${m}:${String(secs % 60).padStart(2, '0')}`;
}
