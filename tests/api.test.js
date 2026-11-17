// End-to-end: a private server with an empty data folder, driven the way the browser drives it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readdirSync, existsSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { startServer } from './helpers.js';

const s = await startServer();
test.after(() => s.stop());

const CSV1 = [
  'Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #',
  'DEBIT,03/05/2026,"SHELL OIL 123, MIAMI FL",-40.00,DEBIT_CARD,1445.00,,',
  'CREDIT,03/03/2026,ZELLE PAYMENT FROM JOHN DOE 123456789,500.00,QUICKPAY_CREDIT,1485.00,,',
  'DEBIT,03/02/2026,ZELLE PAYMENT TO ACME SUPPLY CORP 987654321,-0.00,QUICKPAY_DEBIT,985.00,,',
  'DEBIT,03/01/2026,MONTHLY SERVICE FEE,-15.00,FEE_TRANSACTION,985.00,,',
].join('\n');
const CSV2 = [
  'Date,Description,Amount,Balance',
  '04/01/2026,ZELLE PAYMENT FROM JOHN DOE 222222222,250.00,1695.00',
  '04/02/2026,ZELLE PAYMENT TO ACME SUPPLY CORP 333333333,-1000.00,695.00',
  '04/03/2026,=HYPERLINK("http://x") WEIRD PAYEE,-5.00,690.00',
  '04/10/2026,LOAN PAYMENT FIRST BANK,-300.00,390.00',
].join('\n');

let bid; let cats; const cat = (key) => cats.find((c) => c.key === key);
const txns = async (qs = '') => (await s.call(`/b/${bid}/transactions?limit=500&sort=date&order=asc${qs}`)).data;
const find = async (re) => (await txns()).rows.find((r) => re.test(r.description));
const pnl = async (from = '2026-01-01', to = '2026-12-31', group = 'total') => (await s.call(`/b/${bid}/reports/pnl?from=${from}&to=${to}&group=${group}`)).data;
const balanced = async (asof) => (await s.call(`/b/${bid}/reports/balance-sheet?asof=${asof}`)).data.balanced;

test('a new business starts with a full chart of categories', async () => {
  assert.deepEqual((await s.call('/businesses')).data, []);
  const r = await s.post('/businesses', { name: 'Test Co LLC', entity_type: 'LLC' });
  assert.equal(r.status, 200); bid = r.data.id;
  assert.equal((await s.post('/businesses', { name: 'test co llc' })).status, 400);
  assert.equal((await s.post('/businesses', { name: '   ' })).status, 400);
  cats = (await s.call(`/b/${bid}/categories`)).data.categories;
  for (const key of ['sales', 'cogs', 'bank_fees', 'owner_draw', 'owner_contrib', 'loans', 'interest_expense', 'transfer', 'opening_equity']) assert.ok(cat(key), key);
  assert.equal((await s.call('/b/999/accounts')).status, 404);
});

test('importing a CSV with a running balance reconciles and creates the account', async () => {
  const up = await s.upload(bid, 'march.csv', CSV1);
  assert.equal(up.status, 200, JSON.stringify(up.data));
  assert.equal(up.data.added, 3); // the $0.00 row is not a transaction
  assert.equal(up.data.reconciled, true);
  assert.equal(up.data.beginningBalance, 100000); assert.equal(up.data.endingBalance, 144500);
  assert.equal((await s.upload(bid, 'march-copy.csv', CSV1)).status, 422);
  const accounts = (await s.call(`/b/${bid}/accounts`)).data;
  assert.equal(accounts.length, 1); assert.equal(accounts[0].balance, 144500); assert.equal(accounts[0].opening_balance, 100000);
  assert.equal((await s.upload(bid, 'x.xlsx', 'hello')).status, 422);
  assert.equal((await s.upload(bid, 'x.csv', 'hello world')).status, 422);
  assert.equal((await s.upload(bid, 'empty.csv', '')).status, 400);
});

