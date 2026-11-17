// CSV statements and a best-effort reader for PDFs from banks without a
// dedicated parser. Anything that cannot be tied to statement balances is
// imported as "not verified" so the user knows to check it, and nothing that
// looks like a transaction is dropped without saying so.
import { cleanDescription } from './chase.js';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n) => String(n).padStart(2, '0');

/**
 * Money as banks print it: $1,234.56  (1,234.56)  -45.00  +45.00  $-45.00  45.00-  45.00 CR  1.234,56
 * @returns cents, or null when the text is not an amount
 */
export function parseMoney(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  let sign = 1;
  if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1).trim(); }
  const mark = s.match(/\s*\b(CR|DR)\.?$/i);
  if (mark) { s = s.slice(0, mark.index).trim(); if (mark[1].toUpperCase() === 'DR') sign = -sign; }
  s = s.replace(/[$€£\s]/g, '');
  if (/-$/.test(s)) { sign = -sign; s = s.slice(0, -1); }
  if (/^[+-]/.test(s)) { if (s[0] === '-') sign = -sign; s = s.slice(1); }
  if (!/^\d[\d.,]*$/.test(s) && !/^[.,]\d+$/.test(s)) return null;
  const lastDot = s.lastIndexOf('.'); const lastComma = s.lastIndexOf(',');
  let whole; let frac = '';
  if (lastDot >= 0 && lastComma >= 0) {
    // Both present: whichever comes last is the decimal mark.
    const cut = Math.max(lastDot, lastComma);
    whole = s.slice(0, cut); frac = s.slice(cut + 1);
  } else if (lastComma >= 0) {
    // "234,56" is a decimal comma; "1,234" and "12,345,678" are thousands.
    if (/^\d{1,3}(,\d{3})+$/.test(s)) whole = s; else if (/,\d{1,2}$/.test(s)) { whole = s.slice(0, lastComma); frac = s.slice(lastComma + 1); } else return null;
  } else if (lastDot >= 0) {
    if (/^\d{1,3}(\.\d{3}){2,}$/.test(s)) whole = s; else { whole = s.slice(0, lastDot); frac = s.slice(lastDot + 1); }
  } else whole = s;
  // The decimal mark may appear only once; the other mark may only group thousands.
  const decimal = frac || lastDot >= 0 || lastComma >= 0 ? (lastDot > lastComma ? '.' : ',') : '';
  const grouped = /^\d{1,3}([.,]\d{3})+$/.test(whole);
  if (/[.,]/.test(whole) && (!grouped || (frac !== '' && whole.includes(decimal)))) return null;
  whole = whole.replace(/[.,]/g, '');
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac) || frac.length > 2 || (!whole && !frac)) return null;
  return sign * (Number(whole || 0) * 100 + Number((frac + '00').slice(0, 2)));
}

const validDate = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100 ? `${y}-${pad(m)}-${pad(d)}` : null);
const fullYear = (y) => (String(y).length <= 2 ? 2000 + Number(y) : Number(y));

/**
 * @param dayFirst read 05/01/2026 as 5 January (set when the file shows a "day" above 12 in first position)
 * @param year used for dates printed without one
 */
