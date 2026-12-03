// Accounting edge cases: credit cards, transfers between own accounts, year ends, missing months.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const s = await startServer();
test.after(() => s.stop());

let bid; let cats; const cat = (key) => cats.find((c) => c.key === key);
const sheet = async (asof) => (await s.call(`/b/${bid}/reports/balance-sheet?asof=${asof}`)).data;
const row = (list, name) => list.find((r) => r.name.startsWith(name))?.values[0];
const add = (account_id, date, payee, amount, key) => s.post(`/b/${bid}/transactions`, { account_id, date, payee, amount, category_id: key ? cat(key).id : null });

test('a credit card is a liability, and paying it from checking is a transfer, not an expense', async () => {
  bid = (await s.post('/businesses', { name: 'Edge Cases Inc' })).data.id;
  cats = (await s.call(`/b/${bid}/categories`)).data.categories;
  const checking = (await s.post(`/b/${bid}/accounts`, { name: 'Checking', type: 'checking', last4: '1111', opening_balance: '1,000.00', opening_date: '2025-12-31' })).data;
  const card = (await s.post(`/b/${bid}/accounts`, { name: 'Visa', type: 'credit_card', last4: '2222', opening_balance: -500, opening_date: '2025-12-31' })).data;
  assert.equal(checking.opening_balance, 100000); assert.equal(card.opening_balance, -50000);

  let bs = await sheet('2025-12-31');
  assert.equal(bs.balanced, true);
  assert.equal(bs.assets.total[0], 100000); assert.equal(row(bs.liabilities.rows, 'Visa'), 50000); assert.equal(row(bs.equity.rows, 'Opening Balance Equity'), 50000);
  assert.equal((await sheet('2025-12-30')).assets.total[0], 0, 'nothing exists before the opening date');

  assert.equal((await add(card.id, '2026-01-10', 'Restaurant', -80, 'meals')).status, 200);       // bought on the card
  assert.equal((await add(checking.id, '2026-01-20', 'Card payment', -200, 'transfer')).status, 200); // paid from checking...
  assert.equal((await add(card.id, '2026-01-20', 'Payment received', 200, 'transfer')).status, 200);  // ...received on the card
  bs = await sheet('2026-01-31');
  assert.equal(bs.balanced, true);
  assert.equal(bs.assets.total[0], 80000);
  assert.equal(row(bs.liabilities.rows, 'Visa'), 38000, 'owed: 500 + 80 - 200');
  assert.equal(bs.assets.other.length, 0, 'both sides of the transfer are in the books, so nothing is left in transit');
  const p = (await s.call(`/b/${bid}/reports/pnl?from=2026-01-01&to=2026-01-31&group=total`)).data;
  assert.equal(p.netIncome[0], -8000, 'only the meal is an expense');
  const biz = (await s.call('/businesses')).data.find((b) => b.id === bid);
  assert.equal(biz.balance, 80000 - 38000, 'total balance nets what is owed');
});

test('a transfer with only one side in the books stays visible until someone explains it', async () => {
  const checking = (await s.call(`/b/${bid}/accounts`)).data[0];
  await add(checking.id, '2026-02-03', 'Transfer to somewhere', -300, 'transfer');
  const bs = await sheet('2026-02-28');
  assert.equal(bs.balanced, true);
  assert.equal(row(bs.assets.other, 'Transfers not yet matched'), 30000);
});

test('owner money and loans never touch the profit and loss', async () => {
  const checking = (await s.call(`/b/${bid}/accounts`)).data[0];
  await add(checking.id, '2026-03-01', 'Owner', 5000, 'owner_contrib');
  await add(checking.id, '2026-03-02', 'Bank loan', 10000, 'loans');
  await add(checking.id, '2026-03-15', 'Owner', -1200, 'owner_draw');
  await add(checking.id, '2026-03-20', 'New laptop', -1500, 'computers');
  const p = (await s.call(`/b/${bid}/reports/pnl?from=2026-03-01&to=2026-03-31&group=total`)).data;
  assert.equal(p.netIncome[0], 0);
  const bs = await sheet('2026-03-31');
  assert.equal(bs.balanced, true);
  assert.equal(row(bs.liabilities.rows, 'Loans'), 1000000);
  assert.equal(row(bs.equity.rows, 'Owner Contributions'), 500000);
  assert.equal(row(bs.equity.rows, 'Owner Distributions'), -120000);
  assert.equal(row(bs.assets.other, 'Fixed Assets: Computers'), 150000);
  const cf = (await s.call(`/b/${bid}/reports/cashflow?from=2026-03-01&to=2026-03-31`)).data;
  assert.equal(cf.operating.at(-1), 0); assert.equal(cf.totalCapital.at(-1), 500000 + 1000000 - 120000 - 150000);
});

