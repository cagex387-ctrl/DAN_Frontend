// What each camera is allowed to read.
//
// The two worlds scan different things and must not drift into each other's symbologies:
//
//   EVENTS - the door. Tickets come from wherever the promoter had them printed, and the WhatsApp
//            ticket this app draws itself carries Code 39 (see lib/ticketImage.js). The gate has to
//            read whatever turns up, so it keeps the full list.
//   CLUBS  - the floor. Table cards are produced for this venue and carry a QR code, so the camera
//            is told to look for nothing else.
//
// Narrowing the club to one format is not tidiness. Every extra symbology is another decode attempt
// per frame, and the 1D formats are the expensive, error-prone ones: a scratched card under club
// lighting is exactly where a 1D misread happens. It also means Android's built-in BarcodeDetector
// can usually serve the floor, because `qr_code` alone is far more widely supported than the full
// set - so the WebAssembly decoder never has to download on a waiter's phone mid-service.
//
// `backend/test/club-access.check.mjs` asserts these two stay distinct.

/** The gate: QR plus the 1D symbologies tickets actually arrive in. */
export const TICKET_FORMATS = Object.freeze(['qr_code', 'code_128', 'code_39', 'ean_13', 'itf']);

/** The floor: table cards are QR, and only QR. */
export const CARD_FORMATS = Object.freeze(['qr_code']);
