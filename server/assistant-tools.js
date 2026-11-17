// Everything the assistant can do in the books.
//
// Every change goes through the same API routes the screen uses (`c.api`), so validation,
// closed periods and the activity log apply to the AI exactly as they do to a person.
// Money crosses this boundary in dollars: the model never sees or sends cents.
//
// Each tool has:
//   mode     'read' | 'write' | 'ui'
//   confirm  optional (c, input) => { title, detail, danger } | null. When it answers, the person
//            must say yes in the chat window before the tool runs.
//   lasting  true when undoing is not possible afterwards (the original statement file is removed)
//   label    (input, result) => the short line shown in the chat window
import { all, get } from './db.js';
import { TYPE_LABELS } from './categories.js';

export class ToolError extends Error {}

const usd = (c) => (c == null ? null : Math.round(c) / 100);
const money = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const clamp = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), lo), hi) : dflt; };
const acct = (name, last4) => `${name}${last4 ? ` ••${last4}` : ''}`;
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const fullCategory = (name, parent) => (name ? (parent ? `${parent}: ${name}` : name) : null);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/**
 * Ids become part of the address of an API route. Only a whole positive number may, whatever
 * the schema check said: a string here could walk the address to another business.
 */
const seg = (v) => { if (!Number.isSafeInteger(v) || v <= 0) throw new ToolError('That id is not valid.'); return v; };

