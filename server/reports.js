// Cash-basis reports built from bank transactions + manual journal entries.
// Sign convention: amount > 0 is money into the bank account, so the category on
// the other side receives a credit of the same amount. Category totals always come
// from the `ledger` view so split transactions are counted line by line.
import { all, get } from './db.js';
import { PNL_TYPES, TYPE_LABELS } from './categories.js';
import { continuity } from './import.js';
import { lastBackup } from './backup.js';
import { refundSql } from './transaction-kind.js';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
export const longDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };

export function buildColumns(from, to, group) {
  if (group === 'total') return [];
  const cols = [];
  let [y, m] = from.split('-').map(Number);
  const [ey, em] = to.split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    let key; let label;
    if (group === 'quarter') { const q = Math.ceil(m / 3); key = `${y}-Q${q}`; label = `Q${q} ${y}`; }
    else if (group === 'year') { key = `${y}`; label = `${y}`; }
    else { key = `${y}-${pad(m)}`; label = `${MON[m - 1]} ${y}`; }
    if (!cols.length || cols[cols.length - 1].key !== key) cols.push({ key, label, from: null, to: null });
    const c = cols[cols.length - 1];
    const mFrom = `${y}-${pad(m)}-01`; const mTo = `${y}-${pad(m)}-${pad(lastDay(y, m))}`;
    c.from ??= mFrom < from ? from : mFrom;
    c.to = mTo > to ? to : mTo;
    m++; if (m > 12) { m = 1; y++; }
  }
  return cols;
}
const colKeyOf = (ym, group) => {
  if (group === 'total') return null;
  const [y, m] = ym.split('-').map(Number);
  return group === 'quarter' ? `${y}-Q${Math.ceil(m / 3)}` : group === 'year' ? `${y}` : ym;
};

/** Credits by category and month, from the ledger and from journal lines. */
function categoryActivity(bid, from, to) {
  const rows = all(
    `SELECT category_id cid, substr(date,1,7) ym, SUM(amount) s FROM ledger
     WHERE business_id=? AND date>=? AND date<=? AND category_id IS NOT NULL GROUP BY cid, ym`, bid, from, to);
  const j = all(
    `SELECT jl.ref_id cid, substr(je.date,1,7) ym, SUM(jl.credit - jl.debit) s FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
     WHERE je.business_id=? AND je.date>=? AND je.date<=? AND jl.kind='category' GROUP BY cid, ym`, bid, from, to);
  const unc = all(
    `SELECT substr(l.date,1,7) ym,
      SUM(CASE WHEN l.amount>0 AND NOT ${refundSql('t', 'l.amount')} THEN l.amount ELSE 0 END) pos,
      SUM(CASE WHEN l.amount<0 THEN l.amount ELSE 0 END) neg,
      SUM(CASE WHEN ${refundSql('t', 'l.amount')} THEN l.amount ELSE 0 END) refunds
     FROM ledger l JOIN transactions t ON t.id=l.txn_id WHERE l.business_id=? AND l.date>=? AND l.date<=? AND l.category_id IS NULL GROUP BY ym`, bid, from, to);
  return { rows: [...rows, ...j], unc };
}