test('at year end, profit moves to retained earnings and the new year starts at zero', async () => {
  const checking = (await s.call(`/b/${bid}/accounts`)).data[0];
  await add(checking.id, '2026-06-01', 'Customer', 900, 'sales');
  await add(checking.id, '2027-02-01', 'Customer', 400, 'sales');
  const end26 = await sheet('2026-12-31'); const jan27 = await sheet('2027-01-15'); const feb27 = await sheet('2027-02-28');
  for (const b of [end26, jan27, feb27]) assert.equal(b.balanced, true);
  assert.equal(row(end26.equity.rows, 'Net Income'), 90000 - 8000); assert.equal(row(end26.equity.rows, 'Retained Earnings'), 0);
  assert.equal(row(jan27.equity.rows, 'Net Income'), 0); assert.equal(row(jan27.equity.rows, 'Retained Earnings'), 82000);
  assert.equal(row(feb27.equity.rows, 'Net Income'), 40000); assert.equal(row(feb27.equity.rows, 'Retained Earnings'), 82000);
  const q = (await s.call(`/b/${bid}/reports/pnl?from=2026-01-01&to=2027-03-31&group=quarter`)).data;
  assert.deepEqual(q.columns.map((c) => c.key), ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4', '2027-Q1']);
  assert.equal(q.netIncome.slice(0, 5).reduce((a, b) => a + b, 0), q.netIncome[5]);
  const y = (await s.call(`/b/${bid}/reports/pnl?from=2026-01-01&to=2027-03-31&group=year`)).data;
  assert.deepEqual(y.netIncome, [82000, 40000, 122000]);
});

test('a missing month is reported, and so is a balance that does not continue', async () => {
  const b2 = (await s.post('/businesses', { name: 'Gaps LLC' })).data.id;
  const jan = await s.upload(b2, 'jan.csv', 'Date,Description,Amount,Balance\n01/05/2026,DEPOSIT,100.00,100.00\n01/31/2026,MONTHLY SERVICE FEE,-15.00,85.00\n');
  const mar = await s.upload(b2, 'mar.csv', 'Date,Description,Amount,Balance\n03/01/2026,DEPOSIT,50.00,335.00\n03/31/2026,MONTHLY SERVICE FEE,-15.00,320.00\n');
  assert.equal(jan.data.reconciled, true); assert.equal(mar.data.reconciled, true);
  const docs = (await s.call(`/b/${b2}/documents`)).data;
  assert.match(docs.find((d) => d.filename === 'mar.csv').gap, /does not continue/);
  const o = (await s.call(`/b/${b2}/overview`)).data;
  assert.equal(o.gaps, 1);
  const months = Object.fromEntries(o.coverage[0].months.map((m) => [m.ym, m.state]));
  assert.equal(months['2026-01'], 'full', 'the books begin on Jan 5; the days before are not missing');
  assert.equal(months['2026-02'], 'missing'); assert.equal(months['2026-03'], 'full');
  assert.ok(o.coverage[0].missing.includes('Feb 2026'));
});

test('categories: subcategories roll up, duplicates are refused, deleting un-categorizes', async () => {
  const made = await s.post(`/b/${bid}/categories`, { name: 'Client Dinners', parent_id: cat('meals').id });
  assert.equal(made.status, 200); assert.equal(made.data.type, 'expense');
  assert.equal((await s.post(`/b/${bid}/categories`, { name: 'client dinners', parent_id: cat('meals').id })).status, 400);
  assert.equal((await s.post(`/b/${bid}/categories`, { name: 'No type' })).status, 400);
  const card = (await s.call(`/b/${bid}/accounts`)).data[1];
  const t = (await s.post(`/b/${bid}/transactions`, { account_id: card.id, date: '2026-01-12', payee: 'Steakhouse', amount: -120, category_id: made.data.id })).data;
  const p = (await s.call(`/b/${bid}/reports/pnl?from=2026-01-01&to=2026-01-31&group=total`)).data;
  const meals = p.sections.expense.rows.find((r) => r.name === 'Meals');
  assert.equal(meals.values[0], 20000); assert.deepEqual(meals.children.map((c) => [c.name, c.values[0]]), [['Meals (general)', 8000], ['Client Dinners', 12000]]);
  assert.equal((await s.call(`/b/${bid}/transactions?category=${cat('meals').id}`)).data.total, 2, 'a parent filter includes its subcategories');
  assert.equal((await s.call(`/b/${bid}/transactions?exact_category=${cat('meals').id}`)).data.total, 1);
  assert.equal((await s.del(`/b/${bid}/categories/${cat('meals').id}`)).status, 400, 'has a subcategory');
  assert.equal((await s.del(`/b/${bid}/categories/${made.data.id}`)).status, 409, 'in use: needs confirmation');
  assert.equal((await s.del(`/b/${bid}/categories/${made.data.id}?force=1`)).status, 200);
  const after = (await s.call(`/b/${bid}/transactions/${t.id}`)).data;
  assert.equal(after.category_id, null); assert.equal(after.needs_review, 1);
  assert.equal((await s.del(`/b/${bid}/categories/${cat('opening_equity').id}`)).status, 400, 'system category');
  assert.equal((await sheet('2026-12-31')).balanced, true);
});

test('accounts: journal entries protect an account from deletion; deleting removes its transactions', async () => {
  const [checking, card] = (await s.call(`/b/${bid}/accounts`)).data;
  const j = await s.post(`/b/${bid}/journal`, { date: '2026-04-01', memo: 'Bank correction', lines: [{ kind: 'account', ref_id: checking.id, debit: 25 }, { kind: 'category', ref_id: cat('other_income').id, credit: 25 }] });
  assert.equal(j.status, 200);
  assert.equal((await s.call(`/b/${bid}/accounts`)).data[0].balance, checking.balance + 2500, 'the entry moves the bank balance');
  assert.equal((await sheet('2026-12-31')).balanced, true);
  assert.equal((await s.del(`/b/${bid}/accounts/${checking.id}`)).status, 409);
  const before = (await s.call(`/b/${bid}/transactions?limit=500`)).data.total;
  assert.equal((await s.del(`/b/${bid}/accounts/${card.id}`)).status, 200);
  assert.ok((await s.call(`/b/${bid}/transactions?limit=500`)).data.total < before);
  assert.equal((await sheet('2026-12-31')).balanced, true);
});

// ---------------------------------------------------------------------------
// Findings from the independent review: each one is pinned here.
// ---------------------------------------------------------------------------
import { request } from 'node:http';

test('activity dated before the opening balance does not inflate the balance', async () => {
  const b = (await s.post('/businesses', { name: 'Anchored LLC' })).data.id;
  const sales = (await s.call(`/b/${b}/categories`)).data.categories.find((c) => c.key === 'sales').id;
  const acct = (await s.post(`/b/${b}/accounts`, { name: 'Checking', opening_balance: 5000, opening_date: '2026-04-01' })).data;
  await s.post(`/b/${b}/transactions`, { account_id: acct.id, date: '2026-02-10', payee: 'Early customer', amount: 2000, category_id: sales });
  await s.post(`/b/${b}/transactions`, { account_id: acct.id, date: '2026-04-05', payee: 'April customer', amount: 100, category_id: sales });
  assert.equal((await s.call(`/b/${b}/accounts`)).data[0].balance, 510000, 'the bank said 5,000 on April 1, plus April activity');
  const bs = async (asof) => (await s.call(`/b/${b}/reports/balance-sheet?asof=${asof}`)).data;
  const [jan, feb, apr] = [await bs('2026-01-31'), await bs('2026-02-28'), await bs('2026-04-30')];
  for (const x of [jan, feb, apr]) assert.equal(x.balanced, true);
  assert.equal(apr.assets.total[0], 510000);
  assert.equal(feb.assets.total[0], 500000, 'the 3,000 it must have started with, plus the 2,000 received');
  assert.equal(jan.assets.total[0], 0, 'before its first activity the account is not in the books');
  assert.equal(apr.equity.rows.find((r) => r.id === 'opening').values[0], 300000);
  assert.equal((await s.call(`/b/${b}/overview`)).data.cash, 510000);

  // Closing the books also protects opening balances and account types.
  await s.patch(`/businesses/${b}`, { closed_through: '2026-04-30' });
  assert.equal((await s.post(`/b/${b}/accounts`, { name: 'Savings', opening_balance: 900, opening_date: '2026-03-01' })).status, 423);
  assert.equal((await s.post(`/b/${b}/accounts`, { name: 'Savings', opening_balance: 900 })).status, 423, 'no date means from the beginning');
  assert.equal((await s.patch(`/b/${b}/accounts/${acct.id}`, { opening_balance: 5000, opening_date: '2026-06-01' })).status, 423, 'cannot move a closed opening balance out of the period');
  assert.equal((await s.patch(`/b/${b}/accounts/${acct.id}`, { opening_balance: 4000, opening_date: '2026-04-01' })).status, 423);
  assert.equal((await s.patch(`/b/${b}/accounts/${acct.id}`, { opening_balance: '' })).status, 423);
  assert.equal((await s.patch(`/b/${b}/accounts/${acct.id}`, { type: 'credit_card' })).status, 423);
  assert.equal((await s.patch(`/b/${b}/accounts/${acct.id}`, { name: 'Main checking', opening_balance: '5,000.00', opening_date: '2026-04-01' })).status, 200, 'renaming without touching the numbers is fine');
  assert.equal((await s.del(`/b/${b}/accounts/${acct.id}`)).status, 423);
  const later = await s.post(`/b/${b}/accounts`, { name: 'New savings', opening_balance: 900, opening_date: '2026-05-01' });
  assert.equal(later.status, 200);
  assert.equal((await s.del(`/b/${b}/accounts/${later.data.id}`)).status, 200);
  assert.equal((await s.call(`/b/${b}/accounts`)).data[0].balance, 510000, 'nothing moved');
});

test('"looks right" is permanent, and renaming a payee keeps the rules written for it', async () => {
  const b = (await s.post('/businesses', { name: 'Rules LLC' })).data.id;
  const cs = (await s.call(`/b/${b}/categories`)).data.categories; const cogs = cs.find((c) => c.key === 'cogs').id;
  await s.upload(b, 'a.csv', 'Date,Description,Amount\n03/02/2026,ZELLE PAYMENT TO MENA GLOBAL SERVICE CORP 111111111,-1000.00\n03/09/2026,ZELLE PAYMENT TO MENA GLOBAL SERVICE CORP 222222222,-500.00\n');
  const rule = await s.post(`/b/${b}/rules`, { field: 'payee', op: 'contains', pattern: 'mena global', direction: 'out', category_id: cogs, needs_review: true });
  assert.equal(rule.data.changed, 2);
  const list = async () => (await s.call(`/b/${b}/transactions?sort=date&order=asc`)).data.rows;
  let [first, second] = await list();
  assert.equal(first.needs_review, 1); assert.equal(first.cat_source, 'rule');
  await s.patch(`/b/${b}/transactions/${first.id}`, { needs_review: false });
  await s.post(`/b/${b}/transactions/bulk`, { ids: [second.id], needs_review: false });
  await s.post(`/b/${b}/rules/apply`);
  [first, second] = await list();
  for (const t of [first, second]) { assert.equal(t.needs_review, 0, 'stays reviewed after rules run again'); assert.equal(t.category_id, cogs); assert.equal(t.cat_source, 'manual'); }

  await s.upload(b, 'b.csv', 'Date,Description,Amount\n03/16/2026,ZELLE PAYMENT TO MENA GLOBAL SERVICE CORP 333333333,-250.00\n');
  assert.equal((await s.post(`/b/${b}/payees/rename`, { from: 'Mena Global Service Corp', to: 'MGS' })).data.renamed, 3);
  await s.post(`/b/${b}/rules/apply`);
  const third = (await list())[2];
  assert.equal(third.payee, 'MGS'); assert.equal(third.category_id, cogs, 'the "contains mena global" rule still applies to the renamed payee');
  await s.upload(b, 'c.csv', 'Date,Description,Amount\n03/23/2026,ZELLE PAYMENT TO MENA GLOBAL SERVICE CORP 444444444,-125.00\n');
  const fourth = (await list())[3];
  assert.equal(fourth.payee, 'MGS'); assert.equal(fourth.category_id, cogs);
});

test('bulk changes leave splits alone; deleting a category sends its split lines back to review', async () => {
  const b = (await s.post('/businesses', { name: 'Splits LLC' })).data.id;
  const cs = (await s.call(`/b/${b}/categories`)).data.categories; const key = (k) => cs.find((c) => c.key === k).id;
  const acct = (await s.post(`/b/${b}/accounts`, { name: 'Cash', type: 'cash' })).data;
  const made = (await s.post(`/b/${b}/categories`, { name: 'Trade show', type: 'expense' })).data;
  const one = (await s.post(`/b/${b}/transactions`, { account_id: acct.id, date: '2026-05-01', payee: 'Venue', amount: -300 })).data;
  const two = (await s.post(`/b/${b}/transactions`, { account_id: acct.id, date: '2026-05-02', payee: 'Taxi', amount: -40 })).data;
  await s.put(`/b/${b}/transactions/${one.id}/splits`, { splits: [{ category_id: made.id, amount: -200 }, { category_id: key('meals'), amount: -100 }] });
  const r = await s.post(`/b/${b}/transactions/bulk`, { ids: [one.id, two.id], category_id: key('travel') });
  assert.equal(r.data.updated, 1); assert.equal(r.data.skipped, 1);
  assert.equal((await s.call(`/b/${b}/transactions/${one.id}`)).data.splits.length, 2, 'the split survives a bulk change');
  assert.equal((await s.del(`/b/${b}/categories/${made.id}?force=1`)).status, 200);
  const after = (await s.call(`/b/${b}/transactions/${one.id}`)).data;
  assert.equal(after.needs_review, 1); assert.equal(after.splits.find((x) => x.amount === -20000).category_id, null);
  assert.equal((await s.call('/businesses')).data.find((x) => x.id === b).uncategorizedCount, 1);
  assert.equal((await s.call(`/b/${b}/transactions?category=none`)).data.total, 1);
  const p = (await s.call(`/b/${b}/reports/pnl?from=2026-05-01&to=2026-05-31&group=total`)).data;
  assert.equal(p.sections.expense.rows.find((x) => x.uncategorized).values[0], 20000);
});

test('card exports: signs can be reversed on upload, and a likely mistake is pointed out', async () => {
  const b = (await s.post('/businesses', { name: 'Cards LLC' })).data.id;
  const card = (await s.post(`/b/${b}/accounts`, { name: 'Amex', type: 'credit_card' })).data;
  const csv = 'Date,Description,Amount\n05/01/2026,OFFICE STORE,50.00\n05/03/2026,SOFTWARE CO,25.00\n05/09/2026,PAYMENT THANK YOU,-60.00\n';
  const plain = await s.call(`/b/${b}/documents?filename=amex.csv&account=${card.id}`, { method: 'POST', body: csv });
  assert.ok(plain.data.warnings.some((w) => /Reverse the signs/.test(w)), JSON.stringify(plain.data.warnings));
  assert.equal((await s.del(`/b/${b}/documents/${plain.data.statementId}`)).status, 200);
  const flipped = await s.call(`/b/${b}/documents?filename=amex.csv&account=${card.id}&flip=1`, { method: 'POST', body: csv });
  assert.equal(flipped.status, 200, JSON.stringify(flipped.data));
  assert.equal((await s.call(`/b/${b}/accounts`)).data[0].balance, -1500, 'owes 50 + 25 - 60');
  const bs = (await s.call(`/b/${b}/reports/balance-sheet?asof=2026-05-31`)).data;
  assert.equal(bs.liabilities.rows.find((r) => r.name === 'Amex').values[0], 1500); assert.equal(bs.balanced, true);
});

test('downloading a backup leaves the backups alone, and other sites cannot call the API', async () => {
  const before = (await s.call('/backups')).data.backups.map((x) => x.name);
  const z = await s.call('/backups/download'); assert.equal(z.status, 200); assert.equal(z.data.subarray(0, 2).toString(), 'PK');
  await s.call('/backups/download');
  assert.deepEqual((await s.call('/backups')).data.backups.map((x) => x.name), before);
  const raw = (headers, path = '/api/businesses') => new Promise((resolve) => { request({ host: '127.0.0.1', port: s.port, path, headers: { Host: `localhost:${s.port}`, Cookie: s.cookie(), ...headers } }, (r) => { r.resume(); resolve(r.statusCode); }).end(); });
  assert.equal(await raw({ 'Sec-Fetch-Site': 'cross-site' }), 403);
  assert.equal(await raw({ 'Sec-Fetch-Site': 'same-site' }), 403, 'another app on this computer is another site');
  assert.equal(await raw({ 'Sec-Fetch-Site': 'cross-site' }, '/api/backups/download'), 403);
  assert.equal(await raw({ 'Sec-Fetch-Site': 'same-origin' }), 200);
  assert.equal(await raw({ 'Sec-Fetch-Site': 'none' }), 200, 'typing the address is allowed');
  assert.equal(await raw({ 'Sec-Fetch-Site': 'cross-site' }, '/'), 200, 'a link from elsewhere may still open the app');
});