// --------------------------------------------------------------------------
// Schema pieces
// --------------------------------------------------------------------------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description) => ({ type: 'integer', description });
/** The id of something in the books: always a whole number from 1 up. */
const ref = (description) => ({ type: 'integer', minimum: 1, description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const date = (description) => ({ type: 'string', format: 'date', description: `${description} Format YYYY-MM-DD.` });
const pick = (values, description) => ({ type: 'string', enum: values, description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const MATCH = {
  ...obj({
    payee: str('Exact payee name as it appears in the books (letter case does not matter).'),
    search: str('Text contained in the payee, the bank description or the note. A plain number such as 45.10 matches that exact amount.'),
    category_id: ref('Only transactions in this category (or one of its subcategories).'),
    uncategorized: bool('true = only transactions with no category.'),
    account_id: ref('Only this bank account.'),
    from: date('First day to include.'),
    to: date('Last day to include.'),
    direction: pick(['in', 'out'], '"in" = money received, "out" = money paid.'),
    needs_review: bool('true = only transactions still flagged for review.'),
  }),
  description: 'Choose the transactions by what they have in common instead of listing ids. Give at least one field; a transaction must satisfy every field given.',
};
const GROUP = pick(['total', 'month', 'quarter', 'year'], 'How to break the period into columns. "total" gives one figure per line. Default: total.');

/** The filters in `m` that actually narrow anything: blanks and zeros are not filters. */
function realFilters(m = {}) {
  const f = {};
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  if (text(m.payee)) f.payee = text(m.payee);
  if (text(m.search)) f.search = text(m.search);
  if (Number.isInteger(m.category_id) && m.category_id > 0) f.category_id = m.category_id;
  if (m.uncategorized === true) f.uncategorized = true;
  if (Number.isInteger(m.account_id) && m.account_id > 0) f.account_id = m.account_id;
  if (text(m.from)) f.from = m.from;
  if (text(m.to)) f.to = m.to;
  if (m.direction === 'in' || m.direction === 'out') f.direction = m.direction;
  if (m.needs_review === true) f.needs_review = true;
  return f;
}
const matchQuery = (m = {}) => {
  const f = realFilters(m);
  const q = { search: f.search, account: f.account_id, from: f.from, to: f.to, dir: f.direction, payee: f.payee };
  if (f.needs_review) q.review = 1;
  if (f.uncategorized) q.category = 'none'; else if (f.category_id) q.category = f.category_id;
  return q;
};
const MAX_BULK = 5000;

/**
 * The transaction ids a tool should touch: the listed ones, or everything `all_matching`
 * describes. A description that narrows nothing is refused: "everything" must never be
 * what an empty or meaningless filter selects.
 */
async function targetIds(c, input) {
  const listed = Array.isArray(input.transaction_ids) && input.transaction_ids.length > 0;
  const described = !!input.all_matching && Object.keys(realFilters(input.all_matching)).length > 0;
  if (listed && described) throw new ToolError('Give transaction_ids or all_matching, not both.');
  if (listed) return [...new Set(input.transaction_ids)];
  if (!described) throw new ToolError('Say which transactions: list transaction_ids, or describe them with at least one field in all_matching that narrows the choice (a payee, search text, a category, an account, dates, a direction).');
  const r = await c.api('GET', '/transactions', { query: { ...matchQuery(input.all_matching), limit: MAX_BULK } });
  if (r.total > MAX_BULK) throw new ToolError(`That matches ${r.total} transactions, more than can be changed at once (${MAX_BULK}). Narrow it down, for example by date.`);
  return r.rows.map((t) => t.id);
}
const inChunks = (ids, fn) => { const out = []; for (let i = 0; i < ids.length; i += 400) out.push(...fn(ids.slice(i, i + 400))); return out; };
const rowsById = (bid, ids, columns) => inChunks(ids, (part) => all(`SELECT ${columns} FROM transactions WHERE business_id=? AND id IN (${part.map(() => '?').join(',')})`, bid, ...part));

// --------------------------------------------------------------------------
// Shaping what the model reads
// --------------------------------------------------------------------------
function txnRow(t) {
  const out = { id: t.id, date: t.date, payee: t.payee, amount: usd(t.amount) };
  if (t.matched != null && t.matched !== t.amount) out.amount_in_the_category_searched = usd(t.matched);
  if (t.description && t.description !== t.payee) out.bank_description = clip(t.description, 160);
  out.category = t.split_count ? `Split between ${t.split_count} categories` : fullCategory(t.category_name, t.parent_name);
  if (t.category_id) out.category_id = t.category_id;
  out.account = acct(t.account_name, t.account_last4);
  if (t.method) out.method = t.method;
  if (t.needs_review) out.needs_review = true;
  if (t.manual) out.added_by_hand = true;
  if (t.note) out.note = clip(t.note, 200);
  return out;
}
function txnDetail(t) {
  const out = txnRow(t);
  out.bank_description = t.description;
  out.categorized_by = { none: 'nobody yet', builtin: "the app's built-in guess", rule: 'a rule', manual: 'a person or the assistant' }[t.cat_source] || t.cat_source;
  if (t.rule) out.rule = { id: t.rule.id, matches: `${t.rule.field} ${t.rule.op} "${t.rule.pattern}"`, note: t.rule.note || undefined };
  if (t.splits?.length) out.split_lines = t.splits.map((s) => ({ category_id: s.category_id, category: s.category_name, amount: usd(s.amount), note: s.note || undefined }));
  if (t.bank_payee && t.bank_payee !== t.payee) out.name_on_statement = t.bank_payee;
  if (t.statement) out.statement = t.statement.filename;
  out.other_transactions_with_this_payee = t.similarAny;
  out.can_be_deleted = !!t.manual;
  return out;
}
const columnsOf = (r) => (r.columns.length ? [...r.columns.map((c) => c.label), 'Total'] : null);
const amounts = (r, values) => (r.columns.length ? values.map(usd) : usd(values[0]));

function pnlResult(r) {
  const section = (key) => ({
    total: amounts(r, r.sections[key].total),
    lines: r.sections[key].rows.map((row) => ({
      name: row.name, ...(typeof row.id === 'number' ? { category_id: row.id } : {}), amount: amounts(r, row.values),
      ...(row.children.length ? { parts: row.children.map((ch) => ({ name: ch.name, category_id: ch.id, amount: amounts(r, ch.values) })) } : {}),
    })),
  });
  return {
    report: 'Profit & Loss', period: { from: r.from, to: r.to }, basis: 'cash', ...(columnsOf(r) ? { columns: columnsOf(r) } : {}),
    income: section('income'), cost_of_goods_sold: section('cogs'), gross_profit: amounts(r, r.grossProfit),
    expenses: section('expense'), net_operating_income: amounts(r, r.netOperatingIncome),
    other_income: section('other_income'), other_expenses: section('other_expense'), net_income: amounts(r, r.netIncome),
    note: 'Income and expense lines are shown as positive amounts. Net income = income - cost of goods sold - expenses + other income - other expenses.',
  };
}
function balanceResult(r) {
  const lines = (rows) => rows.map((x) => ({ name: x.name, amount: usd(x.values[0]), ...(x.hint ? { what_it_is: x.hint } : {}) }));
  return {
    report: 'Balance Sheet', as_of: r.asof, basis: 'cash',
    assets: { bank_accounts: lines(r.assets.bank), other_assets: lines(r.assets.other), total: usd(r.assets.total[0]) },
    liabilities: { lines: lines(r.liabilities.rows), total: usd(r.liabilities.total[0]) },
    equity: { lines: lines(r.equity.rows), total: usd(r.equity.total[0]) },
    total_liabilities_and_equity: usd(r.totalLiabilitiesAndEquity[0]),
    balanced: r.balanced,
  };
}
function cashFlowResult(r) {
  const lines = (rows) => rows.map((x) => ({ name: x.name, amount: amounts(r, x.values) }));
  return {
    report: 'Cash flow', period: { from: r.from, to: r.to }, ...(columnsOf(r) ? { columns: columnsOf(r) } : {}),
    money_in: lines(r.cashIn), total_in: amounts(r, r.totalIn),
    money_out: lines(r.cashOut), total_out: amounts(r, r.totalOut),
    operating_cash_flow: amounts(r, r.operating),
    owner_loans_and_transfers: lines(r.capital), total_owner_loans_and_transfers: amounts(r, r.totalCapital),
    net_change_in_cash: amounts(r, r.net),
    note: 'Money out is negative. "Owner, loans and transfers" is money that is not profit or loss: owner contributions and distributions, loans, transfers, assets.',
  };
}
function overviewResult(o, business) {
  const base = {
    business: business.name, entity_type: business.entity_type || 'not set',
    transactions: o.transactions, first_date: o.firstDate, last_date: o.lastDate,
    need_review: o.review, uncategorized: o.uncategorized,
    books_closed_through: business.closed_through || null,
    statements: { imported: o.statements.n, match_the_bank_to_the_cent: o.statements.ok, do_not_match: o.statements.failed, could_not_be_checked: o.statements.unverified, with_a_balance_gap_before_them: o.gaps },
    months_without_a_statement: o.coverage.filter((a) => a.missing.length).map((a) => ({ account: acct(a.name, a.last4), months: a.missing })),
    last_backup: o.backup?.createdAt || null,
  };
  if (o.empty) return { ...base, note: 'No transactions yet. Statements are uploaded on the Documents page.' };
  return {
    ...base,
    year_to_date: { from: o.from, to: o.to, income: usd(o.income), costs: usd(o.costs), net_income: usd(o.netIncome), by_month: o.months.map((m) => ({ month: m.label, income: usd(m.income), net_income: usd(m.net) })) },
    cash_in_bank_accounts: usd(o.cash),
    balance_sheet_balances: o.balanced,
  };
}
const categoryList = (bid) => all(`SELECT c.id, c.name, c.type, c.parent_id, c.system, c.description, p.name parent FROM categories c LEFT JOIN categories p ON p.id = c.parent_id WHERE c.business_id=? ORDER BY c.sort, c.id`, bid);

/** Accounts and categories, with their ids: what the model needs before it can change anything. */
export function chartOfBooks(bid) {
  const accounts = all('SELECT id, name, type, institution, last4 FROM accounts WHERE business_id=? ORDER BY id', bid);
  const cats = categoryList(bid).filter((c) => !c.system);
  const byType = {};
  for (const c of cats) (byType[c.type] ||= []).push(`${c.id}=${fullCategory(c.name, c.parent)}`);
  return {
    accounts: accounts.map((a) => `${a.id}=${acct(a.name, a.last4)} (${a.type.replace('_', ' ')}${a.institution ? `, ${a.institution}` : ''})`),
    categories: Object.fromEntries(Object.entries(byType).map(([type, list]) => [`${type} (${TYPE_LABELS[type]})`, list])),
  };
}

const catName = (bid, id) => { if (id == null) return 'Uncategorized'; const c = get('SELECT c.name, p.name parent FROM categories c LEFT JOIN categories p ON p.id=c.parent_id WHERE c.id=? AND c.business_id=?', id, bid); return c ? fullCategory(c.name, c.parent) : `category ${id}`; };
const reviewCount = (bid) => get('SELECT COALESCE(SUM(needs_review),0) n FROM transactions WHERE business_id=?', bid).n;

// --------------------------------------------------------------------------
// Pages the assistant can open next to the chat
// --------------------------------------------------------------------------
const PAGES = ['home', 'review', 'accounts', 'transactions', 'categories', 'rules', 'payees', 'documents', 'pnl', 'balance', 'insights', 'journal', 'activity', 'settings'];
const PAGE_NAMES = { home: 'Overview', review: 'Review', accounts: 'Accounts', transactions: 'Transactions', categories: 'Categories', rules: 'Rules', payees: 'Payees', documents: 'Documents', pnl: 'Profit & Loss', balance: 'Balance Sheet', insights: 'Insights', journal: 'Journal entries', activity: 'Activity', settings: 'Settings' };

function pageLink(bid, i) {
  const q = new URLSearchParams();
  const set = (k, v) => { if (v !== undefined && v !== null && v !== '' && v !== false) q.set(k, String(v)); };
  if (i.page === 'transactions') {
    set('search', i.search); set('payee', i.payee); set('account', i.account_id); set('from', i.from); set('to', i.to); set('dir', i.direction);
    if (i.needs_review) set('review', 1);
    if (i.uncategorized) set('category', 'none'); else set('category', i.category_id);
    set('open', i.transaction_id);
  } else if (['pnl', 'balance', 'insights', 'payees'].includes(i.page)) {
    set('from', i.from); set('to', i.to);
    if (i.page !== 'payees' && i.group && i.group !== 'total') set('group', i.group);
  }
  const s = q.toString();
  return `#/b/${bid}/${i.page}${s ? `?${s}` : ''}`;
}

// --------------------------------------------------------------------------
// The tools
// --------------------------------------------------------------------------
const BULK_ASK = 100; // changes touching more transactions than this ask for a yes first

export const TOOLS = [
  // ----- Reading -----
  {
    name: 'get_overview', mode: 'read',
    description: 'A one-page summary of the books: how many transactions and over which dates, how many still need review or have no category, year-to-date income, costs and net income by month, cash in the bank, which months have no statement, whether every statement matched the bank, and whether the balance sheet balances. Call this first for broad questions such as "how are we doing?", "are the books ready?" or "what is left to do?".',
    schema: obj({}),
    label: () => 'Looked at the overview',
    run: async (c) => overviewResult(await c.api('GET', '/overview'), c.business),
  },
  {
    name: 'get_profit_and_loss', mode: 'read',
    description: 'The Profit & Loss (income statement) for a period: income, cost of goods sold, gross profit, expenses by category, other income and expenses, and net income. Call this for any question about income, expenses, profit, margins or how a category total changed over time. Use group "month", "quarter" or "year" to compare periods.',
    schema: obj({ from: date('First day of the period.'), to: date('Last day of the period.'), group: GROUP }, ['from', 'to']),
    label: (i) => `Read the Profit & Loss, ${i.from} to ${i.to}`,
    run: async (c, i) => pnlResult(await c.api('GET', '/reports/pnl', { query: { from: i.from, to: i.to, group: i.group || 'total' } })),
  },
  {
    name: 'get_balance_sheet', mode: 'read',
    description: 'The Balance Sheet on a given day: bank balances and other assets, liabilities (credit cards, loans), equity, and whether assets equal liabilities plus equity. Call this for questions about what the business has, what it owes, account balances on a date, or owner equity.',
    schema: obj({ as_of: date('The day to report on.') }, ['as_of']),
    label: (i) => `Read the Balance Sheet as of ${i.as_of}`,
    run: async (c, i) => balanceResult(await c.api('GET', '/reports/balance-sheet', { query: { asof: i.as_of } })),
  },
  {
    name: 'get_cash_flow', mode: 'read',
    description: 'Money in and money out for a period, grouped by top-level category, plus the money that is not profit or loss (owner contributions and distributions, loans, transfers). Call this for questions about cash movement, "where did the money go", or the largest sources and uses of cash.',
    schema: obj({ from: date('First day of the period.'), to: date('Last day of the period.'), group: GROUP }, ['from', 'to']),
    label: (i) => `Read the cash flow, ${i.from} to ${i.to}`,
    run: async (c, i) => cashFlowResult(await c.api('GET', '/reports/cashflow', { query: { from: i.from, to: i.to, group: i.group || 'total' } })),
  },
  {
    name: 'search_transactions', mode: 'read',
    description: 'Find bank transactions and get their ids. Filter by text, payee, category, account, dates, direction or review status; every filter given must match. The result always carries the number of matches and their total, money in and money out, even when only part of the list is returned, so use those figures instead of adding rows yourself. Call this before changing transactions, and for questions about specific payments or deposits.',
    schema: obj({
      ...MATCH.properties,
      sort: pick(['date', 'amount', 'payee', 'category'], 'Default: date.'),
      order: pick(['asc', 'desc'], 'Default: desc (newest or largest first).'),
      limit: int('How many to list, 1 to 200. Default 50.'),
      offset: int('Skip this many, to continue a long list.'),
    }),
    label: (i, r) => (r ? `Found ${plural(r.matching, 'transaction')}` : 'Searched the transactions'),
    run: async (c, i) => {
      const limit = clamp(i.limit, 1, 200, 50); const offset = clamp(i.offset, 0, 1e7, 0);
      const r = await c.api('GET', '/transactions', { query: { ...matchQuery(i), sort: i.sort, order: i.order, limit, offset } });
      const left = r.total - offset - r.rows.length;
      return { matching: r.total, total: usd(r.sum), money_in: usd(r.in), money_out: usd(r.out), listed: r.rows.length, transactions: r.rows.map(txnRow), ...(left > 0 ? { not_listed: left, how_to_see_more: `Call again with offset ${offset + r.rows.length}, or narrow the search.` } : {}) };
    },
  },
  {
    name: 'get_transaction', mode: 'read',
    description: 'Everything about one transaction: the full bank description, how it got its category (a person, a rule or the built-in guess), split lines, the statement it came from and how many other transactions share its payee. Call this when the user asks about one specific transaction or before splitting or editing it.',
    schema: obj({ id: ref('Transaction id.') }, ['id']),
    label: () => 'Looked at a transaction',
    run: async (c, i) => txnDetail(await c.api('GET', `/transactions/${seg(i.id)}`)),
  },
  {
    name: 'list_categories', mode: 'read',
    description: 'All categories with their ids, type (which report section they belong to), parent category, description, and how many transactions and how much money each holds, optionally within a date range. Call this when you need category ids you do not already have, or when the user asks which categories exist or are unused.',
    schema: obj({ from: date('Count activity from this day.'), to: date('Count activity up to this day.') }),
    label: () => 'Read the categories',
    run: async (c, i) => {
      const r = await c.api('GET', '/categories', { query: { from: i.from, to: i.to } });
      const byId = new Map(r.categories.map((x) => [x.id, x]));
      return {
        categories: r.categories.filter((x) => !x.system).map((x) => ({ id: x.id, name: fullCategory(x.name, byId.get(x.parent_id)?.name), type: x.type, ...(x.parent_id ? { parent_id: x.parent_id } : {}), ...(x.description ? { description: x.description } : {}), transactions: x.count, total: usd(x.total) })),
        uncategorized: { transactions: r.uncategorized.n, total: usd(r.uncategorized.s) },
        types: r.types,
        note: 'Totals are signed the way the bank saw the money: positive came in, negative went out. So expense categories normally show negative totals.',
      };
    },
  },
  {
    name: 'list_accounts', mode: 'read',
    description: 'The bank, card, cash and loan accounts in these books with their ids, current balance, opening balance and number of transactions. Call this for questions about accounts or balances, or before adding a transaction or journal entry.',
    schema: obj({}),
    label: () => 'Read the accounts',
    run: async (c) => (await c.api('GET', '/accounts')).map((a) => ({ id: a.id, name: acct(a.name, a.last4), type: a.type, institution: a.institution || undefined, balance: usd(a.balance), transactions: a.txnCount, last_transaction: a.lastDate, opening_balance: usd(a.opening_balance), opening_date: a.opening_date, opening_balance_entered_by_hand: !!a.opening_manual })),
  },
  {
    name: 'list_rules', mode: 'read',
    description: 'The rules that categorize transactions automatically, in the order they are tried (highest priority first), with how many transactions each one currently decides. Call this before adding, changing or deleting a rule, or to explain why something got its category.',
    schema: obj({}),
    label: () => 'Read the rules',
    run: async (c) => (await c.api('GET', '/rules')).map((r) => ({ id: r.id, when: `${r.field} ${r.op} "${r.pattern}"`, direction: r.direction, category_id: r.category_id, category: r.category_name, sends_to_review: !!r.needs_review, priority: r.priority, note: r.note || undefined, transactions_decided: r.hits })),
  },
  {
    name: 'list_payees', mode: 'read',
    description: 'Totals per payee: how much was received from and paid to each one, how many transactions, the usual category and the first and last dates. Call this for "who did we pay the most", vendor or customer totals, 1099 questions (use min_paid 600), or to find payee names that should be merged.',
    schema: obj({ from: date('First day to include.'), to: date('Last day to include.'), search: str('Only payees whose name contains this text.'), min_paid: num('Only payees paid at least this many dollars in the period.'), limit: int('How many to list, 1 to 300. Default 60, largest first.'), offset: int('Skip this many, to continue a long list.') }),
    label: (i, r) => (r ? `Read ${plural(r.payees.length, 'payee')}` : 'Read the payees'),
    run: async (c, i) => {
      let rows = await c.api('GET', '/payees', { query: { from: i.from, to: i.to } });
      if (i.search) { const s = i.search.toLowerCase(); rows = rows.filter((r) => r.payee.toLowerCase().includes(s)); }
      if (i.min_paid) rows = rows.filter((r) => r.paid >= Math.round(i.min_paid * 100));
      const limit = clamp(i.limit, 1, 300, 60); const offset = clamp(i.offset, 0, 1e7, 0);
      const left = rows.length - offset - limit;
      return { matching: rows.length, ...(left > 0 ? { not_listed: left, how_to_see_more: `Call again with offset ${offset + limit}.` } : {}), payees: rows.slice(offset, offset + limit).map((r) => ({ payee: r.payee, transactions: r.n, received: usd(r.received), paid: usd(r.paid), usual_category: r.category || null, first: r.first, last: r.last, ...(r.review ? { need_review: r.review } : {}) })) };
    },
  },
  {
    name: 'get_review_queue', mode: 'read',
    description: 'The transactions waiting for a human answer, grouped the way a person would answer them: by payee, direction and suggested category, with the reason each group was flagged and the transaction ids. Call this when the user asks what needs review, or asks you to work through the review queue.',
    schema: obj({ limit: int('How many groups to return, largest first. 1 to 100. Default 40.') }),
    label: (i, r) => (r ? `Read the review queue (${plural(r.transactions_waiting, 'transaction')})` : 'Read the review queue'),
    run: async (c, i) => {
      const groups = await c.api('GET', '/review');
      const limit = clamp(i.limit, 1, 100, 40);
      return {
        transactions_waiting: groups.reduce((s, g) => s + g.count, 0), groups: groups.length,
        listed: groups.slice(0, limit).map((g) => ({ payee: g.payee, direction: g.dir, transactions: g.count, total: usd(g.total), from: g.first, to: g.last, suggested_category_id: g.category_id, suggested_category: g.category_id ? catName(c.bid, g.category_id) : null, why_flagged: g.why, transaction_ids: g.items.map((x) => x.id), example: clip(g.items[0]?.description, 140) })),
      };
    },
  },
  {
    name: 'list_documents', mode: 'read',
    description: 'The bank statements that were imported: file name, account, period, beginning and ending balance, how many transactions, whether the statement matched the bank to the cent, and any gap before it. Call this for questions about which statements are in the books, missing months or import problems.',
    schema: obj({}),
    label: () => 'Read the list of statements',
    run: async (c) => (await c.api('GET', '/documents')).map((s) => ({ id: s.id, file: s.filename, account: acct(s.account_name || 'Unknown account', s.account_last4), period: s.period_start ? `${s.period_start} to ${s.period_end}` : 'unknown', beginning_balance: usd(s.beginning_balance), ending_balance: usd(s.ending_balance), transactions: s.txn_count, duplicates_skipped: s.duplicates_skipped || undefined, checked_against_bank: s.reconciled === 1 ? 'matches to the cent' : s.reconciled === 0 ? 'DOES NOT MATCH' : 'could not be checked', ...(s.reconciled === 0 ? { failed_checks: s.checks.filter((k) => k.ok === false).map((k) => `${k.name}: ${k.detail}`) } : {}), ...(s.gap ? { gap: s.gap } : {}) })),
  },
  {
    name: 'list_journal_entries', mode: 'read',
    description: 'The manual journal entries (adjustments that never passed through the bank) with their lines. Call this when the user asks about adjustments, depreciation, or before deleting an entry.',
    schema: obj({}),
    label: () => 'Read the journal entries',
    run: async (c) => (await c.api('GET', '/journal')).map((e) => ({ id: e.id, date: e.date, memo: e.memo || undefined, lines: e.lines.map((l) => ({ [l.kind === 'account' ? 'account' : 'category']: l.name, ...(l.debit ? { debit: usd(l.debit) } : {}), ...(l.credit ? { credit: usd(l.credit) } : {}) })) })),
  },
  {
    name: 'get_activity', mode: 'read',
    description: 'The most recent changes made to the books (imports, category changes, rules, deletions) and whether a person or the assistant made them. Call this when the user asks what changed, who changed something, or what you did earlier.',
    schema: obj({ limit: int('How many entries, newest first. 1 to 200. Default 40.') }),
    label: () => 'Read the activity log',
    run: async (c, i) => (await c.api('GET', '/activity', { query: { limit: clamp(i.limit, 1, 200, 40) } })).rows.map((a) => ({ when_utc: a.at, what: a.summary, by: a.actor === 'assistant' ? 'assistant' : 'person' })),
  },

  // ----- Transactions -----
  {
    name: 'categorize_transactions', mode: 'write',
    description: 'Set the category of one or many transactions, or clear it (category_id null). Use transaction_ids for specific transactions or all_matching to change everything with something in common, for example every transaction of one payee. Setting a category also marks the transactions as reviewed. With remember true, a rule is created for each payee involved so future statements categorize it the same way: use it when the user says "always", or when a payee clearly always belongs in that category. Split transactions are left untouched.',
    schema: obj({
      transaction_ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Ids from search_transactions or get_review_queue.' },
      all_matching: MATCH,
      category_id: { type: ['integer', 'null'], minimum: 1, description: 'The category to set. null removes the category and sends the transactions back to review.' },
      remember: bool('true = also create a rule for each payee involved. Default false.'),
    }, ['category_id']),
    confirm: async (c, i) => {
      const ids = await targetIds(c, i);
      return ids.length > BULK_ASK ? { title: `Change the category of ${ids.length} transactions?`, detail: `They will be set to ${catName(c.bid, i.category_id)}.` } : null;
    },
    label: (i, r) => (r ? `${r.category === 'Uncategorized' ? 'Cleared the category of' : 'Categorized'} ${plural(r.updated, 'transaction')}${r.category === 'Uncategorized' ? '' : ` as ${r.category}`}` : 'Categorize transactions'),
    run: async (c, i) => {
      const ids = await targetIds(c, i);
      const position = new Map(ids.map((id, k) => [id, k]));
      const rows = rowsById(c.bid, ids, 'id, payee, date').sort((a, b) => position.get(a.id) - position.get(b.id));
      if (!rows.length) throw new ToolError('None of those transactions exist in this business.');
      // All or nothing: a closed period is checked for the whole set before any of it changes.
      const closed = c.business.closed_through;
      const locked = closed ? rows.filter((r) => r.date <= closed) : [];
      if (locked.length) throw new ToolError(`${plural(locked.length, 'of these transactions is', 'of these transactions are')} dated on or before ${closed}, and the books are closed through that day. Nothing was changed. Leave ${locked.length === 1 ? 'it' : 'them'} out, or reopen the books if the user asks for that.`);
      let updated = 0; let skipped = 0; let also = 0; const remembered = [];
      const send = async (part, remember) => {
        const r = await c.api('POST', '/transactions/bulk', { body: { ids: part.map((x) => x.id), category_id: i.category_id, remember } });
        updated += r.updated; skipped += r.skipped; also += r.alsoChanged || 0;
        if (r.rule) remembered.push(part[0].payee);
      };
      let stopped = null;
      if (i.remember && i.category_id != null) {
        // One rule per payee, so one request per payee. If one of them is refused part-way
        // (a closed period, say), the earlier ones stand: the result has to say so.
        const groups = new Map();
        for (const r of rows) { const k = r.payee.toLowerCase(); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
        for (const part of groups.values()) {
          try { await send(part, true); }
          catch (e) { if (!updated && !remembered.length) throw e; stopped = { at_payee: part[0].payee, because: e.message, transactions_not_changed: rows.length - updated - skipped }; break; }
        }
      } else await send(rows, false);
      return {
        updated, category: catName(c.bid, i.category_id),
        ...(stopped ? { stopped_part_way: stopped, note: 'Some transactions were changed before the problem and stay changed.' } : {}),
        ...(skipped ? { split_transactions_left_alone: skipped } : {}),
        ...(ids.length > rows.length ? { ids_not_found: ids.length - rows.length } : {}),
        ...(remembered.length ? { rules_now_remember: remembered, other_transactions_those_rules_changed: also } : {}),
        still_need_review: reviewCount(c.bid),
      };
    },
  },
  {
    name: 'set_review_status', mode: 'write',
    description: 'Mark transactions as reviewed ("this category is right") without changing their category, or flag them for review again. Marking as reviewed also protects the category from being changed by rules later. Only confirm categories you have actually checked or the user has approved.',
    schema: obj({
      transaction_ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Ids from search_transactions or get_review_queue.' },
      all_matching: MATCH,
      needs_review: bool('false = reviewed, the category is right. true = flag for review.'),
    }, ['needs_review']),
    confirm: async (c, i) => {
      const ids = await targetIds(c, i);
      return ids.length > BULK_ASK ? { title: `${i.needs_review ? 'Flag' : 'Mark'} ${ids.length} transactions ${i.needs_review ? 'for review' : 'as reviewed'}?`, detail: i.needs_review ? 'They go back to the Review page.' : 'Their current categories are kept as the final answer.' } : null;
    },
    label: (i, r) => (r ? `${i.needs_review ? 'Flagged' : 'Marked'} ${plural(r.updated, 'transaction')} ${i.needs_review ? 'for review' : 'as reviewed'}` : 'Update review status'),
    run: async (c, i) => {
      const ids = await targetIds(c, i);
      const r = await c.api('POST', '/transactions/bulk', { body: { ids, needs_review: i.needs_review } });
      return { updated: r.updated, still_need_review: reviewCount(c.bid) };
    },
  },
  {
    name: 'update_transaction', mode: 'write',
    description: 'Change details of one transaction: its payee name (this transaction only; use rename_payee to rename a payee everywhere) or its note. For transactions that were added by hand you can also change the date, the amount or the account. Imported transactions keep the date and amount the bank reported.',
    schema: obj({
      id: ref('Transaction id.'),
      payee: str('New payee name for this transaction.'),
      note: str('Note for the accountant. An empty string clears it.'),
      date: date('New date (hand-added transactions only).'),
      amount: num('New amount in dollars, positive for money in and negative for money out (hand-added transactions only).'),
      account_id: ref('Move it to this account (hand-added transactions only).'),
    }, ['id']),
    label: () => 'Updated a transaction',
    run: async (c, i) => {
      const { id, ...body } = i;
      if (!Object.keys(body).length) throw new ToolError('Say what to change: payee, note, date, amount or account_id.');
      const before = get('SELECT manual FROM transactions WHERE id=? AND business_id=?', id, c.bid);
      if (before && !before.manual && ('date' in body || 'amount' in body || 'account_id' in body)) throw new ToolError('This transaction came from a bank statement, so its date, amount and account cannot be changed. Only transactions added by hand can.');
      return txnDetail(await c.api('PATCH', `/transactions/${seg(id)}`, { body }));
    },
  },
  {
    name: 'split_transaction', mode: 'write',
    description: 'Divide one transaction between two or more categories, for example a loan payment into principal and interest. The line amounts must add up exactly to the transaction amount and carry its sign (negative for money out). Passing an empty lines list removes an existing split.',
    schema: obj({
      id: ref('Transaction id.'),
      lines: { type: 'array', description: 'Two or more lines, or an empty list to remove the split.', items: obj({ category_id: ref('Category for this part.'), amount: num('Dollars, same sign as the transaction.'), note: str('Optional note for this part.') }, ['category_id', 'amount']) },
    }, ['id', 'lines']),
    label: (i) => (i.lines.length ? `Split a transaction into ${i.lines.length} categories` : 'Removed a split'),
    run: async (c, i) => txnDetail(await c.api('PUT', `/transactions/${seg(i.id)}/splits`, { body: { splits: i.lines } })),
  },
  {
    name: 'add_transaction', mode: 'write',
    description: 'Add a transaction by hand to an account, for money that moved but is not on any imported statement (cash sales, a payment from an account that is not imported). Do not use it for transactions that will arrive on a bank statement later: that would count them twice.',
    schema: obj({
      account_id: ref('The account it belongs to.'),
      date: date('When it happened.'),
      amount: num('Dollars: positive for money in, negative for money out.'),
      payee: str('Who paid or was paid.'),
      description: str('Optional longer description.'),
      category_id: ref('Optional category. Without it the rules decide.'),
      note: str('Optional note for the accountant.'),
    }, ['account_id', 'date', 'amount', 'payee']),
    label: (i) => `Added a transaction: ${clip(i.payee, 40)} ${money(Math.round(i.amount * 100))}`,
    run: async (c, i) => txnDetail(await c.api('POST', '/transactions', { body: i })),
  },
  {
    name: 'delete_transaction', mode: 'write',
    description: 'Delete a transaction that was added by hand. Imported transactions cannot be deleted one by one: the statement they came from has to be deleted instead (delete_document).',
    schema: obj({ id: ref('Transaction id.') }, ['id']),
    confirm: (c, i) => {
      const t = get('SELECT payee, amount, date, manual FROM transactions WHERE id=? AND business_id=?', i.id, c.bid);
      return t && t.manual ? { title: 'Delete this transaction?', detail: `${t.payee}, ${money(t.amount)}, on ${t.date}.`, danger: true } : null;
    },
    label: () => 'Deleted a transaction',
    run: async (c, i) => { await c.api('DELETE', `/transactions/${seg(i.id)}`); return { deleted: true }; },
  },

  // ----- Categories -----
  {
    name: 'create_category', mode: 'write',
    description: 'Add a category. Give either a type for a top-level category or a parent_id to make it a subcategory (it then takes the type of its parent). The type decides the report section: income, cogs, expense, other_income and other_expense appear on the Profit & Loss; asset, liability and equity on the Balance Sheet.',
    schema: obj({
      name: str('Category name.'),
      type: pick(['income', 'cogs', 'expense', 'other_income', 'other_expense', 'asset', 'liability', 'equity'], 'Required for a top-level category.'),
      parent_id: ref('Id of a top-level category to put it under.'),
      description: str('Optional: what belongs here.'),
    }, ['name']),
    label: (i) => `Added the category ${clip(i.name, 40)}`,
    run: async (c, i) => { const r = await c.api('POST', '/categories', { body: i }); return { id: r.id, name: catName(c.bid, r.id), type: r.type }; },
  },
  {
    name: 'update_category', mode: 'write',
    description: 'Rename a category or change its description. Every transaction and report line follows the new name. The type of a category cannot be changed: create a new one and move the transactions instead.',
    schema: obj({ id: ref('Category id.'), name: str('New name.'), description: str('New description.') }, ['id']),
    label: (i) => (i.name ? `Renamed a category to ${clip(i.name, 40)}` : 'Updated a category'),
    run: async (c, i) => { const { id, ...body } = i; if (!Object.keys(body).length) throw new ToolError('Give a new name or description.'); await c.api('PATCH', `/categories/${seg(id)}`, { body }); return { id, name: catName(c.bid, id) }; },
  },
  {
    name: 'delete_category', mode: 'write',
    description: 'Delete a category. Its transactions become uncategorized and go back to review, and rules that point to it are deleted. To keep the transactions categorized, move them to another category first with categorize_transactions. Categories with subcategories, or used by journal entries, cannot be deleted.',
    schema: obj({ id: ref('Category id.') }, ['id']),
    confirm: (c, i) => {
      const cat = get('SELECT id, name FROM categories WHERE id=? AND business_id=?', i.id, c.bid);
      if (!cat) return null;
      const used = get('SELECT COUNT(*) n FROM ledger WHERE category_id=?', cat.id).n; const rules = get('SELECT COUNT(*) n FROM rules WHERE category_id=?', cat.id).n;
      return { title: `Delete the category “${cat.name}”?`, detail: used || rules ? `${plural(used, 'transaction')} will become uncategorized and ${plural(rules, 'rule')} will be deleted.` : 'Nothing uses it.', danger: true };
    },
    label: () => 'Deleted a category',
    run: async (c, i) => { const name = catName(c.bid, i.id); await c.api('DELETE', `/categories/${seg(i.id)}`, { query: { force: 1 } }); return { deleted: name, uncategorized_now: get('SELECT COUNT(DISTINCT txn_id) n FROM ledger WHERE business_id=? AND category_id IS NULL', c.bid).n }; },
  },

  // ----- Rules and payees -----
  {
    name: 'create_rule', mode: 'write',
    description: 'Add a rule that categorizes matching transactions automatically, now and on future statements. It is applied immediately to every transaction that was not categorized by hand. Prefer categorize_transactions with remember true when the rule is simply "this exact payee goes to this category".',
    schema: obj({
      field: pick(['payee', 'description', 'method'], 'What to look at. payee = cleaned-up name, description = the raw bank text, method = Card, ACH, Zelle, Transfer, Fee…'),
      op: pick(['contains', 'equals', 'starts', 'regex'], 'How to compare. Letter case never matters.'),
      pattern: str('The text to match.'),
      category_id: ref('Category to assign.'),
      direction: pick(['any', 'in', 'out'], 'Only money in, only money out, or both. Default any.'),
      needs_review: bool('true = still send matches to review for a person to confirm. Default false.'),
      priority: int('Higher wins when several rules match. Default 50; remembered payees use 100.'),
      note: str('Optional: why this rule exists.'),
    }, ['field', 'op', 'pattern', 'category_id']),
    label: (i, r) => `Added a rule for “${clip(i.pattern, 30)}”${r ? ` (${plural(r.transactions_recategorized, 'transaction')} updated)` : ''}`,
    run: async (c, i) => { const r = await c.api('POST', '/rules', { body: i }); return { id: r.id, transactions_recategorized: r.changed, still_need_review: reviewCount(c.bid) }; },
  },
  {
    name: 'update_rule', mode: 'write',
    description: 'Change an existing rule. Only the fields you give are changed. Rules are re-applied right away to every transaction that was not categorized by hand.',
    schema: obj({
      id: ref('Rule id from list_rules.'),
      field: pick(['payee', 'description', 'method'], 'What to look at.'),
      op: pick(['contains', 'equals', 'starts', 'regex'], 'How to compare.'),
      pattern: str('The text to match.'),
      category_id: ref('Category to assign.'),
      direction: pick(['any', 'in', 'out'], 'Only money in, only money out, or both.'),
      needs_review: bool('true = send matches to review.'),
      priority: int('Higher wins.'),
      note: str('Why this rule exists.'),
    }, ['id']),
    label: (i, r) => `Changed a rule${r ? ` (${plural(r.transactions_recategorized, 'transaction')} updated)` : ''}`,
    run: async (c, i) => { const { id, ...body } = i; if (!Object.keys(body).length) throw new ToolError('Say what to change.'); const r = await c.api('PATCH', `/rules/${seg(id)}`, { body }); return { id: r.id, transactions_recategorized: r.changed, still_need_review: reviewCount(c.bid) }; },
  },
  {
    name: 'delete_rule', mode: 'write',
    description: 'Delete a rule. Transactions it had categorized (and that nobody confirmed by hand) are categorized again by the remaining rules, so some may lose their category.',
    schema: obj({ id: ref('Rule id from list_rules.') }, ['id']),
    confirm: (c, i) => {
      const r = get('SELECT r.*, c.name category FROM rules r LEFT JOIN categories c ON c.id=r.category_id WHERE r.id=? AND r.business_id=?', i.id, c.bid);
      if (!r) return null;
      const hits = get("SELECT COUNT(*) n FROM transactions WHERE rule_id=? AND cat_source='rule'", r.id).n;
      return { title: 'Delete this rule?', detail: `${r.field} ${r.op} “${r.pattern}” → ${r.category || 'no category'}. ${hits ? `${plural(hits, 'transaction')} it decided will be categorized again by the other rules.` : 'No transaction depends on it right now.'}`, danger: true };
    },
    label: (i, r) => `Deleted a rule${r ? ` (${plural(r.transactions_recategorized, 'transaction')} updated)` : ''}`,
    run: async (c, i) => { const r = await c.api('DELETE', `/rules/${seg(i.id)}`); return { deleted: true, transactions_recategorized: r.changed, still_need_review: reviewCount(c.bid) }; },
  },
  {
    name: 'apply_rules', mode: 'write',
    description: 'Run all rules again over every transaction that was not categorized by hand. Normally unnecessary, because adding or changing a rule already does this.',
    schema: obj({}),
    label: (i, r) => `Re-applied the rules${r ? ` (${plural(r.transactions_recategorized, 'transaction')} updated)` : ''}`,
    run: async (c) => { const r = await c.api('POST', '/rules/apply'); return { transactions_recategorized: r.changed, still_need_review: reviewCount(c.bid) }; },
  },
  {
    name: 'rename_payee', mode: 'write',
    description: 'Rename a payee everywhere it appears, or merge it into another payee by renaming it to that payee\'s exact name. Future statements use the new name too. Use this to clean up names ("AMZN Mktp US" to "Amazon") and to merge spellings of the same company.',
    schema: obj({ from: str('Current payee name, exactly as it appears in the books.'), to: str('New name.') }, ['from', 'to']),
    label: (i, r) => `Renamed “${clip(i.from, 30)}” to “${clip(i.to, 30)}”${r ? ` (${plural(r.transactions_renamed, 'transaction')})` : ''}`,
    run: async (c, i) => { const r = await c.api('POST', '/payees/rename', { body: i }); return { transactions_renamed: r.renamed, now_called: i.to }; },
  },

  // ----- Accounts -----
  {
    name: 'create_account', mode: 'write',
    description: 'Add an account to the books: a bank account, credit card, cash or loan. Statements uploaded later for the same account are matched to it by its last four digits. Uploading a statement normally creates the account by itself, so only add one by hand when the user asks or when there will be no statement.',
    schema: obj({
      name: str('Account name, for example "Chase Business Checking".'),
      type: pick(['checking', 'savings', 'credit_card', 'cash', 'loan'], 'Credit cards and loans are liabilities.'),
      institution: str('Bank name.'),
      last4: str('Last four digits of the account number.'),
      opening_balance: num('Balance in dollars at the start of opening_date. For cards and loans, an amount owed is negative.'),
      opening_date: date('The day the opening balance refers to.'),
    }, ['name', 'type']),
    label: (i) => `Added the account ${clip(i.name, 40)}`,
    run: async (c, i) => { const a = await c.api('POST', '/accounts', { body: i }); return { id: a.id, name: acct(a.name, a.last4), type: a.type, balance: usd(a.balance) }; },
  },
  {
    name: 'update_account', mode: 'write',
    description: 'Rename an account, change its type, bank or last four digits, or set its opening balance by hand. Passing opening_balance null goes back to the opening balance taken from the earliest statement.',
    schema: obj({
      id: ref('Account id.'),
      name: str('New name.'),
      type: pick(['checking', 'savings', 'credit_card', 'cash', 'loan'], 'New type.'),
      institution: str('Bank name.'),
      last4: str('Last four digits.'),
      opening_balance: { type: ['number', 'null'], description: 'Opening balance in dollars, or null to take it from the earliest statement again.' },
      opening_date: date('The day the opening balance refers to.'),
    }, ['id']),
    label: () => 'Updated an account',
    run: async (c, i) => { const { id, ...body } = i; if (!Object.keys(body).length) throw new ToolError('Say what to change.'); const a = await c.api('PATCH', `/accounts/${seg(id)}`, { body }); return { id: a.id, name: acct(a.name, a.last4), type: a.type, balance: usd(a.balance), opening_balance: usd(a.opening_balance), opening_date: a.opening_date }; },
  },
  {
    name: 'delete_account', mode: 'write', lasting: true,
    description: 'Delete an account together with all of its transactions and imported statements. The original statement files are removed from this computer. Only use this when the user clearly asks to remove an account from the books.',
    schema: obj({ id: ref('Account id.') }, ['id']),
    confirm: (c, i) => {
      const a = get('SELECT * FROM accounts WHERE id=? AND business_id=?', i.id, c.bid);
      if (!a) return null;
      const n = get('SELECT COUNT(*) n FROM transactions WHERE account_id=?', a.id).n; const s = get('SELECT COUNT(*) n FROM statements WHERE account_id=?', a.id).n;
      return { title: `Delete the account “${acct(a.name, a.last4)}”?`, detail: `${plural(n, 'transaction')} and ${plural(s, 'statement')} will be deleted with it. The Undo button cannot bring back the statement files; a backup of the books is kept in Settings.`, danger: true };
    },
    label: () => 'Deleted an account',
    run: async (c, i) => { await c.api('DELETE', `/accounts/${seg(i.id)}`); return { deleted: true }; },
  },

  // ----- Journal, closing, documents, business -----
  {
    name: 'add_journal_entry', mode: 'write',
    description: 'Record an adjustment that never passed through the bank, such as depreciation, an accrual or a correction between categories. Each line debits or credits a category or a bank account, and total debits must equal total credits. For a category: a debit increases an expense or an asset and reduces income, a liability or equity; a credit does the opposite. For a bank account: a debit adds money, a credit takes it out.',
    schema: obj({
      date: date('Date of the entry.'),
      memo: str('What the entry is for.'),
      lines: { type: 'array', description: 'At least two lines. Each line has a debit or a credit, not both.', items: obj({ kind: pick(['category', 'account'], 'What ref_id points to.'), ref_id: ref('Category id or account id.'), debit: num('Dollars, or omit.'), credit: num('Dollars, or omit.') }, ['kind', 'ref_id']) },
    }, ['date', 'lines']),
    label: (i) => `Added a journal entry dated ${i.date}`,
    run: async (c, i) => {
      for (const [k, l] of i.lines.entries()) {
        const d = l.debit || 0; const cr = l.credit || 0;
        if (d < 0 || cr < 0) throw new ToolError(`Line ${k + 1}: amounts cannot be negative. To reverse a line, put the amount on the other side (debit instead of credit).`);
        if ((d > 0) === (cr > 0)) throw new ToolError(`Line ${k + 1} needs an amount in debit or in credit, and not in both.`);
      }
      const r = await c.api('POST', '/journal', { body: { date: i.date, memo: i.memo, lines: i.lines.map((l) => ({ kind: l.kind, ref_id: l.ref_id, debit: l.debit || 0, credit: l.credit || 0 })) } });
      const saved = (await c.api('GET', '/journal')).find((e) => e.id === r.id);
      return { id: r.id, date: i.date, lines: (saved?.lines || []).map((l) => ({ [l.kind === 'account' ? 'account' : 'category']: l.name, ...(l.debit ? { debit: usd(l.debit) } : {}), ...(l.credit ? { credit: usd(l.credit) } : {}) })) };
    },
  },
  {
    name: 'delete_journal_entry', mode: 'write',
    description: 'Delete a manual journal entry, for example an adjustment that was entered by mistake or twice. Get its id from list_journal_entries first.',
    schema: obj({ id: ref('Journal entry id from list_journal_entries.') }, ['id']),
    confirm: (c, i) => {
      const e = get('SELECT * FROM journal_entries WHERE id=? AND business_id=?', i.id, c.bid);
      if (!e) return null;
      const total = get('SELECT COALESCE(SUM(debit),0) d FROM journal_lines WHERE entry_id=?', e.id).d;
      return { title: 'Delete this journal entry?', detail: `${e.date}, ${money(total)}${e.memo ? `: ${e.memo}` : ''}.`, danger: true };
    },
    label: () => 'Deleted a journal entry',
    run: async (c, i) => { await c.api('DELETE', `/journal/${seg(i.id)}`); return { deleted: true }; },
  },
  {
    name: 'set_closing_date', mode: 'write',
    description: 'Close the books through a date, which locks every transaction on or before it against changes (do this after a period has been reported or filed), or reopen them with null. Only call this when the user asks to close or reopen the books.',
    schema: obj({ closed_through: { type: ['string', 'null'], format: 'date', description: 'Last locked day (YYYY-MM-DD), or null to reopen the books.' } }, ['closed_through']),
    confirm: (c, i) => (i.closed_through
      ? { title: `Close the books through ${i.closed_through}?`, detail: 'Transactions on or before that day can no longer be changed until the books are reopened.' }
      : { title: 'Reopen the books?', detail: c.business.closed_through ? `Transactions up to ${c.business.closed_through} become editable again.` : 'They are not closed right now.' }),
    label: (i) => (i.closed_through ? `Closed the books through ${i.closed_through}` : 'Reopened the books'),
    run: async (c, i) => { const b = await c.api('PATCH', `/api/businesses/${c.bid}`, { body: { closed_through: i.closed_through }, absolute: true }); return { books_closed_through: b.closed_through || null }; },
  },
  {
    name: 'delete_document', mode: 'write', lasting: true,
    description: 'Delete an imported statement together with every transaction that came from it. The original file is removed from this computer. Use this when a statement was uploaded by mistake, to the wrong business, or needs to be imported again.',
    schema: obj({ id: ref('Statement id from list_documents.') }, ['id']),
    confirm: (c, i) => {
      const s = get('SELECT * FROM statements WHERE id=? AND business_id=?', i.id, c.bid);
      return s ? { title: `Delete the statement “${clip(s.filename, 60)}”?`, detail: `Its ${plural(s.txn_count, 'transaction')} will be deleted too, including any categories and notes on them. The Undo button cannot bring back the file; a backup of the books is kept in Settings.`, danger: true } : null;
    },
    label: () => 'Deleted a statement',
    run: async (c, i) => { await c.api('DELETE', `/documents/${seg(i.id)}`); return { deleted: true }; },
  },
  {
    name: 'update_business', mode: 'write',
    description: 'Change the name or the entity type of this business (for example "S corporation", "LLC", "Sole proprietorship"). Call this only when the user asks.',
    schema: obj({ name: str('New legal name.'), entity_type: str('Entity type.') }),
    label: () => 'Updated the business details',
    run: async (c, i) => { if (!('name' in i) && !('entity_type' in i)) throw new ToolError('Give a name or an entity type.'); const b = await c.api('PATCH', `/api/businesses/${c.bid}`, { body: i, absolute: true }); return { name: b.name, entity_type: b.entity_type }; },
  },
  {
    name: 'create_backup', mode: 'write', quiet: true,
    description: 'Save a backup of all the books right now. The app already makes one automatically before you change anything, so call this only when the user asks for a backup.',
    schema: obj({}),
    label: () => 'Saved a backup',
    run: async (c) => { const b = await c.api('POST', '/api/backups', { absolute: true }); return { saved: true, created_at: b.createdAt }; },
  },

  // ----- The screen -----
  {
    name: 'show_in_app', mode: 'ui',
    description: 'Open a page of the app next to the chat so the user sees what you are talking about: a report for a period, the transactions that match a filter, one transaction, the review queue. Call this whenever the user asks to see, show, open or go to something, and after finding a set of transactions the user will want to look through. It changes nothing in the books.',
    schema: obj({
      page: pick(PAGES, 'home = Overview, pnl = Profit & Loss, balance = Balance Sheet, insights = cash flow charts.'),
      search: str('Transactions page: text to search for.'),
      payee: str('Transactions page: exact payee name.'),
      category_id: ref('Transactions page: only this category.'),
      uncategorized: bool('Transactions page: only transactions with no category.'),
      account_id: ref('Transactions page: only this account.'),
      direction: pick(['in', 'out'], 'Transactions page: money in or money out.'),
      needs_review: bool('Transactions page: only those flagged for review.'),
      transaction_id: ref('Transactions page: open this transaction in the side panel.'),
      from: date('Transactions, reports and payees: first day.'),
      to: date('Transactions, reports and payees: last day (the "as of" day for the Balance Sheet).'),
      group: pick(['month', 'quarter', 'year', 'total'], 'Reports: how to split the columns.'),
    }, ['page']),
    label: (i) => `Opened ${PAGE_NAMES[i.page] || i.page}`,
    run: async (c, i) => { const link = pageLink(c.bid, i); c.emit('navigate', { href: link }); return { opened: PAGE_NAMES[i.page] }; },
  },
];

export const TOOL = new Map(TOOLS.map((t) => [t.name, t]));

/** The tool list exactly as Claude receives it. It must stay identical from one request to the next. */
export const API_TOOLS = TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema, eager_input_streaming: true }));

// --------------------------------------------------------------------------
// Checking what the model sent before anything runs
// --------------------------------------------------------------------------
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);

/**
 * Models sometimes send null for a field they mean to leave out. Those are dropped (unless the
 * field accepts null or is required), so a tool sees "not given" in one form only. The copy is
 * built from the object's own entries, so nothing can arrive through its prototype.
 */
export function withoutNulls(schema, value) {
  if (Array.isArray(value)) return schema.items ? value.map((v) => withoutNulls(schema.items, v)) : value;
  if (!value || typeof value !== 'object') return value;
  const props = schema.properties || {}; const required = schema.required || [];
  const droppable = (k, v) => v === null && own(props, k) && !required.includes(k) && ![].concat(props[k].type || []).includes('null');
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => !droppable(k, v)).map(([k, v]) => [k, own(props, k) ? withoutNulls(props[k], v) : v]));
}