export function profitAndLoss(bid, { from, to, group = 'month' }) {
  const cols = buildColumns(from, to, group);
  const n = cols.length;
  const idx = new Map(cols.map((c, i) => [c.key, i]));
  const zero = () => new Array(n + 1).fill(0);
  const cats = all('SELECT * FROM categories WHERE business_id=? ORDER BY sort, id', bid);
  const byId = new Map(cats.map((c) => [c.id, c]));
  const own = new Map();
  const add = (arr, ym, v) => { const k = colKeyOf(ym, group); if (k != null && idx.has(k)) arr[idx.get(k)] += v; arr[n] += v; };

  const { rows, unc } = categoryActivity(bid, from, to);
  for (const r of rows) {
    const c = byId.get(r.cid);
    if (!c || !PNL_TYPES.includes(c.type)) continue;
    if (!own.has(c.id)) own.set(c.id, zero());
    add(own.get(c.id), r.ym, r.s);
  }
  const sections = {};
  for (const type of PNL_TYPES) {
    const sign = type === 'income' || type === 'other_income' ? 1 : -1;
    const out = []; const total = zero();
    for (const top of cats.filter((c) => c.type === type && !c.parent_id)) {
      const kids = cats.filter((c) => c.parent_id === top.id && own.has(c.id));
      const vals = zero();
      const children = [];
      const push = (id, name, arr) => { const v = arr.map((x) => sign * x); children.push({ id, name, values: v }); v.forEach((x, i) => { vals[i] += x; }); };
      if (own.has(top.id)) push(top.id, kids.length ? `${top.name} (general)` : top.name, own.get(top.id));
      for (const k of kids) push(k.id, k.name, own.get(k.id));
      if (!children.length) continue;
      const single = children.length === 1 && children[0].id === top.id;
      // "Income › Income" reads badly: when the group is named like its section, list its parts directly.
      if (!single && (top.key === 'income' || top.key === 'cogs')) for (const ch of children) out.push({ id: ch.id, name: ch.name.replace(' (general)', ''), values: ch.values, children: [], exact: true });
      else out.push({ id: top.id, name: top.name, values: vals, children: single ? [] : children });
      vals.forEach((x, i) => { total[i] += x; });
    }
    sections[type] = { rows: out, total };
  }
  // Uncategorized activity still belongs in the P&L so nothing is hidden.
  const uInc = zero(); const uExp = zero(); const uRefund = zero();
  for (const u of unc) { add(uInc, u.ym, u.pos); add(uExp, u.ym, -u.neg); add(uRefund, u.ym, -u.refunds); }
  if (uInc[n]) { sections.income.rows.push({ id: 'none-in', name: 'Uncategorized Income', values: uInc, children: [], uncategorized: true }); uInc.forEach((x, i) => { sections.income.total[i] += x; }); }
  if (uExp[n]) { sections.expense.rows.push({ id: 'none-out', name: 'Uncategorized Expense', values: uExp, children: [], uncategorized: true }); uExp.forEach((x, i) => { sections.expense.total[i] += x; }); }

  if (uRefund.some(Boolean)) { sections.expense.rows.push({ id: 'none-refund', name: 'Uncategorized refunds (review original expense)', values: uRefund, children: [], uncategorized: true }); uRefund.forEach((x, i) => { sections.expense.total[i] += x; }); }

  const calc = (f) => zero().map((_, i) => f(i));
  const t = (k) => sections[k].total;
  const grossProfit = calc((i) => t('income')[i] - t('cogs')[i]);
  const netOperatingIncome = calc((i) => grossProfit[i] - t('expense')[i]);
  const netOtherIncome = calc((i) => t('other_income')[i] - t('other_expense')[i]);
  const netIncome = calc((i) => netOperatingIncome[i] + netOtherIncome[i]);
  return { from, to, group, columns: cols, sections, grossProfit, netOperatingIncome, netOtherIncome, netIncome };
}

function fiscalYearStart(business, asof) {
  const fm = business.fiscal_year_start || 1;
  const [y, m] = asof.split('-').map(Number);
  return `${m >= fm ? y : y - 1}-${pad(fm)}-01`;
}

/**
 * An account's opening balance is the balance at the start of `opening_date`. Activity dated
 * before that day is history leading up to it, so it is backed out: on and after the anchor
 * the balance is always opening_balance + the activity since, which is what the bank shows.
 * `start` is the first day the account exists in the books.
 */
