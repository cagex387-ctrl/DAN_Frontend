import crypto from 'node:crypto';
import fs from 'node:fs';

// A Google service account, signed in with nothing but Node's own crypto.
//
// No `googleapis` dependency: that package is tens of megabytes and pulls a large transitive tree
// into an image that currently installs four runtime deps. All this needs is an RS256 JWT and three
// REST calls, and the JWT is twelve lines of `crypto.createSign`.
//
// A service account - rather than OAuth as a person - because this runs unattended on a server in a
// venue: there is no browser to show a consent screen to, no refresh token to rotate, and nobody to
// re-authorise it at 2am when a token finally expires. The cost is that the target spreadsheet must
// be SHARED with the service account's email address, exactly like sharing it with a colleague.

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * Read the credentials from the environment. Either the JSON itself (handy on a host where secrets
 * are env vars) or a path to the file Google hands you.
 */
export function serviceAccount() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const file = process.env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim();
  let text = raw;
  if (!text && file) {
    if (!fs.existsSync(file)) throw new Error(`GOOGLE_SERVICE_ACCOUNT_FILE does not exist: ${file}`);
    text = fs.readFileSync(file, 'utf8');
  }
  if (!text) return null;

  let sa;
  try { sa = JSON.parse(text); } catch { throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON'); }
  if (!sa.client_email || !sa.private_key) {
    throw new Error('The service account JSON needs client_email and private_key');
  }
  // A key pasted into a .env or a dashboard arrives with literal \n instead of newlines, and the
  // PEM parser rejects it with a message that says nothing about why.
  sa.private_key = sa.private_key.replace(/\\n/g, '\n');
  return sa;
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** An access token, cached until shortly before it expires. */
let cached = { token: '', exp: 0 };

export async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  // 60s of headroom: a token that expires between this check and the request it is used for would
  // surface as a 401 that looks like a permissions problem.
  if (cached.token && cached.exp - 60 > now) return cached.token;

  const aud = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email, scope: SCOPE, aud, iat: now, exp: now + 3600,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  const assertion = `${header}.${claims}.${b64url(signer.sign(sa.private_key))}`;

  const res = await fetch(aud, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Google token request failed (${res.status}): ${body.slice(0, 200)}`);
  const d = JSON.parse(body);
  cached = { token: d.access_token, exp: now + (Number(d.expires_in) || 3600) };
  return cached.token;
}

/** Forget the cached token. Used when a 401 says it was rejected despite not having expired. */
export const forgetToken = () => { cached = { token: '', exp: 0 }; };

async function api(sa, path, { method = 'GET', body, query } = {}) {
  const token = await accessToken(sa);
  const qs = query ? `?${new URLSearchParams(query)}` : '';
  const res = await fetch(`${SHEETS}${path}${qs}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status === 401) forgetToken();
  if (!res.ok) {
    // Google's 403 for "you did not share the sheet" is the single most likely failure here and its
    // own message does not say so, so the hint is attached to it.
    const hint = res.status === 403
      ? ` — share the spreadsheet with ${sa.client_email} (Editor), the way you would share it with a colleague`
      : res.status === 404 ? ' — check CLUB_MIRROR_SHEET_ID is the id from the sheet URL' : '';
    throw new Error(`Google Sheets ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}${hint}`);
  }
  return text.trim() ? JSON.parse(text) : null;
}

/** The titles of the tabs in a spreadsheet. Also the cheapest proof that we can reach it at all. */
export async function tabTitles(sa, sheetId) {
  const d = await api(sa, `/${encodeURIComponent(sheetId)}`, { query: { fields: 'sheets.properties.title' } });
  return (d.sheets || []).map((s) => s.properties.title);
}

/** Create a tab and write its header row. A no-op if the tab is already there. */
export async function ensureTab(sa, sheetId, title, header) {
  const titles = await tabTitles(sa, sheetId);
  if (titles.includes(title)) return false;
  await api(sa, `/${encodeURIComponent(sheetId)}:batchUpdate`, {
    method: 'POST',
    body: {
      requests: [
        { addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } },
      ],
    },
  });
  await api(sa, `/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`${title}!A1`)}`, {
    method: 'PUT',
    query: { valueInputOption: 'RAW' },
    body: { values: [header] },
  });
  return true;
}

/**
 * Append rows to the bottom of a tab.
 *
 * RAW, never USER_ENTERED: a guest called "=Sum" or a note beginning with "+" would otherwise be
 * interpreted as a formula by Sheets. That is a broken cell at best, and at worst it is how a
 * spreadsheet gets talked into fetching a URL - the mirror carries text typed by staff and guests,
 * and none of it should ever be evaluated.
 */
export async function appendRows(sa, sheetId, title, rows) {
  if (!rows.length) return 0;
  const d = await api(sa, `/${encodeURIComponent(sheetId)}/values/${encodeURIComponent(`${title}!A:Z`)}:append`, {
    method: 'POST',
    query: { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
    body: { values: rows },
  });
  return d?.updates?.updatedRows ?? rows.length;
}