/**
 * Returns null when `value` fits `schema`, otherwise a sentence saying what is wrong.
 * Only an object's own fields count, each must be declared by the schema, and the object must
 * be a plain one: a field that could come from a prototype is a field nobody checked.
 */
export function checkInput(schema, value, path = 'input') {
  const types = schema.type ? [].concat(schema.type) : null;
  const actual = typeOf(value);
  if (types && !types.includes(actual) && !(actual === 'integer' && types.includes('number'))) return `${path} should be ${types.join(' or ')}, not ${actual}.`;
  if (value === null) return null;
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of: ${schema.enum.join(', ')}.`;
  if (actual === 'string') {
    if (schema.format === 'date' && !isDate(value)) return `${path} must be a real date written as YYYY-MM-DD.`;
    if (value.length > 2000) return `${path} is too long.`;
  }
  if (actual === 'integer' || actual === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > 1e12) return `${path} must be an ordinary number.`;
    if (schema.minimum != null && value < schema.minimum) return `${path} must be ${schema.minimum} or more.`;
  }
  if (actual === 'array') {
    if (value.length > MAX_BULK) return `${path} has too many items (${MAX_BULK} at most).`;
    if (schema.items) for (let k = 0; k < value.length; k++) { const e = checkInput(schema.items, value[k], `${path}[${k}]`); if (e) return e; }
  }
  if (actual === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return `${path} is not a plain object.`;
    const props = schema.properties || {};
    for (const k of schema.required || []) if (!own(value, k)) return `${path}.${k} is required.`;
    for (const k of Object.keys(value)) {
      if (!own(props, k)) return `${path}.${k} is not a field of this tool.`;
      const e = checkInput(props[k], value[k], `${path}.${k}`); if (e) return e;
    }
  }
  return null;
}
