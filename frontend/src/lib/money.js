// Money is an integer count of minor units (paise / cents) everywhere: in state, on the wire and in
// the database. It is turned into text only to be displayed, and parsed only where it is typed.
// A float would quietly lose a paise per round and a night's till would not balance.

const SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£', AED: 'AED ' };

export const currencySymbol = (code = 'INR') => SYMBOLS[code] || `${code} `;

/** 125050 -> "₹1,250.50". Whole amounts drop the decimals: 125000 -> "₹1,250". */
export function fmtMoney(minor, currency = 'INR', { decimals } = {}) {
  const n = Number(minor) || 0;
  const neg = n < 0;
  const abs = Math.abs(n);
  const whole = Math.floor(abs / 100);
  const cents = abs % 100;
  const show = decimals ?? (cents !== 0);
  const grouped = whole.toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US');
  return `${neg ? '-' : ''}${currencySymbol(currency)}${grouped}${show ? `.${String(cents).padStart(2, '0')}` : ''}`;
}

/** Signed, for a ledger: +₹500 / -₹120. */
export const fmtDelta = (minor, currency) => `${Number(minor) > 0 ? '+' : ''}${fmtMoney(minor, currency)}`;

/**
 * Reads what a person typed into minor units. "1,250.5" -> 125050. Returns null when it is not a
 * usable amount, so a form can refuse to submit rather than send a guess.
 */
export function parseMoney(text) {
  const s = String(text ?? '').replace(/[,\s₹$€£]/g, '');
  if (!s || !/^-?\d*(\.\d{0,2})?$/.test(s) || s === '-' || s === '.') return null;
  // Round through a string split rather than *100 on a float: "0.07" * 100 is 7.000000000000001.
  const neg = s.startsWith('-');
  const [whole = '0', frac = ''] = s.replace('-', '').split('.');
  const minor = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isFinite(minor)) return null;
  return neg ? -minor : minor;
}

/** The step buttons on the top-up sheet, in minor units. */
export const QUICK_TOPUP = [50000, 100000, 200000, 500000];