export function parseDate(raw, { dayFirst = false, year = null } = {}) {
  // A time of day never changes the date: "12/31/2025 23:30" is December 31.
  const s = String(raw ?? '').trim().replace(/[T ]\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*(am|pm)?\s*(z|[+-]\d{2}:?\d{2})?$/i, '').trim();
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) return validDate(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2}|\d{4})$/))) return dayFirst ? validDate(fullYear(m[3]), +m[2], +m[1]) : validDate(fullYear(m[3]), +m[1], +m[2]);
  if ((m = s.match(/^(\d{1,2})[/\-.](\d{1,2})$/)) && year) return dayFirst ? validDate(year, +m[2], +m[1]) : validDate(year, +m[1], +m[2]);
  if ((m = s.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/)) && MONTHS.includes(m[1].toLowerCase())) return validDate(+m[3], MONTHS.indexOf(m[1].toLowerCase()) + 1, +m[2]);
  if ((m = s.match(/^(\d{1,2})[ -]([A-Za-z]{3})[a-z]*\.?[ -](\d{2}|\d{4})$/)) && MONTHS.includes(m[2].toLowerCase())) return validDate(fullYear(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
  return null;
}

function splitCsvLine(line, sep) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/**
 * @param flip reverse every sign: for card exports that list purchases as positive amounts
 */
export function parseCsv(text, { flip = false } = {}) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('The CSV file is empty.');
  // Some exports have preamble lines; find the header row, then read the separator from it.
  let h = lines.findIndex((l) => /date|fecha/i.test(l) && /amount|debit|credit|importe|monto|withdraw|deposit/i.test(l));
  if (h < 0) h = 0;
  const count = (ch) => lines[h].split(ch).length - 1;
  const sep = count(';') > count(',') ? ';' : count('\t') > count(',') ? '\t' : ',';
  const head = splitCsvLine(lines[h], sep).map((s) => s.toLowerCase());
  // Patterns are in priority order: an exact "Description" beats a vaguer "Details".
  const find = (...res) => { for (const r of res) { const i = head.findIndex((c) => r.test(c)); if (i >= 0) return i; } return -1; };
  const iDate = find(/^posting date$/, /^post date$/, /^date$/, /^fecha$/, /transaction date/, /date|fecha/);
  const iDesc = find(/^description$/, /^descripci[oó]n$/, /description|descrip/, /^memo$/, /^name$/, /payee|detail|concepto/);
  const iAmt = find(/^amount$/, /^importe$/, /^monto$/, /amount/);
  const iDebit = find(/^debit$/, /withdrawal/, /debit|cargo|retiro/);
  const iCredit = find(/^credit$/, /deposit/, /credit|abono/);
  const iBal = find(/balance|saldo/);
  // Exports from other bookkeeping tools carry the category already chosen there.
  const iCat = find(/^category$/, /^categor[ií]a$/, /^category name$/);
  if (iDate < 0 || iDesc < 0 || (iAmt < 0 && iDebit < 0 && iCredit < 0)) {
    throw new Error('Could not find Date, Description and Amount columns in this CSV. Expected a header like: Date,Description,Amount');
  }
  const cells = lines.slice(h + 1).map((l) => splitCsvLine(l, sep));
  // 13/01/2026 can only be day-first; then every date in the file is.
  const dayFirst = cells.some((c) => { const m = (c[iDate] || '').match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.]\d{2,4}/); return m && +m[1] > 12 && +m[2] <= 12; });

  const rows = []; let unread = 0;
  for (const c of cells) {
    const date = parseDate(c[iDate] ?? '', { dayFirst });
    if (!date) { if (/\d/.test(c[iDate] || '') && c.length >= head.length - 1) unread++; continue; }
    let amount = null; let hadAmountText = false;
    if (iAmt >= 0 && (c[iAmt] ?? '').trim()) { hadAmountText = true; amount = parseMoney(c[iAmt]); }
    else {
      const dText = iDebit >= 0 ? (c[iDebit] ?? '').trim() : ''; const cText = iCredit >= 0 ? (c[iCredit] ?? '').trim() : '';
      hadAmountText = !!(dText || cText);
      const d = dText ? parseMoney(dText) : 0; const cr = cText ? parseMoney(cText) : 0;
      amount = d == null || cr == null ? null : Math.abs(cr) - Math.abs(d);
    }
    if (amount == null) { if (hadAmountText) unread++; continue; }
    if (amount === 0) continue;
    const balance = iBal >= 0 && (c[iBal] ?? '').trim() ? parseMoney(c[iBal]) : null;
    rows.push({ date, description: (c[iDesc] ?? '').replace(/\s+/g, ' ').trim() || '(no description)', amount: flip ? -amount : amount, balance: balance == null ? null : flip ? -balance : balance, categoryName: iCat >= 0 ? (c[iCat] || '').trim() : '' });
  }
  if (!rows.length) throw new Error(unread ? `No transactions could be read from this CSV: ${unread} row${unread === 1 ? '' : 's'} had a date or amount in a format that was not recognized.` : 'No transactions found in this CSV.');
  // Bank exports are usually newest-first; store oldest-first.
  if (rows[0].date > rows[rows.length - 1].date) rows.reverse();

  const checks = [];
  let beginning = null; let ending = null; let reconciled = null;
  if (rows.every((r) => r.balance != null)) {
    beginning = rows[0].balance - rows[0].amount;
    ending = rows[rows.length - 1].balance;
    let bal = beginning; let ok = true;
    for (const r of rows) { bal += r.amount; if (bal !== r.balance) { ok = false; break; } }
    reconciled = ok ? 1 : 0;
    checks.push({ name: 'Running balance column', ok, detail: ok ? 'Every row matches the running balance' : 'Rows do not add up to the balance column (possibly same-day ordering)' });
  } else {
    checks.push({ name: 'Balances', ok: null, detail: 'This CSV has no balance column, so it cannot be verified against the bank.' });
  }
  if (unread) {
    // Rows were left out, so the file as a whole is not confirmed, unless the balance column proves nothing is missing.
    checks.push({ name: 'Rows that could not be read', ok: false, detail: `${unread} row${unread === 1 ? '' : 's'} had a date or amount in a format that was not recognized and ${unread === 1 ? 'was' : 'were'} left out.` });
    if (reconciled !== 1) reconciled = 0;
  }
  if (flip) checks.push({ name: 'Signs reversed', ok: null, detail: 'Amounts were reversed on import, as requested.' });
  return finish({ bank: '', product: 'CSV import', rows, beginning, ending, reconciled, checks });
}

