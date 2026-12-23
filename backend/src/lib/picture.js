// Lot photographs arrive as data URLs and leave as bytes. Both directions are checked here, because
// "it says image/svg+xml" is how a picture becomes a script: an SVG (or HTML labelled as anything)
// served from the API's own origin runs with that origin's rights when somebody opens its link.
//
// So a picture is accepted only if it is one of four raster formats, AND its bytes start the way
// that format's files start - the label alone is whatever the sender typed. On the way out the type
// is taken from the same short list, never from the stored string, and the response forbids both
// sniffing and any script.

const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'];

/** Does the decoded file really start like the format it claims to be? */
function looksLike(type, buf) {
  if (buf.length < 12) return false;
  switch (type) {
    case 'image/jpeg': return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/png': return buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/webp': return buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP';
    case 'image/avif': return buf.toString('latin1', 4, 8) === 'ftyp' && /^avi[fs]$/.test(buf.toString('latin1', 8, 12));
    default: return false;
  }
}

/** The data URL if it is a genuine picture of an allowed type, else null. */
export function readPicture(value, maxChars) {
  if (typeof value !== 'string' || value.length > maxChars) return null;
  const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!m || !TYPES.includes(m[1])) return null;
  const buf = Buffer.from(m[2], 'base64');
  return looksLike(m[1], buf) ? value : null;
}

/** Stored data URL to bytes on the wire, with headers that keep it a picture. */
export function sendPicture(res, dataUrl, maxAge = 300) {
  const m = /^data:(image\/[a-z]+);base64,(.*)$/s.exec(dataUrl || '');
  const type = m && TYPES.includes(m[1]) ? m[1] : 'application/octet-stream';
  res.set({
    'Content-Type': type,
    'Cache-Control': `private, max-age=${maxAge}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': 'inline',
  });
  res.send(Buffer.from(m?.[2] || '', 'base64'));
}
