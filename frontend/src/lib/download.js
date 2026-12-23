// Save a Blob the browser just received as a file download.
export function saveBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export const safeName = (s) => String(s || 'export').replace(/[^\w.-]+/g, '_').slice(0, 60);

// Build CSV text (quotes everything; a leading = + - @ is neutralised so spreadsheets never run user text as a formula).
export function toCsv(headers, rows) {
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return '﻿' + [headers.join(','), ...rows.map((r) => r.map(cell).join(','))].join('\r\n');
}
