import { saveBlob, safeName } from './download';
import { eventDatesText, eventTimeText } from './ticketText';

/** The text that goes with the ticket image. */
export function ticketMessage({ event, ticket, people }) {
  const when = [eventDatesText(event), eventTimeText(event)].filter(Boolean).join(', ');
  return [
    `Hi ${ticket.attendee_name || ''}, your ticket is confirmed! 🎟️`,
    '',
    `*${event?.name || 'Event'}*`,
    when ? `📅 ${when}` : null,
    event?.venue ? `📍 ${event.venue}` : null,
    `🎫 ${ticket.ticket_type || 'General'} · ${people} person${people === 1 ? '' : 's'}`,
    `Ticket ID: ${ticket.ticket_code}`,
    '',
    'Show the barcode on the ticket at the entry gate. Each barcode is valid for one-time entry only.',
    'Day & Night Events',
  ].filter((l) => l !== null).join('\n');
}

// The clipboard only accepts PNG images, so the JPEG is converted for the paste step on a PC.
async function asPng(blob) {
  if (blob.type === 'image/png') return blob;
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('convert failed'))), 'image/png'));
}

export const ticketFileName = (ticket) => `ticket-${safeName(ticket.ticket_code)}.jpg`;

/**
 * Hand the ticket to WhatsApp.
 *  phone / tablet : the share sheet opens with the image + text attached; the admin picks the buyer's chat.
 *  PC             : WhatsApp cannot receive a file from a link, so the PNG is downloaded and copied to the clipboard and
 *                   WhatsApp Web opens on the buyer's chat with the text filled in; the admin pastes the image.
 * @returns {Promise<{ ok: boolean, how?: 'share'|'web', copied?: boolean }>}  ok=false when the admin closed the share sheet
 */
export async function sendTicket({ blob, phone, text, filename }) {
  const file = new File([blob], filename, { type: blob.type || 'image/jpeg' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], text });
      return { ok: true, how: 'share' };
    } catch (e) {
      if (e?.name === 'AbortError') return { ok: false };
      /* share failed for another reason: fall through to the PC route */
    }
  }
  let copied = false;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': await asPng(blob) })]);
    copied = true;
  } catch { /* clipboard blocked: the downloaded file still works */ }
  saveBlob(blob, filename);
  window.open(`https://web.whatsapp.com/send?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}`, '_blank', 'noopener');
  return { ok: true, how: 'web', copied };
}

/** A phone or tablet (touch): WhatsApp opens through the system, in the same window. */
export const isTouchDevice = () => window.matchMedia?.('(pointer: coarse)').matches || /Android|iPhone|iPad/i.test(navigator.userAgent);

/**
 * Open the BUYER'S chat directly, with the message already written: the person only presses Send.
 * (A link can carry text but not an image, so the message holds the ticket link and WhatsApp shows the ticket as a preview.)
 * `win` is a tab opened at click time on a PC, so a popup blocker does not stop the delayed navigation.
 */
export function openChat({ phone, text, win }) {
  const phoneUrl = `https://wa.me/${encodeURIComponent(phone)}?text=${encodeURIComponent(text)}`;
  const webUrl = `https://web.whatsapp.com/send?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}`;
  if (isTouchDevice()) { window.location.href = phoneUrl; return; }
  if (win && !win.closed) { win.location.href = webUrl; return; }
  if (!window.open(webUrl, '_blank', 'noopener')) window.location.href = webUrl;
}