function finish({ bank, product, rows, beginning, ending, reconciled, checks, last4 = null, holder = null, period = null }) {
  const dates = rows.map((r) => r.date).sort();
  return {
    bank, product, holder, accountNumber: null, last4,
    periodStart: period?.start && period.start <= dates[0] ? period.start : dates[0],
    periodEnd: period?.end && period.end >= dates[dates.length - 1] ? period.end : dates[dates.length - 1],
    beginningBalance: beginning, endingBalance: ending,
    transactions: rows.map((r, i) => { const c = cleanDescription(r.description); return { seq: i, date: r.date, description: r.description, payee: c.payee, method: c.method, counterAccount: c.counterAccount || null, amount: r.amount, section: 'csv', categoryName: r.categoryName || '' }; }),
    reconciliation: { ok: reconciled === 1 ? true : reconciled === 0 ? false : null, checks },
  };
}

const AMOUNT = String.raw`-?\(?[-+]?\$?\s?[\d,]+\.\d\d\)?-?(?:\s?(?:CR|DR))?`;
const TXN_LINE = new RegExp(String.raw`^(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s+(?:\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s+)?(.+?)\s+(${AMOUNT})(?:\s+(${AMOUNT}))?$`, 'i');

function findPeriod(text) {
  let m = text.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})\s*(?:-|–|—|to|through|thru)\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
  if (m) { const a = parseDate(m[1]); const b = parseDate(m[2]); if (a && b && a <= b) return { start: a, end: b }; }
  m = text.match(/([A-Z][a-z]{2,8}\.? \d{1,2},? \d{4})\s*(?:-|–|—|to|through|thru)\s*([A-Z][a-z]{2,8}\.? \d{1,2},? \d{4})/);
  if (m) { const a = parseDate(m[1]); const b = parseDate(m[2]); if (a && b && a <= b) return { start: a, end: b }; }
  return null;
}

