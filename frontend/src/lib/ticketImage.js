import { eventDatesText, eventTimeText, rupees } from './ticketText';

// Draws the buyer's ticket (a PNG) on a canvas: event, date, venue, quantity and a Code 39 barcode.
// No libraries: Code 39 is a small table (9 elements per character, 3 of them wide).

// n = narrow, w = wide; elements alternate bar, space, bar, space ... (5 bars + 4 spaces per character)
const C39 = {
  0: 'nnnwwnwnn', 1: 'wnnwnnnnw', 2: 'nnwwnnnnw', 3: 'wnwwnnnnn', 4: 'nnnwwnnnw', 5: 'wnnwwnnnn', 6: 'nnwwwnnnn',
  7: 'nnnwnnwnw', 8: 'wnnwnnwnn', 9: 'nnwwnnwnn', A: 'wnnnnwnnw', B: 'nnwnnwnnw', C: 'wnwnnwnnn', D: 'nnnnwwnnw',
  E: 'wnnnwwnnn', F: 'nnwnwwnnn', G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn', K: 'wnnnnnnww',
  L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww', O: 'wnnnwnnwn', P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn',
  S: 'nnwnnnwwn', T: 'nnnnwnwwn', U: 'wwnnnnnnw', V: 'nwwnnnnnw', W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn',
  Z: 'nwwnwnnnn', '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '*': 'nwnnwnwnn',
};

/** Element widths in narrow units for `*text*` (bar, space, bar ...), with a one-unit gap between characters. */
export function code39Units(text) {
  const t = String(text).toUpperCase();
  if (!/^[0-9A-Z .-]+$/.test(t)) throw new Error(`"${text}" cannot be written in Code 39`);
  const out = [];
  [...`*${t}*`].forEach((ch, i) => {
    if (i) out.push(1);                                   // gap (a space element) between characters
    for (const e of C39[ch]) out.push(e === 'w' ? 3 : 1);
  });
  return out;
}

const FONT = '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const PINK = '#e7195a';
const W = 1024;

function loadImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);                    // a missing logo must never block the ticket
    img.src = src;
  });
}

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function wrap(ctx, text, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of String(text).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > maxWidth) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Layout (top to bottom): event name centred, square poster, "EVENT TICKET", organiser logo + CONFIRMED, date and venue,
 * then the barcode, details and notes. The height follows the length of the name.
 * @param {object} p  { event, ticket, people, price }   ticket.ticket_code is stored without the Code 39 asterisks
 * @returns {Promise<Blob>} JPEG, 1024 px wide (a PNG of this picture is ~1 MB because of the gradients and the poster photo)
 */