test('built-in matches categorize the obvious and flag the rest', async () => {
  const fee = await find(/SERVICE FEE/); const zelle = await find(/JOHN DOE/); const gas = await find(/SHELL/);
  assert.equal(fee.category_name, 'Bank Fees'); assert.equal(fee.needs_review, 0);
  assert.equal(zelle.payee, 'John Doe'); assert.equal(zelle.category_id, null); assert.equal(zelle.needs_review, 1);
  assert.equal(gas.category_name, 'Fuel'); assert.equal(gas.needs_review, 1);
  const p = await pnl();
  assert.equal(p.sections.income.rows.find((r) => r.uncategorized).values.at(-1), 50000, 'uncategorized income is still shown');
  assert.equal(p.netIncome.at(-1), 50000 - 4000 - 1500);
});

test('the review queue groups by payee, and "remember" teaches the next import', async () => {
  const groups = (await s.call(`/b/${bid}/review`)).data;
  assert.equal(groups.length, 2);
  const john = groups.find((g) => g.payee === 'John Doe');
  assert.equal(john.count, 1); assert.equal(john.total, 50000); assert.equal(john.dir, 'in'); assert.equal(john.items.length, 1);
  const r = await s.post(`/b/${bid}/transactions/bulk`, { ids: john.items.map((i) => i.id), category_id: cat('sales').id, remember: true });
  assert.equal(r.status, 200); assert.ok(r.data.rule);
  const rules = (await s.call(`/b/${bid}/rules`)).data;
  assert.equal(rules.length, 1); assert.equal(rules[0].priority, 100); assert.equal(rules[0].pattern, 'John Doe');

  const up = await s.upload(bid, 'april.csv', CSV2);
  assert.equal(up.status, 200, JSON.stringify(up.data)); assert.equal(up.data.added, 4); assert.equal(up.data.reconciled, true);
  const next = await find(/JOHN DOE 222/);
  assert.equal(next.category_name, 'Sales'); assert.equal(next.needs_review, 0); assert.equal(next.cat_source, 'rule');
  assert.equal((await s.call(`/b/${bid}/rules`)).data[0].hits, 1);
  const docs = (await s.call(`/b/${bid}/documents`)).data;
  assert.equal(docs.length, 2); assert.ok(docs.every((d) => d.reconciled === 1 && !d.gap));
});

test('single edits: category, clearing it, notes, and guarding other businesses', async () => {
  const acme = await find(/ACME SUPPLY CORP 333/);
  let r = await s.patch(`/b/${bid}/transactions/${acme.id}`, { category_id: cat('cogs').id, note: 'inventory' });
  assert.equal(r.data.category_name, 'Cost of Goods Sold'); assert.equal(r.data.needs_review, 0); assert.equal(r.data.cat_source, 'manual'); assert.equal(r.data.note, 'inventory');
  r = await s.patch(`/b/${bid}/transactions/${acme.id}`, { category_id: null });
  assert.equal(r.data.category_id, null); assert.equal(r.data.needs_review, 1); assert.equal(r.data.cat_source, 'manual', 'clearing is a decision too: rules must not refill it');
  await s.post(`/b/${bid}/rules/apply`);
  assert.equal((await find(/ACME SUPPLY CORP 333/)).category_id, null);
  await s.patch(`/b/${bid}/transactions/${acme.id}`, { category_id: cat('cogs').id });
  const other = (await s.post('/businesses', { name: 'Other Co' })).data;
  const foreign = (await s.call(`/b/${other.id}/categories`)).data.categories.find((c) => c.key === 'sales');
  assert.equal((await s.patch(`/b/${bid}/transactions/${acme.id}`, { category_id: foreign.id })).status, 400);
  assert.equal((await s.call(`/b/${other.id}/transactions/${acme.id}`)).status, 404);
  assert.equal((await s.del(`/businesses/${other.id}`)).status, 200);
});

