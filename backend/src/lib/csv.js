// Quote a value for CSV. Values starting with = + - @ (or tab/CR) are prefixed with ' so spreadsheets
// never interpret user-supplied text as a formula (CSV injection).
export function csvCell(v) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export const toCsv = (headers, rows) =>
  [headers.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n');

export function sendCsv(res, filename, headers, rows) {
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` });
  res.send('﻿' + toCsv(headers, rows)); // BOM so Excel opens UTF-8 names correctly
}