export function openingOf(a) {
  if (!a.opening_date) return { amount: a.opening_balance, start: null };
  const pre = get('SELECT COALESCE(SUM(amount),0) s, MIN(date) first FROM transactions WHERE account_id=? AND date < ?', a.id, a.opening_date);
  const preJ = get("SELECT COALESCE(SUM(jl.debit - jl.credit),0) s, MIN(je.date) first FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE jl.kind='account' AND jl.ref_id=? AND je.date < ?", a.id, a.opening_date);
  return { amount: a.opening_balance - pre.s - preJ.s, start: [a.opening_date, pre.first, preJ.first].filter(Boolean).sort()[0] };
}

function balancesAsOf(bid, business, asof) {
  const fy = fiscalYearStart(business, asof);
  const cats = all('SELECT * FROM categories WHERE business_id=? ORDER BY sort, id', bid);
  const byId = new Map(cats.map((c) => [c.id, c]));
  const accounts = all('SELECT * FROM accounts WHERE business_id=? ORDER BY id', bid);

  // Each account starts from its opening balance (see openingOf) and moves with its activity.
  const txnSum = new Map(all('SELECT account_id id, SUM(amount) s FROM transactions WHERE business_id=? AND date<=? GROUP BY account_id', bid, asof).map((r) => [r.id, r.s]));
  const jSum = new Map(all("SELECT jl.ref_id id, SUM(jl.debit - jl.credit) s FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.business_id=? AND je.date<=? AND jl.kind='account' GROUP BY jl.ref_id", bid, asof).map((r) => [r.id, r.s]));
  const acctBal = new Map(); let opening = 0;
  for (const a of accounts) {
    const o = openingOf(a);
    const eff = !o.start || o.start <= asof ? o.amount : 0;
    opening += eff;
    acctBal.set(a.id, eff + (txnSum.get(a.id) || 0) + (jSum.get(a.id) || 0));
  }

  const credit = new Map(); let retained = 0; let current = 0;
  const feed = (cid, prior, s) => {
    const c = cid == null ? null : byId.get(cid);
    // Uncategorized money is profit or loss until someone says otherwise.
    if (!c || PNL_TYPES.includes(c.type)) { if (prior) retained += s; else current += s; return; }
    credit.set(c.id, (credit.get(c.id) || 0) + s);
  };
  for (const r of all('SELECT category_id cid, (date < ?) prior, SUM(amount) s FROM ledger WHERE business_id=? AND date<=? GROUP BY cid, prior', fy, bid, asof)) feed(r.cid, r.prior, r.s);
  for (const r of all("SELECT jl.ref_id cid, (je.date < ?) prior, SUM(jl.credit - jl.debit) s FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.business_id=? AND je.date<=? AND jl.kind='category' GROUP BY cid, prior", fy, bid, asof)) feed(r.cid, r.prior, r.s);
  return { cats, accounts, acctBal, opening, credit, retained, current };
}

