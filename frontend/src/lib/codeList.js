// Read a list of card numbers out of whatever the printer sent: a CSV with a header, a CSV without
// one, a spreadsheet saved as text, or numbers pasted one per line. The server normalises and
// checks every code again; this only has to find the right column.

const HEADER = /^(card|cards|card[ _-]?(code|no|number|id|qr)|code|codes|qr|qr[ _-]?code|number|serial)$/i;

/** One CSV line into cells, honouring quotes ("a, b" is one cell). Comma, semicolon or tab. */
function cells(line) {
  const out = []; let cur = ''; let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';' || ch === '\t') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/** Every card number in the text, in order, blanks dropped. Duplicates are left for the server to count. */
export function readCodeFile(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const first = cells(lines[0]);
  const col = first.findIndex((c) => HEADER.test(c));
  const rows = col >= 0 ? lines.slice(1) : lines;
  const at = col >= 0 ? col : 0;
  return rows.map((l) => cells(l)[at] || '').map((c) => c.replace(/^\*+|\*+$/g, '').trim()).filter(Boolean);
}