export async function renderTicket({ event, ticket, people, price }) {
  try { await document.fonts?.ready; } catch { /* fonts are a nicety */ }
  const [logo, poster, brand] = await Promise.all([loadImage(event?.logo_url), loadImage(event?.poster_url), loadImage('/brand-logo.png')]);
  const code = ticket.ticket_code;
  const qty = people || ticket.people_override || 1;
  const dates = eventDatesText(event);
  const time = eventTimeText(event);

  // measure first: the canvas height depends on the name
  const probe = document.createElement('canvas').getContext('2d');
  let fs = 52; let nameLines;
  for (; fs >= 34; fs -= 4) { probe.font = `800 ${fs}px ${FONT}`; nameLines = wrap(probe, event?.name || '', 840); if (nameLines.length <= 3) break; }
  nameLines = nameLines.slice(0, 3);
  const lh = Math.round(fs * 1.14);

  const SQ = 480;                                   // square poster
  const nameBottom = 62 + fs + (nameLines.length - 1) * lh;
  const posterTop = nameBottom + 34;
  const pillTop = posterTop + SQ + 18;
  const rowTop = pillTop + 52 + 36;                 // organiser + CONFIRMED
  const infoTop = rowTop + 96 + 26;                 // date + venue
  probe.font = `500 29px ${FONT}`;
  const venueLines = event?.venue ? wrap(probe, event.venue, 800).slice(0, 2) : [];
  const infoH = (dates ? 74 : 0) + (venueLines.length ? 20 + venueLines.length * 36 : 0);
  const cardTop = infoTop + infoH + 24;             // barcode card; everything below keeps the original spacing
  const H = cardTop + 930;

  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.textBaseline = 'alphabetic';

  // page + card
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#efe4e8'); bg.addColorStop(1, '#e6e9f2');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.shadowColor = 'rgba(40,20,60,.18)'; ctx.shadowBlur = 36; ctx.shadowOffsetY = 10;
  ctx.fillStyle = '#fff'; rr(ctx, 36, 40, 952, H - 80, 44); ctx.fill();
  ctx.restore();

  // event name, centred at the top
  ctx.textAlign = 'center'; ctx.fillStyle = '#111'; ctx.font = `800 ${fs}px ${FONT}`;
  nameLines.forEach((l, i) => ctx.fillText(l, W / 2, 62 + fs + i * lh));

  // square poster (the event logo on a brand gradient when there is no poster)
  const px = (W - SQ) / 2;
  ctx.save();
  rr(ctx, px, posterTop, SQ, SQ, 36); ctx.clip();
  if (poster) {
    const s = Math.max(SQ / poster.width, SQ / poster.height);      // "cover": fill the square, crop the overflow
    const pw = poster.width * s; const ph = poster.height * s;
    ctx.drawImage(poster, px + (SQ - pw) / 2, posterTop + (SQ - ph) / 2, pw, ph);
  } else {
    const g = ctx.createLinearGradient(px, posterTop, px + SQ, posterTop + SQ);
    g.addColorStop(0, '#2a0b4d'); g.addColorStop(.55, '#9b1b6e'); g.addColorStop(1, '#f0245f');
    ctx.fillStyle = g; ctx.fillRect(px, posterTop, SQ, SQ);
    if (logo) {
      const s = Math.min(300 / logo.width, 300 / logo.height);
      const lw = logo.width * s; const lh2 = logo.height * s;
      ctx.fillStyle = 'rgba(255,255,255,.95)'; rr(ctx, W / 2 - lw / 2 - 20, posterTop + SQ / 2 - lh2 / 2 - 20, lw + 40, lh2 + 40, 28); ctx.fill();
      ctx.drawImage(logo, W / 2 - lw / 2, posterTop + SQ / 2 - lh2 / 2, lw, lh2);
    }
  }
  ctx.restore();

  // "EVENT TICKET" just below the square
  ctx.fillStyle = PINK; rr(ctx, W / 2 - 170, pillTop, 340, 52, 26); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.font = `700 28px ${FONT}`;
  ctx.fillText('EVENT TICKET', W / 2, pillTop + 36);

  // organiser (the event's own logo) + CONFIRMED
  ctx.textAlign = 'left';
  ctx.fillStyle = '#555'; ctx.font = `600 18px ${FONT}`; ctx.fillText('ORGANISED BY', 80, rowTop + 18);
  if (logo) {
    const s = Math.min(230 / logo.width, 62 / logo.height);
    ctx.drawImage(logo, 80, rowTop + 28 + (62 - logo.height * s) / 2, logo.width * s, logo.height * s);
  } else {
    ctx.fillStyle = '#060d14'; rr(ctx, 80, rowTop + 28, 150, 54, 8); ctx.fill();
    if (brand) { const s = Math.min(130 / brand.width, 40 / brand.height); ctx.drawImage(brand, 90, rowTop + 35 + (40 - brand.height * s) / 2, brand.width * s, brand.height * s); }
  }
  const bx = 726; const by = rowTop + 20;
  ctx.fillStyle = PINK; rr(ctx, bx, by, 233, 70, 35); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(bx + 45, by + 35, 19, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = PINK; ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(bx + 36, by + 35); ctx.lineTo(bx + 43, by + 42); ctx.lineTo(bx + 55, by + 27); ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.font = `700 25px ${FONT}`; ctx.fillText('CONFIRMED', bx + 79, by + 44);

  // date, timing, venue
  let y = infoTop + 28;
  if (dates) {
    ctx.strokeStyle = PINK; ctx.lineWidth = 4;
    rr(ctx, 82, y - 28, 40, 40, 6); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(82, y - 14); ctx.lineTo(122, y - 14); ctx.moveTo(94, y - 34); ctx.lineTo(94, y - 24); ctx.moveTo(110, y - 34); ctx.lineTo(110, y - 24); ctx.stroke();
    ctx.fillStyle = '#111'; ctx.font = `500 29px ${FONT}`; ctx.fillText(dates, 150, y);
    if (time) { ctx.fillStyle = '#777'; ctx.font = `400 26px ${FONT}`; ctx.fillText(time, 150, y + 34); }
    y += 74;
  }
  if (venueLines.length) {
    y += 20;
    ctx.strokeStyle = PINK; ctx.lineWidth = 4;
    ctx.beginPath(); ctx.arc(102, y - 16, 15, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(90, y - 6); ctx.lineTo(102, y + 14); ctx.lineTo(114, y - 6); ctx.stroke();
    ctx.fillStyle = '#111'; ctx.font = `500 29px ${FONT}`;
    venueLines.forEach((l, i) => ctx.fillText(l, 150, y + i * 36));
  }

  // everything below was designed from y = 606: shift it under the header
  ctx.save();
  ctx.translate(0, cardTop - 606);

  // barcode card
  ctx.strokeStyle = '#e4e4e8'; ctx.lineWidth = 2; ctx.fillStyle = '#fff';
  rr(ctx, 62, 606, 900, 420, 30); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#555'; ctx.font = `500 30px ${FONT}`; ctx.textAlign = 'left';
  ctx.fillText(`${qty} Ticket(s)`, 104, 672);
  const badge = String(ticket.ticket_type || 'GENERAL ENTRY').toUpperCase();
  ctx.font = `700 26px ${FONT}`;
  const bw = ctx.measureText(badge).width + 56;
  ctx.fillStyle = '#fde6ee'; rr(ctx, 925 - bw, 640, bw, 52, 26); ctx.fill();
  ctx.fillStyle = PINK; ctx.textAlign = 'center'; ctx.fillText(badge, 925 - bw / 2, 676);

  const units = code39Units(code);
  const total = units.reduce((a, b) => a + b, 0);
  const unit = Math.max(2, Math.floor(700 / total));
  const barsW = total * unit;
  let x = Math.round((W - barsW) / 2);
  ctx.fillStyle = '#000';
  units.forEach((u, i) => { if (i % 2 === 0) ctx.fillRect(x, 722, u * unit, 190); x += u * unit; });
  ctx.fillStyle = '#111'; ctx.textAlign = 'center'; ctx.font = '500 36px "Courier New", monospace';
  ctx.letterSpacing = '6px';
  ctx.fillText(`*${code}*`, W / 2 + 3, 962);
  ctx.letterSpacing = '0px';
  ctx.fillStyle = '#777'; ctx.font = `500 22px ${FONT}`;
  ctx.fillText('TICKET ID', W / 2, 1002);

  // details card
  ctx.strokeStyle = '#e4e4e8'; ctx.fillStyle = '#fff'; rr(ctx, 62, 1046, 900, 150, 30); ctx.fill(); ctx.stroke();
  const cols = [
    ['TICKET TYPE', String(ticket.ticket_type || 'General'), ''],
    ['QUANTITY', `${qty} PERSON(S)`, qty > 1 ? 'one scan admits all' : ''],
    price != null && price !== '' ? ['TOTAL AMOUNT', rupees(Number(price) * qty), `(${rupees(price)} x ${qty})`] : ['BOOKED FOR', String(ticket.attendee_name || '').slice(0, 14), ''],
  ];
  cols.forEach(([label, val, sub], i) => {
    const cx = 92 + i * 300;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#777'; ctx.font = `500 21px ${FONT}`; ctx.fillText(label, cx, 1096);
    ctx.fillStyle = '#111'; ctx.font = `800 36px ${FONT}`; ctx.fillText(val.length > 15 ? `${val.slice(0, 14)}…` : val, cx, 1142);
    if (sub) { ctx.fillStyle = '#888'; ctx.font = `400 22px ${FONT}`; ctx.fillText(sub, cx, 1176); }
    if (i) { ctx.fillStyle = '#e4e4e8'; ctx.fillRect(cx - 24, 1070, 2, 100); }
  });

  // note + buyer
  ctx.fillStyle = '#fdeaf0'; rr(ctx, 62, 1226, 900, 120, 26); ctx.fill();
  ctx.strokeStyle = PINK; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(110, 1286, 18, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = PINK; ctx.font = `700 24px ${FONT}`; ctx.textAlign = 'center'; ctx.fillText('i', 110, 1294);
  ctx.textAlign = 'left'; ctx.fillStyle = '#444'; ctx.font = `400 28px ${FONT}`;
  ctx.fillText('This is your event ticket. Show this barcode at the entry gate.', 150, 1278);
  ctx.fillText('Each barcode is valid for one-time entry only.', 150, 1318);

  ctx.fillStyle = '#111'; ctx.font = `700 30px ${FONT}`; ctx.fillText(String(ticket.attendee_name || ''), 80, 1410);
  ctx.fillStyle = '#777'; ctx.font = `400 24px ${FONT}`;
  ctx.fillText('Please carry a valid photo ID. Do not share this ticket - the first scan wins.', 80, 1452);
  ctx.fillText('Day & Night Events', 80, 1482);
  ctx.restore();

  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not draw the ticket'))), 'image/jpeg', 0.92));
}
