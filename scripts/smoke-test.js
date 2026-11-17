// End-to-end smoke test against a running server (npm start, then: node scripts/smoke-test.js).
// Creates a throwaway business, exercises imports and reports, and deletes it again.
import assert from 'node:assert/strict';
import { request } from 'node:http';

const B = process.env.CUADRA_URL || 'http://localhost:4780';
const call = async (path, opts = {}) => {
  const res = await fetch(B + '/api' + path, opts);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};
const post = (path, body) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const upload = (bid, name, content) => call(`/b/${bid}/documents?filename=${encodeURIComponent(name)}`, { method: 'POST', body: content });
const rawGet = (headers) => new Promise((resolve) => { const u = new URL(B); request({ host: u.hostname, port: u.port, path: '/api/businesses', headers }, (r) => resolve(r.statusCode)).end(); });
let n = 0; const ok = (name) => console.log(`ok ${++n} - ${name}`);

const NAME = `ZZ Smoke Test ${Date.now()}`;
const created = await post('/businesses', { name: NAME, entity_type: 'LLC' });
assert.equal(created.status, 201); const bid = created.data.id; ok('create business');
try {
  assert.equal((await post('/businesses', { name: NAME })).status, 400); ok('duplicate business name rejected');

  const chaseCsv = 'Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #\nDEBIT,03/05/2026,"SHELL OIL 123, MIAMI FL",-40.00,DEBIT_CARD,1445.00,,\nCREDIT,03/03/2026,ZELLE PAYMENT FROM JOHN DOE 123456789,500.00,QUICKPAY_CREDIT,1485.00,,\nDEBIT,03/01/2026,MONTHLY SERVICE FEE,-15.00,FEE_TRANSACTION,985.00,,\n';
  const up = await upload(bid, 'chase.csv', chaseCsv);
  assert.equal(up.status, 201); assert.equal(up.data.added, 3); assert.equal(up.data.reconciled, true); assert.equal(up.data.beginningBalance, 100000); assert.equal(up.data.endingBalance, 144500); ok('CSV with running balance imports and reconciles');
  assert.equal((await upload(bid, 'chase.csv', chaseCsv)).status, 422); ok('same file twice rejected');
  const overlap = await upload(bid, 'chase-again.csv', chaseCsv + 'DEBIT,03/06/2026,OFFICE DEPOT 22,-20.00,DEBIT_CARD,1425.00,,\n'.replace(/^/, ''));
  ok(`overlapping export: ${overlap.status === 201 ? `${overlap.data.added} added, ${overlap.data.skipped} duplicates skipped` : overlap.data.error}`);

  const noBal = await upload(bid, 'nobal.csv', 'Date,Description,Debit,Credit\n2026-04-01,Office Depot #22,25.10,\n2026-04-02,Client payment,,300.00\n');
  assert.equal(noBal.status, 201); assert.equal(noBal.data.reconciled, null); assert.equal(noBal.data.added, 2); ok('CSV without balances imports as not verified');
  assert.equal((await upload(bid, 'x.csv', 'hello world')).status, 422); ok('garbage CSV rejected with a message');
  assert.equal((await upload(bid, 'x.xlsx', 'hello world')).status, 422); ok('unsupported file type rejected');

  const tx = (await call(`/b/${bid}/transactions?sort=date&order=asc`)).data;
  const fee = tx.rows.find((r) => /service fee/i.test(r.description)); assert.equal(fee.category_name, 'Bank Fees'); assert.equal(fee.needs_review, 0);
  const zelle = tx.rows.find((r) => /zelle/i.test(r.description)); assert.equal(zelle.payee, 'John Doe'); assert.equal(zelle.category_id, null); assert.equal(zelle.needs_review, 1); ok('built-in categorization: fee categorized, unknown Zelle left for review');

  const one = (await call(`/b/${bid}/transactions/${zelle.id}`)).data; assert.equal(one.amount, 50000); ok('single transaction endpoint');
  const cats = (await call(`/b/${bid}/categories`)).data.categories; const sales = cats.find((c) => c.key === 'sales');
  assert.equal((await post(`/b/${bid}/transactions/bulk`, { ids: [zelle.id], category_id: sales.id, create_rule: true })).status, 200);
  assert.equal((await call(`/b/${bid}/rules`)).data.length, 1); ok('categorize + remember as rule');

  const pnl = (await call(`/b/${bid}/reports/pnl?from=2026-01-01&to=2026-12-31&group=total`)).data;
  // $500 categorized as Sales + $300 still uncategorized: both count, nothing is hidden.
  assert.equal(pnl.sections.income.total.at(-1), 80000);
  assert.equal(pnl.sections.income.rows.find((r) => r.uncategorized).values.at(-1), 30000); ok('P&L income total includes uncategorized income');
  for (const asof of ['2026-02-28', '2026-03-31', '2026-12-31']) {
    const bs = (await call(`/b/${bid}/reports/balance-sheet?asof=${asof}`)).data; assert.equal(bs.balanced, true, `balance sheet ${asof}`);
  }
  ok('balance sheet balances before, during and after activity');
  const acct = (await call(`/b/${bid}/accounts`)).data[0];
  const j = await post(`/b/${bid}/journal`, { date: '2026-03-31', memo: 'test', lines: [{ kind: 'category', ref_id: cats.find((c) => c.key === 'depreciation').id, debit: 100 }, { kind: 'category', ref_id: cats.find((c) => c.key === 'computers').id, credit: 100 }] });
  assert.equal(j.status, 201);
  assert.equal((await post(`/b/${bid}/journal`, { date: '2026-03-31', lines: [{ kind: 'account', ref_id: acct.id, debit: 5 }, { kind: 'category', ref_id: sales.id, credit: 4 }] })).status, 400);
  assert.equal((await call(`/b/${bid}/reports/balance-sheet?asof=2026-12-31`)).data.balanced, true); ok('journal entry posts, unbalanced entry rejected, books still balance');
  const cf = (await call(`/b/${bid}/reports/cashflow?from=2026-01-01&to=2026-12-31`)).data;
  const bal = (await call(`/b/${bid}/accounts`)).data.reduce((s, a) => s + a.balance - a.opening_balance, 0);
  assert.equal(cf.net.at(-1), bal); ok('net cash flow equals change in bank balance');
  assert.match((await call(`/b/${bid}/export/transactions.csv`)).data, /^Date,Payee/); ok('CSV export');

  assert.equal((await call('/businesses', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{"name":"x"}' })).status, 403); ok('cross-site POST refused');
  assert.equal(await rawGet({ Host: 'evil.example' }), 403); ok('foreign Host header refused');
} finally {
  await call(`/businesses/${bid}`, { method: 'DELETE' });
  assert.ok(!(await call('/businesses')).data.some((b) => b.id === bid)); ok('throwaway business deleted');
}
console.log('\nAll smoke checks passed.');
