// One-off regression check: editing a ticket whose old type ("General") is not one of the event's types.
//   TEST_URL=http://localhost:3001 TEST_ADMIN_PASSWORD=... node backend/test/legacy-type.check.mjs
const BASE = process.env.TEST_URL || 'http://localhost:3001';
const call = async (path, { token, method = 'GET', body, form } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  let data = null; try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
};
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) process.exitCode = 1; };

const login = await call('/api/auth/login', { method: 'POST', body: { username: process.env.TEST_ADMIN || 'admin', password: process.env.TEST_ADMIN_PASSWORD } });
const token = login.data.token;
const ev = await call('/api/events', { token, method: 'POST', body: { name: 'ZZ Legacy Type', ticketTypes: [] } });   // event with no types: free-text types allowed
const eid = ev.data.event.id;
try {
  const t = await call(`/api/events/${eid}/tickets`, { token, method: 'POST', body: { ticketCode: 'LEG1', ticketType: 'General' } });
  check('legacy ticket created with free-text type "General"', t.status === 201 && t.data.ticket.ticket_type === 'General');
  const tid = t.data.ticket.id;

  await call(`/api/events/${eid}`, { token, method: 'PATCH', body: { ticketTypes: [{ name: 'Single', people: 1, mode: 'once' }, { name: 'VIP', people: 1, mode: 'daily' }] } });

  const nameOnly = await call(`/api/events/${eid}/tickets/${tid}`, { token, method: 'PATCH', body: { attendeeName: 'Asha' } });
  check('edit name only (type not sent) works', nameOnly.status === 200 && nameOnly.data.ticket.attendee_name === 'Asha' && nameOnly.data.ticket.ticket_type === 'General');

  const resendGeneral = await call(`/api/events/${eid}/tickets/${tid}`, { token, method: 'PATCH', body: { ticketType: 'General' } });
  check('re-sending the undefined type "General" is still rejected', resendGeneral.status === 400);

  const toSingle = await call(`/api/events/${eid}/tickets/${tid}`, { token, method: 'PATCH', body: { ticketType: 'Single' } });
  check('choosing Single saves', toSingle.status === 200 && toSingle.data.ticket.ticket_type === 'Single');

  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array([0x50, 0x4b, 3, 4, 0, 0])], { type: 'application/octet-stream' }), 'tickets.xlsx');
  const xlsx = await call(`/api/events/${eid}/tickets/upload`, { token, method: 'POST', form: fd });
  check('uploading an .xlsx gives a helpful message', xlsx.status === 400 && /Save As/.test(xlsx.data.error), `-> ${xlsx.data.error}`);
} finally {
  await call(`/api/events/${eid}`, { token, method: 'DELETE' });
}
