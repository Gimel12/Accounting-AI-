// Parser for Chase checking statements (business and personal) with a text layer.
// Works from positioned lines (see pdftext.js). Amounts are integer cents;
// positive = money into the account, negative = money out.

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

export const toCents = (s) => {
  const neg = /^\(.*\)$/.test(s.trim()) || s.includes('-');
  const n = Math.round(parseFloat(s.replace(/[^0-9.]/g, '')) * 100);
  return neg ? -n : n;
};

const SECTIONS = [
  { re: /^DEPOSITS AND ADDITIONS/i, key: 'deposits', sign: 1 },
  { re: /^CHECKS PAID/i, key: 'checks', sign: -1 },
  { re: /^ATM & DEBIT CARD WITHDRAWALS/i, key: 'card', sign: -1 },
  { re: /^ELECTRONIC WITHDRAWALS/i, key: 'electronic', sign: -1 },
  { re: /^OTHER WITHDRAWALS/i, key: 'other', sign: -1 },
  { re: /^FEES( AND OTHER WITHDRAWALS)?$/i, key: 'fees', sign: -1 },
  { re: /^ATM & DEBIT CARD SUMMARY/i, key: null },
  { re: /^DAILY ENDING BALANCE/i, key: 'daily' },
  { re: /^(CHECKING|SAVINGS) SUMMARY/i, key: 'summary' },
  { re: /^SERVICE CHARGE SUMMARY/i, key: null },
  { re: /^IN CASE OF ERRORS/i, key: null },
];

const TOTAL_LINES = [
  { re: /^Total Deposits and Additions \$?([\d,]+\.\d\d)/i, key: 'deposits' },
  { re: /^Total Checks Paid \$?([\d,]+\.\d\d)/i, key: 'checks' },
  { re: /^Total ATM & Debit Card Withdrawals \$?([\d,]+\.\d\d)/i, key: 'card' },
  { re: /^Total Electronic Withdrawals \$?([\d,]+\.\d\d)/i, key: 'electronic' },
  { re: /^Total Other Withdrawals \$?([\d,]+\.\d\d)/i, key: 'other' },
  { re: /^Total Fees( and Other Withdrawals)? \$?([\d,]+\.\d\d)/i, key: 'fees', group: 2 },
];

export function looksLikeChase(pages) {
  const head = pages.slice(0, 2).flatMap((p) => p.lines.map((l) => l.text)).join('\n');
  return /JPMorgan Chase Bank|Chase\.com/i.test(head) && /(CHECKING|SAVINGS) SUMMARY/i.test(head);
}