export function balanceSheet(bid, { asof, columns = [] }) {
  const business = get('SELECT * FROM businesses WHERE id=?', bid);
  const dates = columns.length ? columns : [asof];
  const snaps = dates.map((d) => balancesAsOf(bid, business, d));
  const { cats, accounts } = snaps[0];
  const vals = (f) => snaps.map(f);
  const nonZero = (v) => v.some((x) => x !== 0);
  const sum = (rows) => dates.map((_, i) => rows.reduce((s, r) => s + r.values[i], 0));

  const isDebt = (a) => a.type === 'credit_card' || a.type === 'loan';
  const acctName = (a) => `${a.name}${a.last4 ? ` ••${a.last4}` : ''}`;
  const bank = accounts.filter((a) => !isDebt(a)).map((a) => ({ id: `a${a.id}`, name: acctName(a), values: vals((s) => s.acctBal.get(a.id) || 0), accountId: a.id }));
  const catRows = (type, sign) => {
    const out = [];
    for (const top of cats.filter((c) => c.type === type && !c.parent_id)) {
      for (const c of [top, ...cats.filter((x) => x.parent_id === top.id)]) {
        if (c.key === 'opening_equity') continue;
        const v = vals((s) => sign * (s.credit.get(c.id) || 0));
        if (nonZero(v)) out.push({ id: c.id, name: c.parent_id ? `${top.name}: ${c.name}` : c.name, values: v, categoryId: c.id });
      }
    }
    return out;
  };
  const otherAssets = catRows('asset', -1);
  const transit = catRows('transfer', -1).map((r) => ({ ...r, name: 'Transfers not yet matched', hint: 'Transfers to or from an account that is not in these books' }));
  const cards = accounts.filter(isDebt).map((a) => ({ id: `a${a.id}`, name: acctName(a), values: vals((s) => -(s.acctBal.get(a.id) || 0)), accountId: a.id }));
  const liabilities = [...cards, ...catRows('liability', 1)];
  const oe = cats.find((c) => c.key === 'opening_equity');
  const equity = [
    { id: 'opening', name: 'Opening Balance Equity', values: vals((s) => s.opening + (oe ? s.credit.get(oe.id) || 0 : 0)), hint: 'Bank balance that existed before the first imported statement' },
    ...catRows('equity', 1),
    { id: 'retained', name: 'Retained Earnings', values: vals((s) => s.retained), hint: 'Net income from prior fiscal years' },
    { id: 'netincome', name: 'Net Income', values: vals((s) => s.current), hint: 'Net income for the current fiscal year to date' },
  ].filter((r) => ['retained', 'netincome'].includes(r.id) || nonZero(r.values));

  const totalBank = sum(bank); const totalOther = sum([...otherAssets, ...transit]);
  const totalAssets = totalBank.map((v, i) => v + totalOther[i]);
  const totalLiabilities = sum(liabilities); const totalEquity = sum(equity);
  const totalLE = totalLiabilities.map((v, i) => v + totalEquity[i]);
  return {
    asof: dates[dates.length - 1], dates,
    assets: { bank, totalBank, other: [...otherAssets, ...transit], totalOther, total: totalAssets },
    liabilities: { rows: liabilities, total: totalLiabilities },
    equity: { rows: equity, total: totalEquity },
    totalLiabilitiesAndEquity: totalLE,
    balanced: totalAssets.every((v, i) => v === totalLE[i]),
    unresolved: [...transit, ...liabilities.filter((r) => cats.find((c) => c.id === r.categoryId)?.key === 'cc_payment')].filter((r) => nonZero(r.values)),
  };
}

/** Cash in / cash out by month (the "Insights" view). */
export function cashFlow(bid, { from, to, group = 'month' }) {
  const cols = buildColumns(from, to, group);
  const n = cols.length; const idx = new Map(cols.map((c, i) => [c.key, i]));
  const zero = () => new Array(n + 1).fill(0);
  const cats = all('SELECT * FROM categories WHERE business_id=? ORDER BY sort, id', bid);
  const byId = new Map(cats.map((c) => [c.id, c]));
  const rows = all('SELECT category_id cid, substr(date,1,7) ym, SUM(amount) s FROM ledger WHERE business_id=? AND date>=? AND date<=? GROUP BY cid, ym', bid, from, to);
  const groups = new Map();
  const bucket = (key, name, section) => { if (!groups.has(key)) groups.set(key, { id: key, name, section, values: zero() }); return groups.get(key); };
  for (const r of rows) {
    const c = r.cid == null ? null : byId.get(r.cid);
    const top = c ? (c.parent_id ? byId.get(c.parent_id) : c) : null;
    let g;
    if (!top) g = bucket(r.s >= 0 ? 'none-in' : 'none-out', 'Uncategorized', r.s >= 0 ? 'in' : 'out');
    else if (top.type === 'income' || top.type === 'other_income') g = bucket(top.id, top.name, 'in');
    else if (PNL_TYPES.includes(top.type)) g = bucket(top.id, top.name, 'out');
    else g = bucket(top.id, top.name, 'capital');
    const k = colKeyOf(r.ym, group);
    if (k != null && idx.has(k)) g.values[idx.get(k)] += r.s;
    g.values[n] += r.s;
  }
  const list = [...groups.values()];
  const pick = (s) => list.filter((g) => g.section === s).sort((a, b) => Math.abs(b.values[n]) - Math.abs(a.values[n]));
  const tot = (rs) => zero().map((_, i) => rs.reduce((s, r) => s + r.values[i], 0));
  const cashIn = pick('in'); const cashOut = pick('out'); const capital = pick('capital');
  const totalIn = tot(cashIn); const totalOut = tot(cashOut); const totalCapital = tot(capital);
  const operating = totalIn.map((v, i) => v + totalOut[i]);
  return { from, to, group, columns: cols, cashIn, cashOut, capital, totalIn, totalOut, totalCapital, operating, net: operating.map((v, i) => v + totalCapital[i]) };
}