/** Best effort for unknown bank PDFs: dated lines ending in an amount. */
export function parseGenericPdf(pages) {
  const lines = pages.flatMap((p) => p.lines.map((l) => l.text));
  const text = lines.join('\n');
  const period = findPeriod(text);
  const years = [...new Set(text.match(/\b20\d\d\b/g) || [])];
  const fallbackYear = years.length ? Number(years[0]) : new Date().getFullYear();
  // Without a period, "01/05" next to two different years could belong to either one.
  const yearUnsure = !period && years.length > 1;
  const yearFor = (mmdd) => {
    if (!period) return fallbackYear;
    const mm = Number(mmdd.split('/')[0]); const sy = +period.start.slice(0, 4); const ey = +period.end.slice(0, 4);
    return sy !== ey && mm >= +period.start.slice(5, 7) ? sy : ey;
  };

  // A card statement speaks of what is owed: purchases raise the balance, payments lower it.
  const card = /(previous|new) balance/i.test(text) && /(payment due|minimum payment|credit (limit|line)|purchases?|cash advances?|interest charge)/i.test(text) && !/(checking|savings) (account|summary)|\b(deposits?|withdrawals?)\b/i.test(text);
  const grab = (re) => { const m = text.match(re); return m ? parseMoney(m[1]) : null; };
  const BAL = String.raw`(?: (?:on|as of) [A-Za-z]+\.? \d{1,2},? \d{4})?[^\d\-$(\n]*(-?\(?\$?[\d,]+\.\d\d\)?(?:\s?CR)?)`;
  let beginning = grab(new RegExp(`(?:Beginning|Opening|Previous|Starting) Balance${BAL}`, 'i'));
  let ending = grab(new RegExp(`(?:Ending|Closing|New) Balance${BAL}`, 'i'));

  let sign = 0; const rows = []; let unread = 0;
  for (const t of lines) {
    const isRow = /\d\.\d\d\)?-?(\s?(CR|DR))?$/i.test(t);
    if (!isRow) {
      if (card) { if (/payments?|credits?/i.test(t)) sign = 1; else if (/purchases?|fees|interest|cash advances?|debits?|charges/i.test(t)) sign = -1; }
      else if (/deposits|credits|additions/i.test(t)) sign = 1;
      else if (/withdrawals|debits|checks paid|payments|purchases|fees|subtractions/i.test(t)) sign = -1;
    }
    const m = t.match(TXN_LINE);
    if (!m) continue;
    const hasYear = m[1].split('/').length === 3;
    const date = hasYear ? parseDate(m[1]) : parseDate(m[1], { year: yearFor(m[1]) });
    const printed = parseMoney(m[3]);
    if (!date || printed == null) { unread++; continue; }
    let amount;
    if (card) {
      // Printed: purchase 25.00, payment -500.00 (or 500.00 under "Payments and credits", or 500.00 CR).
      const isCredit = printed < 0 || /CR$/i.test(m[3]) || sign === 1;
      amount = isCredit ? Math.abs(printed) : -Math.abs(printed);
    } else {
      amount = printed;
      if (amount > 0 && sign < 0 && !/CR$/i.test(m[3])) amount = -amount;
    }
    rows.push({ date, description: m[2], amount, balance: m[4] ? parseMoney(m[4]) : null });
  }
  if (!rows.length) throw new Error('No transactions could be read from this PDF. If it is a scanned image, export a CSV from the bank instead.');
  if (card) { if (beginning != null) beginning = -beginning; if (ending != null) ending = -ending; }
  // If a running balance is printed on every line, it decides the sign of each row.
  if (!card && rows.every((r) => r.balance != null) && beginning != null) {
    let prev = beginning;
    for (const r of rows) { r.amount = r.balance - prev >= 0 ? Math.abs(r.amount) : -Math.abs(r.amount); prev = r.balance; }
  }
  const net = rows.reduce((s, r) => s + r.amount, 0);
  let ok = beginning != null && ending != null ? beginning + net === ending : null;
  const checks = [ok == null
    ? { name: 'Balances', ok: null, detail: 'Beginning/ending balance not found; amounts and signs are unverified.' }
    : { name: card ? 'Previous balance + activity = new balance' : 'Beginning + activity = ending balance', ok, detail: ok ? 'Matches the statement' : 'Does not match the statement: review signs and missing lines.' }];
  if (unread) { checks.push({ name: 'Lines that could not be read', ok: false, detail: `${unread} dated line${unread === 1 ? '' : 's'} had an amount or date that was not recognized.` }); ok = false; }
  if (yearUnsure) { checks.push({ name: 'Year of each line', ok: null, detail: `Dates are printed without a year and the statement period was not found, so ${fallbackYear} was assumed. Check the dates.` }); if (ok) ok = null; }
  if (card) checks.push({ name: 'Credit card statement', ok: null, detail: 'Read as a card: purchases are money out, payments are money in, and the balance is what is owed.' });
  const last4 = (text.match(/(?:account|card)(?: number)?[^\n\d]{0,30}?(?:ending in|ending|x{2,}|\*{2,}|\.{2,}|•{2,})\s*(\d{4})\b/i) || [])[1] || null;
  const bank = (text.match(/Bank of America|Wells Fargo|Citibank|Capital One|TD Bank|PNC|Truist|Regions|U\.S\. Bank|American Express|Navy Federal|Chase|Discover|Synchrony|Barclays/i) || [''])[0];
  return finish({ bank, product: card ? 'Credit card' : 'PDF statement', rows, beginning, ending, reconciled: ok == null ? null : ok ? 1 : 0, checks, last4, period });
}