test('splits: lines must add up, and reports count each line', async () => {
  const loan = await find(/LOAN PAYMENT/);
  const url = `/b/${bid}/transactions/${loan.id}/splits`;
  assert.equal((await s.put(url, { splits: [{ category_id: cat('loans').id, amount: -300 }] })).status, 400, 'one line is not a split');
  assert.equal((await s.put(url, { splits: [{ category_id: cat('loans').id, amount: -250 }, { category_id: cat('interest_expense').id, amount: -40 }] })).status, 400, 'does not add up');
  assert.equal((await s.put(url, { splits: [{ category_id: cat('loans').id, amount: -250 }, { amount: -50 }] })).status, 400, 'every line needs a category');
  const ok = await s.put(url, { splits: [{ category_id: cat('loans').id, amount: -250, note: 'principal' }, { category_id: cat('interest_expense').id, amount: '-50.00' }] });
  assert.equal(ok.status, 200); assert.equal(ok.data.is_split, 1); assert.equal(ok.data.splits.length, 2); assert.equal(ok.data.needs_review, 0);
  const p = await pnl();
  assert.equal(p.sections.other_expense.total.at(-1), 5000, 'only the interest part is an expense');
  const bs = (await s.call(`/b/${bid}/reports/balance-sheet?asof=2026-12-31`)).data;
  assert.equal(bs.liabilities.rows.find((r) => r.name === 'Loans').values[0], -25000);
  assert.equal(bs.balanced, true);
  const list = await txns(`&category=${cat('interest_expense').id}`);
  assert.equal(list.total, 1); assert.equal(list.sum, -5000); assert.equal(list.rows[0].matched, -5000); assert.equal(list.rows[0].amount, -30000);
  assert.equal((await txns('&category=none')).rows.some((r) => r.id === loan.id), false, 'a split transaction is not "uncategorized"');
  const cleared = await s.put(url, { splits: [] });
  assert.equal(cleared.data.is_split, 0); assert.equal(cleared.data.needs_review, 1);
  await s.put(url, { splits: [{ category_id: cat('loans').id, amount: -250 }, { category_id: cat('interest_expense').id, amount: -50 }] });
});

test('manual transactions can be added, edited and deleted; imported ones cannot be deleted', async () => {
  const account = (await s.call(`/b/${bid}/accounts`)).data[0];
  assert.equal((await s.post(`/b/${bid}/transactions`, { account_id: account.id, date: '2026-04-15', payee: 'Cash sale', amount: 0 })).status, 400);
  assert.equal((await s.post(`/b/${bid}/transactions`, { account_id: account.id, date: 'nope', payee: 'Cash sale', amount: 10 })).status, 400);
  const made = await s.post(`/b/${bid}/transactions`, { account_id: account.id, date: '2026-04-15', payee: 'Cash sale', amount: '120.50', category_id: cat('sales').id });
  assert.equal(made.status, 200); assert.equal(made.data.manual, 1); assert.equal(made.data.amount, 12050);
  const edited = await s.patch(`/b/${bid}/transactions/${made.data.id}`, { amount: 130, date: '2026-04-16' });
  assert.equal(edited.data.amount, 13000); assert.equal(edited.data.date, '2026-04-16');
  assert.equal((await s.call(`/b/${bid}/accounts`)).data[0].balance, 39000 + 13000);
  assert.equal((await s.del(`/b/${bid}/transactions/${made.data.id}`)).status, 200);
  const imported = await find(/SHELL/);
  assert.equal((await s.del(`/b/${bid}/transactions/${imported.id}`)).status, 400);
  await s.patch(`/b/${bid}/transactions/${imported.id}`, { amount: 1 });
  assert.equal((await find(/SHELL/)).amount, -4000, 'imported amounts cannot be edited');
});

test('renaming a payee updates history and is remembered for the next statement', async () => {
  const r = await s.post(`/b/${bid}/payees/rename`, { from: 'Acme Supply Corp', to: 'Acme Supply' });
  assert.equal(r.status, 200); assert.equal(r.data.renamed, 1);
  assert.equal((await s.post(`/b/${bid}/payees/rename`, { from: 'Nobody', to: 'X' })).status, 404);
  const up = await s.upload(bid, 'may.csv', 'Date,Description,Amount,Balance\n05/04/2026,ZELLE PAYMENT TO ACME SUPPLY CORP 444444444,-90.00,300.00\n');
  assert.equal(up.status, 200, JSON.stringify(up.data));
  const may = await find(/ACME SUPPLY CORP 444/);
  assert.equal(may.payee, 'Acme Supply'); assert.equal(may.bank_payee, 'Acme Supply Corp');
  const list = (await s.call(`/b/${bid}/payees`)).data;
  const acme = list.find((p) => p.payee === 'Acme Supply');
  assert.equal(acme.n, 2); assert.equal(acme.paid, 109000); assert.equal(acme.received, 0);
  assert.match((await s.call(`/b/${bid}/payees?format=csv`)).data, /^Payee,Transactions/);
});