/** Totals per payee: who paid the business and whom the business paid. */
export function payees(bid, { from = '0000-01-01', to = '9999-12-31' } = {}) {
  return all(
    `SELECT MIN(t.payee) payee, COUNT(*) n,
            SUM(CASE WHEN t.amount > 0 THEN t.amount ELSE 0 END) received,
            SUM(CASE WHEN t.amount < 0 THEN -t.amount ELSE 0 END) paid,
            MIN(t.date) first, MAX(t.date) last, SUM(t.needs_review) review,
            (SELECT c.name FROM transactions t2 JOIN categories c ON c.id = t2.category_id
              WHERE t2.business_id = t.business_id AND t2.payee = t.payee COLLATE NOCASE AND t2.date >= ?2 AND t2.date <= ?3
              GROUP BY t2.category_id ORDER BY COUNT(*) DESC, c.id LIMIT 1) category
     FROM transactions t WHERE t.business_id = ?1 AND t.date >= ?2 AND t.date <= ?3
     GROUP BY t.payee COLLATE NOCASE ORDER BY (received + paid) DESC`, bid, from, to);
}

/**
 * Which calendar months each account has statements for. A month is only called missing
 * when a statement should exist by now: inside a hole between two statements, or after
 * the last one once more than a statement cycle (35 days) has gone by.
 */
export function coverage(bid, today) {
  const out = [];
  const daysApart = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
  for (const a of all('SELECT * FROM accounts WHERE business_id=? ORDER BY id', bid)) {
    const stmts = all('SELECT period_start s, period_end e, reconciled, kind FROM statements WHERE account_id=? AND period_start IS NOT NULL AND period_end IS NOT NULL ORDER BY period_start', a.id)
      // A CSV only shows the days that had activity, so it stands for the whole months it touches.
      .map((x) => (x.kind === 'csv' ? { ...x, s: `${x.s.slice(0, 8)}01`, e: `${x.e.slice(0, 8)}${pad(lastDay(+x.e.slice(0, 4), +x.e.slice(5, 7)))}` } : x));
    if (!stmts.length) continue;
    const last = stmts.reduce((m, x) => (x.e > m ? x.e : m), stmts[0].e);
    const through = last > today ? today : last;
    const overdue = daysApart(through, today) > 35;
    let [y, m] = stmts[0].s.split('-').map(Number);
    const [ty, tm] = today.split('-').map(Number);
    const startDay = Number(stmts[0].s.slice(8, 10));
    const months = [];
    while (y < ty || (y === ty && m <= tm)) {
      const days = lastDay(y, m); let covered = 0; let verify = null;
      // Books that begin mid-month are not missing the days before they began.
      const required = months.length === 0 ? days - startDay + 1 : days;
      for (let d = 1; d <= days; d++) {
        const iso = `${y}-${pad(m)}-${pad(d)}`;
        const hit = stmts.find((x) => x.s <= iso && iso <= x.e);
        if (!hit) continue;
        covered++;
        const v = hit.reconciled === 1 ? 'ok' : hit.reconciled === 0 ? 'failed' : 'unverified';
        verify = verify === 'failed' || v === 'failed' ? 'failed' : verify === 'unverified' || v === 'unverified' ? 'unverified' : 'ok';
      }
      const end = `${y}-${pad(m)}-${pad(days)}`;
      let state;
      if (covered >= required) state = 'full';
      else if (end > through) state = overdue && end < today ? (covered ? 'partial' : 'missing') : covered ? 'through' : 'pending';
      else state = covered ? 'partial' : 'missing';
      months.push({ ym: `${y}-${pad(m)}`, label: `${MON[m - 1]} ${y}`, short: MON[m - 1], year: y, state, verify, through: state === 'through' ? through : null });
      m++; if (m > 12) { m = 1; y++; }
    }
    out.push({ accountId: a.id, name: a.name, last4: a.last4, through, months, missing: months.filter((x) => x.state === 'missing' || x.state === 'partial').map((x) => x.label) });
  }
  return out;
}

