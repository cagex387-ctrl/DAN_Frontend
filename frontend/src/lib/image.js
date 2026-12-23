// Resize an uploaded logo in the browser to a small data URL (<= ~60 KB) so it can be stored with the event.
const LIMIT = 75_000; // characters; the server accepts up to 80,000

export async function fileToLogo(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Choose a PNG, JPG or WebP image.');
  const bmp = await createImageBitmap(file);
  for (const max of [256, 192, 128, 96]) {
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    let url = canvas.toDataURL('image/webp', 0.85);           // Safari falls back to PNG here
    if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/png');
    if (url.length <= LIMIT) { bmp.close?.(); return url; }
  }
  bmp.close?.();
  throw new Error('That image is too detailed. Use a simpler or smaller logo.');
}

// Event poster for the ticket image: portrait artwork, resized to <= 640 px tall and stored as a JPEG data URL (<= ~120 KB).
const POSTER_LIMIT = 150_000; // characters; the server accepts up to 160,000

export async function fileToPoster(file) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('Choose a PNG, JPG or WebP image.');
  const bmp = await createImageBitmap(file);
  for (const [max, q] of [[640, 0.82], [640, 0.7], [520, 0.7], [420, 0.65], [320, 0.6]]) {
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);   // JPEG has no transparency
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', q);
    if (url.length <= POSTER_LIMIT) { bmp.close?.(); return url; }
  }
  bmp.close?.();
  throw new Error('That poster is too detailed. Use a smaller image.');
}

// An auction lot's photograph. The most demanding of the three: it is what fills a projector at the
// front of a room, so it is allowed to be far bigger than a logo - but it still travels inside a
// JSON body, and the server refuses anything over 400,000 characters, so the ladder below keeps
// stepping down until it fits rather than failing on a photo straight off a phone.
const LOT_LIMIT = 380_000; // characters; the server accepts up to 400,000

export async function fileToLotPhoto(file) {
  if (!/^image\/(png|jpeg|webp|avif)$/.test(file.type)) throw new Error('Choose a JPG, PNG, WebP or AVIF picture.');
  const bmp = await createImageBitmap(file);
  for (const [max, q] of [[1280, 0.85], [1024, 0.82], [1024, 0.72], [800, 0.7], [640, 0.65], [480, 0.6]]) {
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext('2d');
    // An unpainted canvas comes out black - which would turn a PNG of a piece of jewellery on a
    // white background into a piece of jewellery in a coal cellar.
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    // WebP is about a third smaller than JPEG for the same look, which is what a guest on venue
    // wifi notices. A browser that cannot write WebP hands back a PNG instead; that falls to JPEG.
    let url = canvas.toDataURL('image/webp', q);
    if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/jpeg', q);
    if (url.length <= LOT_LIMIT) { bmp.close?.(); return url; }
  }
  bmp.close?.();
  throw new Error('That picture is too detailed. Use a smaller one.');
}
