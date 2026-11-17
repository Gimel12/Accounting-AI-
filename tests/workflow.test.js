import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { startServer } from './helpers.js';

const s = await startServer();
test.after(() => s.stop());
let sequence = 0;
const setup = async () => {
  const bid = (await s.post('/businesses', { name: `Workflow regression ${++sequence}` })).data.id;
  const cats = (await s.call(`/b/${bid}/categories`)).data.categories;
  return { bid, cat: (key) => cats.find((c) => c.key === key).id };
};
const rows = async (bid) => (await s.call(`/b/${bid}/transactions?limit=1000`)).data.rows;

test('Uber Eats website text cannot match rides, and refund suggestions remain unconfirmed', async () => {
  const { bid } = await setup();
  await s.upload(bid, 'merchants.csv', 'Date,Description,Amount\n2026-01-01,Card Purchase 01/01 Uber *Eats Help.Uber.Com CA Card 1234,-25\n2026-01-02,Card Purchase 01/02 Uber Trip Help.Uber.Com CA Card 1234,-20\n2026-01-03,Card Purchase Return 01/02 Apple.Com/Bill CA Card 1234,10\n');
  const t = await rows(bid);
  assert.equal(t.find((x) => x.description.includes('*Eats')).category_name, 'Meals');
  assert.equal(t.find((x) => x.description.includes('Uber Trip')).category_name, 'Travel');
  const refund = t.find((x) => x.amount > 0);
  assert.equal(refund.category_name, 'Software & Subscriptions');
  assert.equal(refund.needs_review, 1);
  const groups = (await s.call(`/b/${bid}/review`)).data;
  assert.equal(groups.find((g) => g.total > 0).stage, 'refunds');
});

test('uncategorized refunds reduce draft expenses and drill down to exactly the refund rows', async () => {
  const { bid } = await setup();
  await s.upload(bid, 'refunds.csv', 'Date,Description,Amount\n2026-02-01,Customer receipt,100\n2026-02-02,Unknown merchant,-30\n2026-02-03,Card Purchase Return 02/02 Unknown merchant CA Card 1234,10\n2026-02-04,Reversal: Unknown merchant,5\n');
  const p = (await s.call(`/b/${bid}/reports/pnl?from=2026-02-01&to=2026-02-28&group=total`)).data;
  assert.equal(p.sections.income.total[0], 10000);
  assert.equal(p.sections.expense.total[0], 1500);
  assert.equal(p.netIncome[0], 8500);
  assert.equal(p.sections.expense.rows.find((r) => r.id === 'none-refund').values[0], -1500);
  const refunds = (await s.call(`/b/${bid}/transactions?category=none-refund`)).data;
  assert.equal(refunds.total, 2);
  assert.equal(refunds.rows.reduce((sum, t) => sum + t.amount, 0), 1500);
  assert.equal((await s.call(`/b/${bid}/transactions?category=none-in`)).data.total, 1);
  const bs = (await s.call(`/b/${bid}/reports/balance-sheet?asof=2026-02-28`)).data;
  assert.equal(bs.equity.rows.find((r) => r.id === 'netincome').values[0], 8500);
  assert.equal(bs.balanced, true);
});

test('review every import survives rule application and only confirmation clears it', async () => {
  const { bid, cat } = await setup();
  await s.post(`/b/${bid}/rules`, { field: 'payee', op: 'contains', pattern: 'Client', direction: 'in', category_id: cat('sales') });
  const r = await s.call(`/b/${bid}/documents?filename=review.csv&reviewAll=1`, { method: 'POST', body: 'Date,Description,Amount\n2026-03-01,Client deposit,100\n2026-03-02,Monthly Service Fee,-15\n' });
  assert.equal(r.status, 200);
  assert.equal((await rows(bid)).filter((r) => r.needs_review).length, 2);
  await s.post(`/b/${bid}/rules/apply`);
  assert.equal((await rows(bid)).filter((r) => r.needs_review).length, 2);
  const client = (await rows(bid)).find((r) => r.amount > 0);
  await s.post(`/b/${bid}/transactions/bulk`, { ids: [client.id], category_id: cat('sales'), remember: true });
  await s.post(`/b/${bid}/review/start`);
  assert.equal((await rows(bid)).find((r) => r.id === client.id).needs_review, 0, 'manual confirmation is permanent');
  await s.patch(`/businesses/${bid}`, { closed_through: '2026-03-31' });
  assert.equal((await s.post(`/b/${bid}/review/start`)).data.changed, 0, 'closed periods are untouched');
});

test('one-sided transfers and card payments remain explicit balance-sheet warnings', async () => {
  const { bid } = await setup();
  await s.upload(bid, 'transfers.csv', 'Date,Description,Amount\n2026-01-02,Online Transfer To Chk ...9999 Transaction#: 12345,-200\n2026-01-03,Payment to Chase card ending in 8888,-50\n');
  const b = (await s.call(`/b/${bid}/reports/balance-sheet?asof=2026-01-31`)).data;
  assert.equal(b.balanced, true);
  assert.equal(b.unresolved.length, 2);
  const g = (await s.call(`/b/${bid}/review`)).data.find((g) => g.stage === 'transfers');
  assert.equal(g.linkedAccount, false);
  await s.post(`/b/${bid}/accounts`, { name: 'Other checking', last4: '9999', type: 'checking' });
  assert.equal((await s.call(`/b/${bid}/review`)).data.find((g) => g.total === -20000).linkedAccount, true);
});

test('an imported PDF ending before month end is visible during the next-statement grace period', async () => {
  const { bid } = await setup();
  const d = new Date(); d.setDate(d.getDate() - 1);
  const end = d.toLocaleDateString('en-CA');
  const start = end.slice(0, 8) + '01';
  await s.upload(bid, 'coverage.csv', `Date,Description,Amount\n${start},Opening activity,100\n`);
  const db = new DatabaseSync(join(s.data, 'cuadra.db'));
  db.prepare("UPDATE statements SET kind='pdf',period_start=?,period_end=?,reconciled=1 WHERE business_id=?").run(start, end, bid);
  db.close();
  const o = (await s.call(`/b/${bid}/overview`)).data;
  const m = o.coverage[0].months.find((m) => m.ym === end.slice(0, 7));
  // On the first day of a month yesterday was a complete month; otherwise it is partial coverage.
  assert.equal(m.state, new Date().getDate() === 1 ? 'full' : 'through');
  if (m.state === 'through') assert.equal(m.through, end);
});