export function overview(bid, today, { includeBackup = true } = {}) {
  const stats = get('SELECT COUNT(*) n, COALESCE(SUM(needs_review),0) review, MIN(date) first, MAX(date) last FROM transactions WHERE business_id=?', bid);
  stats.uncategorized = get('SELECT COUNT(DISTINCT txn_id) n FROM ledger WHERE business_id=? AND category_id IS NULL', bid).n;
  const docs = get('SELECT COUNT(*) n, COALESCE(SUM(reconciled = 1),0) ok, COALESCE(SUM(reconciled = 0),0) failed, COALESCE(SUM(reconciled IS NULL),0) unverified FROM statements WHERE business_id=?', bid);
  const cov = coverage(bid, today);
  const base = { transactions: stats.n, review: stats.review, uncategorized: stats.uncategorized, firstDate: stats.first, lastDate: stats.last, statements: docs, coverage: cov, gaps: Object.keys(continuity(bid)).length, ...(includeBackup ? {backup: lastBackup()} : {}) };
  if (!stats.n) return { ...base, empty: true };
  const year = stats.last.slice(0, 4);
  const from = `${year}-01-01`; const to = stats.last;
  const p = profitAndLoss(bid, { from, to, group: 'month' });
  const n = p.columns.length;
  const bs = balanceSheet(bid, { asof: to });
  return {
    ...base, from, to,
    cash: bs.assets.totalBank[0],
    income: p.sections.income.total[n] + p.sections.other_income.total[n],
    costs: p.sections.cogs.total[n] + p.sections.expense.total[n] + p.sections.other_expense.total[n],
    netIncome: p.netIncome[n],
    months: p.columns.map((c, i) => ({ label: c.label, short: c.label.slice(0, 3), income: p.sections.income.total[i] + p.sections.other_income.total[i], net: p.netIncome[i] })),
    balanced: bs.balanced, unresolved: bs.unresolved,
  };
}

// ---------------------------------------------------------------------------
// Excel workbook for the accountant: statements, ledger and payees in one file.
// ---------------------------------------------------------------------------
const $ = (c) => c / 100;
const serial = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 864e5) + 25569;