function parsePeriod(text) {
  const m = text.match(/([A-Z][a-z]+) (\d{1,2}), (\d{4}) through ([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
  if (!m) return null;
  const mk = (mon, d, y) => ({ y: +y, m: MONTHS.indexOf(mon.toLowerCase()) + 1, d: +d });
  return { start: mk(m[1], m[2], m[3]), end: mk(m[4], m[5], m[6]) };
}
const iso = ({ y, m, d }) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function resolveDate(mmdd, period) {
  const [mm, dd] = mmdd.split('/').map(Number);
  // Statement can straddle a year boundary (e.g. Dec 31 -> Jan 30).
  let y = period.end.y;
  if (period.start.y !== period.end.y && mm >= period.start.m) y = period.start.y;
  return iso({ y, m: mm, d: dd });
}

/** Turn a raw bank description into a readable payee + method. */
export function cleanDescription(raw) {
  // Electronic items often repeat the posting date at the start ("01/21 Online Transfer To ...").
  const s = raw.replace(/\s+/g, ' ').trim().replace(/^\d\d\/\d\d (?=[A-Za-z])/, '');
  let m;
  if ((m = s.match(/^(?:Quickpay With )?Zelle Payment (From|To) (.+?)(?: ([A-Za-z0-9]{9,}))?$/i))) {
    return { payee: tidy(m[2]), method: 'Zelle', direction: m[1].toLowerCase() };
  }
  if ((m = s.match(/^Online (?:Realtime )?Transfer (To|From) (Chk|Sav|Mma)\s*\.*\s*(\d{3,4})/i))) {
    return { payee: `Transfer ${m[1].toLowerCase()} ${m[2]} ...${m[3]}`, method: 'Transfer', direction: m[1].toLowerCase(), counterAccount: m[3] };
  }
  // Transfers to an account at another bank: "Online Realtime Transfer To 360 Performance Savings 2560 Transaction#: ..."
  if ((m = s.match(/^Online (?:Realtime )?Transfer (To|From) (.+?) (\d{4})(?: Transaction#?:?.*)?$/i))) {
    return { payee: `Transfer ${m[1].toLowerCase()} ${tidy(m[2])} ...${m[3]}`, method: 'Transfer', direction: m[1].toLowerCase(), counterAccount: m[3] };
  }
  if ((m = s.match(/^(?:Recurring )?Card Purchase(?: With Pin| Return)?\s+(?:\d\d\/\d\d )?(.+?)\s+Card \d{4}$/i))) {
    return { payee: tidyMerchant(m[1]), method: 'Card' };
  }
  if ((m = s.match(/^ATM (Withdrawal|Cash Deposit|Check Deposit)/i))) return { payee: `ATM ${m[1]}`, method: 'ATM' };
  if ((m = s.match(/^((?:Monthly Service|Overdraft|Insufficient Funds|Returned Item|Stop Payment|Counter Check|(?:Domestic |International )?(?:Incoming |Outgoing )?Wire(?: Transfer)?|Service|Account Analysis) Fee)\b/i))) {
    return { payee: tidy(m[1]), method: 'Fee' };
  }
  if ((m = s.match(/^Orig CO Name:(.+?)\s+Orig ID:/i))) {
    const descr = (s.match(/Descr:(.+?)\s*Sec:/i) || [])[1];
    return { payee: tidy(m[1]) + (descr && !/^payment$/i.test(descr.trim()) ? ` — ${tidy(descr)}` : ''), method: 'ACH' };
  }
  if (/^(Remote Online )?Deposit\b/i.test(s)) return { payee: 'Deposit', method: 'Deposit' };
  if ((m = s.match(/^(?:Online )?(?:Domestic|International) Wire Transfer.*?(?:A\/C|Bnf): ?(.+?)(?: Ref:| Ssn:| Trn:|$)/i))) return { payee: tidy(m[1]), method: 'Wire' };
  if ((m = s.match(/^Payment To Chase Card Ending IN (\d{4})/i))) return { payee: `Chase Card ...${m[1]}`, method: 'Card payment', counterAccount: m[1] };
  if ((m = s.match(/^Online Payment \d+ To (.+)$/i))) return { payee: tidy(m[1]), method: 'Bill pay' };
  if ((m = s.match(/^Check\s*#?\s*(\d+)/i))) return { payee: `Check #${m[1]}`, method: 'Check' };
  return { payee: tidy(s).slice(0, 80), method: 'Other' };
}

function tidy(s) {
  s = s.replace(/\s+/g, ' ').trim();
  if (s === s.toUpperCase() || s === s.toLowerCase()) {
    s = s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  return s.replace(/\b(Llc|Inc|Usa|Aba|Att)\b/g, (w) => w.toUpperCase()).replace(/^ATT$/, 'AT&T');
}

function tidyMerchant(s) {
  // Drop trailing "City ST" and phone numbers where they are obvious.
  s = s.replace(/\s+\d{3}-\d{3}-\d{4}\s+[A-Z]{2}$/, '').replace(/\s+[A-Z]{2}$/, '');
  s = s.replace(/\s*\*\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return tidy(s);
}

/**
 * @param pages output of extractPdfLines
 * @returns statement object with transactions + reconciliation
 */
export function parseChase(pages) {
  const all = pages.flatMap((p) => p.lines.map((l) => ({ ...l, page: p.page })));
  const fullText = all.map((l) => l.text).join('\n');
  const period = parsePeriod(fullText);
  if (!period) throw new Error('Could not find the statement period (e.g. "January 01, 2026 through January 30, 2026").');

  const summary = {};
  const grab = (re) => { const m = fullText.match(re); return m ? toCents(m[m.length - 1]) : null; };
  summary.beginning = grab(/Beginning Balance\s+(-?\$?[\d,]+\.\d\d)/i);
  summary.ending = grab(/Ending Balance(?:\s+\d+)?\s+(-?\$?[\d,]+\.\d\d)/i);
  const sumLine = (label) => grab(new RegExp(`^${label}\\s+\\d+\\s+(-?\\$?[\\d,]+\\.\\d\\d)$`, 'im'));
  summary.deposits = sumLine('Deposits and Additions');
  summary.checks = sumLine('Checks Paid');
  summary.card = sumLine('ATM & Debit Card Withdrawals');
  summary.electronic = sumLine('Electronic Withdrawals');
  summary.other = sumLine('Other Withdrawals');
  summary.fees = sumLine('Fees(?: and Other Withdrawals)?');
  const cnt = fullText.match(/Ending Balance\s+(\d+)\s+-?\$?[\d,]+\.\d\d/i);
  summary.count = cnt ? +cnt[1] : null;

  const holder = (() => {
    // The account holder is printed in caps just above the street address on page 1.
    const p1 = pages[0]?.lines ?? [];
    const idx = p1.findIndex((l) => /^\d+ .+ (ST|AVE|CT|RD|DR|BLVD|LN|WAY|TER|PL|CIR|HWY)\b/i.test(l.text) && l.x < 120);
    if (idx <= 0) return null;
    // Other columns share the same baseline; keep only the address block on the left.
    return p1[idx - 1].items.filter((i) => i.x < 300).map((i) => i.text.trim()).join(' ').replace(/\s+/g, ' ').trim() || null;
  })();
  const product = (fullText.match(/Chase (Business Complete Checking|Total Checking|Performance Business Checking|Platinum Business Checking|[A-Z][A-Za-z ]+ Checking|[A-Z][A-Za-z ]+ Savings)/) || [])[0] || 'Chase account';
  const acct = (fullText.match(/Account Number:\s*([\dX*]{4,})/i) || [])[1] || (fullText.match(/^0{4,}(\d{6,})$/m) || [])[1] || null;

  const txns = [];
  const sectionTotals = {};
  const printedTotals = {};
  const daily = [];
  let section = null;
  let last = null;

  for (const ln of all) {
    const t = ln.text;
    const sec = SECTIONS.find((s) => s.re.test(t));
    if (sec) { section = sec; last = null; continue; }
    const tot = TOTAL_LINES.find((x) => x.re.test(t));
    if (tot) { printedTotals[tot.key] = toCents(t.match(tot.re)[tot.group || 1]); last = null; section = null; continue; }
    if (!section || !section.key || section.key === 'summary') continue;

    if (section.key === 'daily') {
      for (const m of t.matchAll(/(\d\d\/\d\d)\s+(-?\$?[\d,]+\.\d\d)/g)) daily.push({ date: resolveDate(m[1], period), balance: toCents(m[2]) });
      continue;
    }
    if (/^(DATE|CHECK NO\.)\b.*AMOUNT/i.test(t) || /^\(continued\)$/i.test(t) || /^Page \d+ of \d+/i.test(t)) { continue; }

    let m;
    if (section.key === 'checks' && (m = t.match(/^(\d{2,})\s*[\^*]?\s+(?:.*?\s)?(\d\d\/\d\d)\s+\$?([\d,]+\.\d\d)$/))) {
      last = push(m[2], `Check #${m[1]}`, toCents(m[3]), ln);
      continue;
    }
    if ((m = t.match(/^(\d\d\/\d\d)\s+(.*?)\s+(-?\$?[\d,]+\.\d\d)$/))) {
      last = push(m[1], m[2], toCents(m[3]), ln);
      continue;
    }
    // Continuation of a multi-line description (indented, same page, right below).
    if (last && ln.page === last._page && last._y - ln.y < 14 && last._y - ln.y > 0 && ln.x > 45 && !/^\d\d\/\d\d\b/.test(t) && !/^Total /i.test(t)) {
      last.raw += ' ' + t;
      last._y = ln.y;
      continue;
    }
    if ((m = t.match(/^(\d\d\/\d\d)\s+(.+)$/)) && section.sign) {
      // A dated line without an amount: the amount follows on a continuation line.
      last = push(m[1], m[2], null, ln);
      continue;
    }
    last = null;
  }

  function push(mmdd, desc, cents, ln) {
    const tx = { date: resolveDate(mmdd, period), raw: desc.trim(), amount: cents == null ? null : section.sign * Math.abs(cents), section: section.key, _page: ln.page, _y: ln.y };
    txns.push(tx);
    return tx;
  }

  // Amount carried on the last continuation line (rare layout).
  for (const tx of txns) {
    if (tx.amount == null) {
      const m = tx.raw.match(/\s(-?\$?[\d,]+\.\d\d)$/);
      if (m) { tx.amount = SECTIONS.find((s) => s.key === tx.section).sign * Math.abs(toCents(m[1])); tx.raw = tx.raw.slice(0, m.index); }
    }
  }
  const bad = txns.filter((t) => t.amount == null);
  const good = txns.filter((t) => t.amount != null);
  for (const tx of good) sectionTotals[tx.section] = (sectionTotals[tx.section] || 0) + Math.abs(tx.amount);

  const out = good.map((t, i) => {
    const c = cleanDescription(t.raw);
    return { seq: i, date: t.date, description: t.raw.replace(/\s+/g, ' ').trim(), payee: c.payee, method: c.method, counterAccount: c.counterAccount || null, amount: t.amount, section: t.section };
  });

  // ---- Reconciliation ----
  const net = out.reduce((s, t) => s + t.amount, 0);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  if (summary.beginning != null && summary.ending != null) {
    add('Beginning + activity = ending balance', summary.beginning + net === summary.ending, `${fmt(summary.beginning)} + ${fmt(net)} = ${fmt(summary.beginning + net)} vs statement ${fmt(summary.ending)}`);
  } else add('Beginning/ending balance found', false, 'Balances not found on the statement');
  if (summary.count != null) add('Transaction count', out.length === summary.count, `${out.length} parsed vs ${summary.count} on statement`);
  for (const key of ['deposits', 'checks', 'card', 'electronic', 'other', 'fees']) {
    const want = summary[key] != null ? Math.abs(summary[key]) : printedTotals[key];
    if (want == null && !sectionTotals[key]) continue;
    add(`Total ${key}`, (sectionTotals[key] || 0) === (want ?? -1), `${fmt(sectionTotals[key] || 0)} parsed vs ${want == null ? 'n/a' : fmt(want)} on statement`);
  }
  if (daily.length && summary.beginning != null) {
    const byDate = new Map();
    for (const t of out) byDate.set(t.date, (byDate.get(t.date) || 0) + t.amount);
    let bal = summary.beginning; let ok = true; let firstBad = null;
    const dates = [...new Set([...byDate.keys(), ...daily.map((d) => d.date)])].sort();
    const dmap = new Map(daily.map((d) => [d.date, d.balance]));
    for (const d of dates) {
      bal += byDate.get(d) || 0;
      if (dmap.has(d) && dmap.get(d) !== bal) { ok = false; firstBad ??= `${d}: computed ${fmt(bal)} vs statement ${fmt(dmap.get(d))}`; }
    }
    add('Daily ending balances', ok, ok ? `${daily.length} daily balances match` : firstBad);
  }
  if (bad.length) add('All lines have amounts', false, `${bad.length} line(s) without an amount`);

  return {
    bank: 'Chase',
    product,
    holder,
    accountNumber: acct,
    last4: acct ? acct.replace(/\D/g, '').slice(-4) : null,
    periodStart: iso(period.start),
    periodEnd: iso(period.end),
    beginningBalance: summary.beginning,
    endingBalance: summary.ending,
    summary,
    transactions: out,
    reconciliation: { ok: checks.length > 0 && checks.every((c) => c.ok), checks },
  };
}

function fmt(c) {
  const s = (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (c < 0 ? '-$' : '$') + s;
}