test('rules: add, edit, delete, and never override a category chosen by hand', async () => {
  const may = await find(/ACME SUPPLY CORP 444/);
  assert.equal(may.category_id, null);
  const add = await s.post(`/b/${bid}/rules`, { field: 'payee', op: 'contains', pattern: 'acme', direction: 'out', category_id: cat('supplies').id, needs_review: true });
  assert.equal(add.status, 200); assert.equal(add.data.changed, 1);
  assert.equal((await find(/ACME SUPPLY CORP 444/)).category_name, 'Supplies & Equipment');
  assert.equal((await find(/ACME SUPPLY CORP 333/)).category_name, 'Cost of Goods Sold', 'manual choice survives');
  assert.equal((await s.post(`/b/${bid}/rules`, { pattern: '([', op: 'regex', category_id: cat('supplies').id })).status, 400);
  assert.equal((await s.post(`/b/${bid}/rules`, { pattern: 'x' })).status, 400);
  await s.patch(`/b/${bid}/rules/${add.data.id}`, { category_id: cat('cogs').id, needs_review: false });
  const after = await find(/ACME SUPPLY CORP 444/);
  assert.equal(after.category_name, 'Cost of Goods Sold'); assert.equal(after.needs_review, 0);
  const del = await s.del(`/b/${bid}/rules/${add.data.id}`);
  assert.equal(del.data.changed, 1);
  assert.equal((await find(/ACME SUPPLY CORP 444/)).category_id, null);
});

test('reports agree with each other', async () => {
  const p = await pnl('2026-01-01', '2026-12-31', 'month');
  assert.deepEqual(p.columns.map((c) => c.key).slice(0, 3), ['2026-01', '2026-02', '2026-03']);
  const n = p.columns.length;
  assert.equal(p.sections.income.total[n], 75000);
  assert.equal(p.sections.cogs.total[n], 100000);
  assert.equal(p.grossProfit[n], -25000);
  assert.equal(p.netIncome[n], p.netIncome.slice(0, n).reduce((a, b) => a + b, 0), 'months add up to the total');
  for (const asof of ['2026-02-28', '2026-03-03', '2026-03-31', '2026-04-10', '2026-12-31', '2027-06-30']) assert.equal(await balanced(asof), true, asof);
  const bs = (await s.call(`/b/${bid}/reports/balance-sheet?asof=2027-06-30`)).data;
  assert.equal(bs.equity.rows.find((r) => r.id === 'retained').values[0], p.netIncome[n], 'last year moves to retained earnings');
  assert.equal(bs.equity.rows.find((r) => r.id === 'netincome').values[0], 0);
  const months = (await s.call(`/b/${bid}/reports/balance-sheet?asof=2026-05-31&from=2026-03-01&group=month`)).data;
  assert.equal(months.dates.length, 3); assert.equal(months.balanced, true);
  const cf = (await s.call(`/b/${bid}/reports/cashflow?from=2026-01-01&to=2026-12-31`)).data;
  const account = (await s.call(`/b/${bid}/accounts`)).data[0];
  assert.equal(cf.net.at(-1), account.balance - account.opening_balance, 'net cash flow is the change in the bank');
  const o = (await s.call(`/b/${bid}/overview`)).data;
  assert.equal(o.cash, account.balance); assert.equal(o.netIncome, p.netIncome[n]); assert.equal(o.balanced, true); assert.equal(o.statements.ok, 3);
  assert.equal(o.coverage.length, 1); assert.equal(o.coverage[0].months[0].ym, '2026-03');
  assert.equal((await s.call(`/b/${bid}/reports/pnl?from=2026-05-01&to=2026-01-01`)).status, 400);
});