export function workbook(bid, { from, to }) {
  const business = get('SELECT * FROM businesses WHERE id=?', bid);
  const head = (title, sub) => [[{ v: business.name, s: 'title' }], [{ v: title, s: 'bold' }], [{ v: sub, s: 'muted' }], []];
  const moneyRow = (label, vals, ls, ms) => [{ v: label, s: ls }, ...vals.map((v) => ({ v: $(v), s: ms }))];

  // --- Profit & Loss by month
  const p = profitAndLoss(bid, { from, to, group: 'month' });
  const pl = head('Profit & Loss', `${longDate(from)} – ${longDate(to)} · Cash basis`);
  pl.push([{ v: '', s: 'head' }, ...p.columns.map((c) => ({ v: c.label, s: 'headNum' })), { v: 'Total', s: 'headNum' }]);
  const plHeadRows = pl.length;
  const section = (key, label) => {
    if (!p.sections[key].rows.length && key !== 'income' && key !== 'expense') return;
    pl.push([{ v: label, s: 'section' }]);
    for (const row of p.sections[key].rows) {
      pl.push(moneyRow(row.name, row.values, 'indent1', 'money'));
      for (const ch of row.children) pl.push(moneyRow(ch.name, ch.values, 'indent2', 'money'));
    }
    pl.push(moneyRow(`Total ${label}`, p.sections[key].total, 'bold', 'moneyBold'));
  };
  const calc = (label, vals) => pl.push(moneyRow(label, vals, 'totalLabel', 'moneyTotal'));
  section('income', 'Income'); section('cogs', 'Cost of Goods Sold'); calc('Gross Profit', p.grossProfit);
  section('expense', 'Expenses'); calc('Net Operating Income', p.netOperatingIncome);
  section('other_income', 'Other Income'); section('other_expense', 'Other Expenses');
  if (p.sections.other_income.rows.length || p.sections.other_expense.rows.length) calc('Net Other Income', p.netOtherIncome);
  calc('Net Income', p.netIncome);

  // --- Balance Sheet
  const b = balanceSheet(bid, { asof: to });
  const bsRows = head('Balance Sheet', `As of ${longDate(to)} · Cash basis`);
  bsRows.push([{ v: '', s: 'head' }, { v: 'Total', s: 'headNum' }]);
  const line = (r) => bsRows.push(moneyRow(r.name, r.values, 'indent2', 'money'));
  bsRows.push([{ v: 'Assets', s: 'section' }], [{ v: 'Bank Accounts', s: 'indent1' }]);
  b.assets.bank.forEach(line); bsRows.push(moneyRow('Total Bank Accounts', b.assets.totalBank, 'bold', 'moneyBold'));
  if (b.assets.other.length) { bsRows.push([{ v: 'Other Assets', s: 'indent1' }]); b.assets.other.forEach(line); bsRows.push(moneyRow('Total Other Assets', b.assets.totalOther, 'bold', 'moneyBold')); }
  bsRows.push(moneyRow('Total Assets', b.assets.total, 'totalLabel', 'moneyTotal'), [], [{ v: 'Liabilities and Equity', s: 'section' }], [{ v: 'Liabilities', s: 'indent1' }]);
  b.liabilities.rows.forEach(line); bsRows.push(moneyRow('Total Liabilities', b.liabilities.total, 'bold', 'moneyBold'), [{ v: 'Equity', s: 'indent1' }]);
  b.equity.rows.forEach(line); bsRows.push(moneyRow('Total Equity', b.equity.total, 'bold', 'moneyBold'), moneyRow('Total Liabilities and Equity', b.totalLiabilitiesAndEquity, 'totalLabel', 'moneyTotal'));

  // --- Transactions (split lines listed separately)
  const lines = all(
    `SELECT l.date, t.payee, t.description, c.name category, pc.name parent, c.type, a.name account, a.last4, l.amount, t.needs_review, t.note, l.split_id, s.note split_note
     FROM ledger l JOIN transactions t ON t.id = l.txn_id JOIN accounts a ON a.id = t.account_id
     LEFT JOIN categories c ON c.id = l.category_id LEFT JOIN categories pc ON pc.id = c.parent_id LEFT JOIN splits s ON s.id = l.split_id
     WHERE l.business_id = ? AND l.date >= ? AND l.date <= ? ORDER BY l.date, t.statement_id, t.seq, l.split_id`, bid, from, to);
  const tx = [['Date', 'Payee', 'Bank description', 'Category', 'Report section', 'Account', 'Amount', 'Needs review', 'Note'].map((v, i) => ({ v, s: i === 6 ? 'headNum' : 'head' }))];
  for (const l of lines) {
    tx.push([{ v: serial(l.date), s: 'date' }, l.payee, l.description, l.category ? (l.parent ? `${l.parent}: ${l.category}` : l.category) : 'Uncategorized', l.type ? TYPE_LABELS[l.type] : '',
      `${l.account}${l.last4 ? ` ••${l.last4}` : ''}`, { v: $(l.amount), s: 'money' }, l.needs_review ? 'Yes' : '', [l.split_id ? 'Split' : '', l.split_note, l.note].filter(Boolean).join(' · ')]);
  }

  // --- Payees
  const py = [['Payee', 'Transactions', 'Received', 'Paid', 'Usual category', 'First', 'Last'].map((v, i) => ({ v, s: i >= 1 && i <= 3 ? 'headNum' : 'head' }))];
  for (const r of payees(bid, { from, to })) py.push([r.payee, { v: r.n, s: 'int' }, { v: $(r.received), s: 'money' }, { v: $(r.paid), s: 'money' }, r.category || '', { v: serial(r.first), s: 'date' }, { v: serial(r.last), s: 'date' }]);

  // --- Notes
  const stats = get('SELECT COUNT(*) n, COALESCE(SUM(needs_review),0) review FROM transactions WHERE business_id=? AND date>=? AND date<=?', bid, from, to);
  stats.unc = get('SELECT COUNT(DISTINCT txn_id) n FROM ledger WHERE business_id=? AND date>=? AND date<=? AND category_id IS NULL', bid, from, to).n;
  const notes = [
    [{ v: business.name, s: 'title' }], [{ v: 'About these books', s: 'bold' }], [],
    ['Period', `${longDate(from)} – ${longDate(to)}`], ['Basis', 'Cash'], ['Entity type', business.entity_type || 'Not set'],
    ['Prepared', new Date().toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' })], ['Transactions', { v: stats.n, s: 'int' }],
    ['Still flagged for review', { v: stats.review, s: 'int' }], ['Uncategorized', { v: stats.unc, s: 'int' }],
    ['Balance sheet in balance', b.balanced ? 'Yes' : 'NO'], ...(business.closed_through ? [['Books closed through', longDate(business.closed_through)]] : []), [],
    [{ v: 'Bank statements behind these numbers', s: 'bold' }],
    ['Statement', 'Account', 'Period start', 'Period end', 'Beginning balance', 'Ending balance', 'Transactions', 'Checked against bank'].map((v) => ({ v, s: 'head' })),
  ];
  for (const s of all('SELECT s.*, a.name account, a.last4 FROM statements s LEFT JOIN accounts a ON a.id=s.account_id WHERE s.business_id=? ORDER BY s.account_id, s.period_start', bid)) {
    notes.push([s.filename, `${s.account}${s.last4 ? ` ••${s.last4}` : ''}`, s.period_start ? { v: serial(s.period_start), s: 'date' } : '', s.period_end ? { v: serial(s.period_end), s: 'date' } : '',
      s.beginning_balance == null ? '' : { v: $(s.beginning_balance), s: 'money' }, s.ending_balance == null ? '' : { v: $(s.ending_balance), s: 'money' }, { v: s.txn_count, s: 'int' },
      s.reconciled === 1 ? 'Matches to the cent' : s.reconciled === 0 ? 'DOES NOT MATCH' : 'Not verifiable']);
  }
  if (stats.review > 0) notes.splice(3, 0, [{ v: `Draft: ${stats.review} transaction${stats.review === 1 ? ' is' : 's are'} still flagged for review, so categories may change.`, s: 'bold' }], []);

  const moneyCols = (count) => [42, ...new Array(count).fill(14)];
  return [
    { name: 'Profit & Loss', rows: pl, widths: moneyCols(p.columns.length + 1), freeze: plHeadRows },
    { name: 'Balance Sheet', rows: bsRows, widths: [46, 16] },
    { name: 'Transactions', rows: tx, widths: [12, 32, 58, 34, 20, 30, 14, 13, 40], freeze: 1 },
    { name: 'Payees', rows: py, widths: [40, 13, 14, 14, 34, 12, 12], freeze: 1 },
    { name: 'Notes', rows: notes, widths: [30, 34, 14, 14, 18, 16, 14, 22] },
  ];
}
