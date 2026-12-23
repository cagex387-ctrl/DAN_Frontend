import express from 'express';
import { randomBytes } from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { supabase } from '../lib/supabase.js';
import { wrap, HttpError } from '../lib/http.js';

// Public page + image of one ticket, reached by an unguessable token (the ticket itself is the secret, like a QR in an email).
// WhatsApp reads the page's Open Graph tags to show the ticket as a preview under the message.
const router = express.Router();
router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

const TOKEN_RE = /^[A-Za-z0-9_-]{20,40}$/;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const newToken = () => randomBytes(18).toString('base64url');

async function find(token) {
  if (!TOKEN_RE.test(token)) return null;
  const { data, error } = await supabase.from('ticket_images').select('png_b64, content_type, title, updated_at').eq('token', token).maybeSingle();
  if (error) throw error;
  return data;
}

// GET /t/:token.png (the picture) and GET /t/:token (the page + link preview)
router.get('/:name', wrap(async (req, res) => {
  const png = /\.(png|jpg)$/.test(req.params.name);   // the picture itself; no extension = the page
  const token = png ? req.params.name.slice(0, -4) : req.params.name;
  const row = await find(token);
  if (!row) throw new HttpError(404, 'Ticket not found');

  if (png) {
    res.set({ 'Content-Type': row.content_type || 'image/png', 'Cache-Control': 'public, max-age=300', 'X-Robots-Tag': 'noindex' });
    return res.send(Buffer.from(row.png_b64, 'base64'));
  }
  const origin = `${req.protocol}://${req.get('host')}`;
  const type = row.content_type || 'image/png';
  const img = `${origin}/t/${token}.${type === 'image/jpeg' ? 'jpg' : 'png'}`;
  const title = row.title || 'Your event ticket';
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' });
  return res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="robots" content="noindex">
<meta property="og:type" content="website"><meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="Show this barcode at the entry gate. Each barcode is valid for one-time entry only.">
<meta property="og:image" content="${esc(img)}"><meta property="og:image:type" content="${type}"><meta name="twitter:card" content="summary_large_image">
<style>body{margin:0;background:#1b1b24;color:#fff;font-family:system-ui,sans-serif;text-align:center}img{max-width:100%;width:520px;height:auto;display:block;margin:0 auto}
a.btn{display:inline-block;margin:14px;padding:12px 22px;border-radius:99px;background:#e7195a;color:#fff;text-decoration:none;font-weight:600}</style></head>
<body><img src="${esc(img)}" alt="${esc(title)}"><a class="btn" href="${esc(img)}" download="ticket.${type === 'image/jpeg' ? 'jpg' : 'png'}">Download ticket</a></body></html>`);
}));

export default router;