test('exports: CSV is spreadsheet-safe and the Excel workbook is a valid file', async () => {
  const csv = (await s.call(`/b/${bid}/export/transactions.csv`)).data;
  assert.match(csv, /^Date,Payee,Description/);
  assert.match(csv, /,'=HYPERLINK/, 'formula-looking text is neutralized');
  assert.equal(csv.split('\n').length, 1 + 8 + 1, 'one row per ledger line: the split shows as two');
  const x = await s.call(`/b/${bid}/reports/workbook?from=2026-01-01&to=2026-12-31`);
  assert.equal(x.status, 200); assert.equal(x.data.subarray(0, 2).toString(), 'PK');
  const file = join(s.data, 'books.xlsx'); writeFileSync(file, x.data);
  const listing = execFileSync('unzip', ['-l', file]).toString();
  for (const part of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet5.xml']) assert.ok(listing.includes(part), part);
  assert.match(execFileSync('unzip', ['-t', file]).toString(), /No errors detected/);
  assert.match(execFileSync('unzip', ['-p', file, 'xl/worksheets/sheet1.xml']).toString(), /Net Income/);
  assert.match((await s.call(`/b/${bid}/reports/pnl?from=2026-01-01&to=2026-12-31&format=csv`)).data, /Net Income,/);
  assert.match((await s.call(`/b/${bid}/reports/balance-sheet?asof=2026-12-31&format=csv`)).data, /Total Liabilities and Equity,/);
});

test('journal entries post to both statements and unbalanced ones are refused', async () => {
  const dep = cat('depreciation'); const comp = cat('computers');
  assert.equal((await s.post(`/b/${bid}/journal`, { date: '2026-03-31', lines: [{ kind: 'category', ref_id: dep.id, debit: 5 }, { kind: 'category', ref_id: comp.id, credit: 4 }] })).status, 400);
  const j = await s.post(`/b/${bid}/journal`, { date: '2026-03-31', memo: 'Depreciation', lines: [{ kind: 'category', ref_id: dep.id, debit: 100 }, { kind: 'category', ref_id: comp.id, credit: 100 }] });
  assert.equal(j.status, 200);
  assert.equal((await pnl()).sections.other_expense.rows.find((r) => r.name === 'Depreciation').values.at(-1), 10000);
  assert.equal(await balanced('2026-12-31'), true);
  assert.equal((await s.del(`/b/${bid}/categories/${dep.id}`)).status, 409, 'a category used by a journal entry cannot be deleted');
  assert.equal((await s.del(`/b/${bid}/journal/${j.data.id}`)).status, 200);
});

test('closing the books freezes the period', async () => {
  const closed = await s.patch(`/businesses/${bid}`, { closed_through: '2026-03-31' });
  assert.equal(closed.data.closed_through, '2026-03-31');
  const march = await find(/SHELL/); const april = await find(/JOHN DOE 222/);
  assert.equal((await s.patch(`/b/${bid}/transactions/${march.id}`, { category_id: cat('meals').id })).status, 423);
  assert.equal((await s.post(`/b/${bid}/transactions/bulk`, { ids: [march.id, april.id], needs_review: false })).status, 423);
  assert.equal((await s.put(`/b/${bid}/transactions/${march.id}/splits`, { splits: [] })).status, 423);
  assert.equal((await s.post(`/b/${bid}/journal`, { date: '2026-03-15', lines: [{ kind: 'category', ref_id: cat('sales').id, debit: 1 }, { kind: 'category', ref_id: cat('meals').id, credit: 1 }] })).status, 423);
  assert.equal((await s.upload(bid, 'feb.csv', 'Date,Description,Amount\n02/10/2026,OLD THING,-10.00\n')).status, 422);
  const docs = (await s.call(`/b/${bid}/documents`)).data;
  assert.equal((await s.del(`/b/${bid}/documents/${docs.find((d) => d.filename === 'march.csv').id}`)).status, 423);
  assert.equal((await s.patch(`/b/${bid}/transactions/${march.id}`, { note: 'notes are still allowed' })).status, 200);
  assert.equal((await s.patch(`/b/${bid}/transactions/${april.id}`, { needs_review: false })).status, 200, 'later periods stay open');
  const before = (await find(/SHELL/)).category_name;
  await s.post(`/b/${bid}/rules`, { pattern: 'shell', category_id: cat('meals').id });
  assert.equal((await find(/SHELL/)).category_name, before, 'rules skip the closed period');
  assert.equal((await s.patch(`/businesses/${bid}`, { closed_through: 'garbage' })).status, 400);
  assert.equal((await s.patch(`/businesses/${bid}`, { closed_through: null })).data.closed_through, null);
  assert.equal((await find(/SHELL/)).category_name, before, 'reopening does not silently re-run rules');
});

test('overlapping files are flagged, and deleting a document removes its transactions', async () => {
  const up = await s.upload(bid, 'april-other-export.csv', 'Date,Description,Amount\n04/02/2026,ACME SUPPLY ONLINE PMT,-1000.00\n');
  assert.equal(up.status, 200); assert.equal(up.data.reconciled, null);
  assert.ok(up.data.warnings.some((w) => /already covered/.test(w)), JSON.stringify(up.data.warnings));
  const before = (await txns()).total;
  assert.equal((await s.del(`/b/${bid}/documents/${up.data.statementId}`)).status, 200);
  assert.equal((await txns()).total, before - 1);
  assert.equal(readdirSync(join(s.data, 'uploads', String(bid))).length, 3, 'the stored file is gone too');
});

test('backups: snapshot, change, restore', async () => {
  const snap = await s.post('/backups');
  assert.equal(snap.status, 200); assert.equal(snap.data.reason, 'manual');
  const total = (await txns()).total;
  const account = (await s.call(`/b/${bid}/accounts`)).data[0];
  await s.post(`/b/${bid}/transactions`, { account_id: account.id, date: '2026-06-01', payee: 'After the snapshot', amount: 1 });
  assert.equal((await txns()).total, total + 1);
  assert.equal((await s.post('/backups/restore', { name: '../../etc/passwd' })).status, 400);
  const r = await s.post('/backups/restore', { name: snap.data.name });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.safety.reason, 'before-restore');
  assert.equal((await txns()).total, total, 'the books are back to the snapshot');
  assert.equal(await balanced('2026-12-31'), true);
  const zip = await s.call('/backups/download');
  const file = join(s.data, 'full.zip'); writeFileSync(file, zip.data);
  const listing = execFileSync('unzip', ['-l', file]).toString();
  assert.ok(listing.includes('cuadra.db')); assert.ok(listing.includes(`uploads/${bid}/`));
  assert.match(execFileSync('unzip', ['-t', file]).toString(), /No errors detected/);
  assert.ok((await s.call('/backups')).data.backups.length >= 3);
});

test('activity log records what changed', async () => {
  const a = (await s.call(`/b/${bid}/activity`)).data;
  assert.ok(a.total >= 8);
  const text = a.rows.map((r) => r.summary).join('\n');
  for (const re of [/Imported march\.csv/, /Categorized “John Doe”/, /Split “/, /Renamed payee/, /Closed the books through March 31, 2026/, /Reopened the books/]) assert.match(text, re);
});

test('the server only answers this computer', async () => {
  const raw = (headers, path = '/api/businesses', method = 'GET') => new Promise((resolve) => { request({ host: '127.0.0.1', port: s.port, path, method, headers }, (r) => { r.resume(); resolve(r); }).end(); });
  assert.equal((await raw({ Host: 'evil.example' })).statusCode, 403);
  assert.equal((await raw({ Host: `localhost:${s.port}`, Origin: 'http://evil.example', 'Content-Type': 'application/json' }, '/api/businesses', 'POST')).statusCode, 403);
  const ok = await raw({ Host: `localhost:${s.port}` }, '/');
  assert.equal(ok.statusCode, 200);
  assert.match(ok.headers['content-security-policy'], /default-src 'self'/); assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal((await raw({ Host: `localhost:${s.port}` }, '/..%2f..%2fpackage.json')).statusCode, 404);
  assert.equal((await raw({ Host: `localhost:${s.port}` }, '/%2e%2e/server/index.js')).statusCode, 404);
  assert.equal((await s.call('/nope')).status, 404);
  assert.equal((await s.call('/businesses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' })).status, 400);
});

test('deleting a business backs it up first and sets its statements aside', async () => {
  const r = await s.del(`/businesses/${bid}`);
  assert.equal(r.status, 200); assert.match(r.data.backup, /before-delete/);
  assert.deepEqual((await s.call('/businesses')).data, []);
  assert.equal(existsSync(join(s.data, 'uploads', String(bid))), false);
  assert.equal(readdirSync(join(s.data, 'trash')).length, 1);
});
