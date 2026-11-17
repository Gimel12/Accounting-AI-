import { get, all } from '../server/db.js';
import { profitAndLoss, balanceSheet, cashFlow } from '../server/reports.js';
const bid = +(process.argv[2] || 1); const f = (c) => (c / 100).toFixed(2).padStart(12);
const r = profitAndLoss(bid, { from: '2026-01-01', to: '2026-08-31', group: 'total' });
for (const k of ['income', 'cogs', 'expense', 'other_income', 'other_expense']) { console.log(k.toUpperCase()); for (const row of r.sections[k].rows) { console.log('  ', row.name.padEnd(38), f(row.values.at(-1))); for (const c of row.children) console.log('      ', c.name.padEnd(34), f(c.values.at(-1))); } console.log('   TOTAL'.padEnd(41), f(r.sections[k].total.at(-1))); }
console.log('GROSS PROFIT', f(r.grossProfit.at(-1)), 'NET OP', f(r.netOperatingIncome.at(-1)), 'NET INCOME', f(r.netIncome.at(-1)));
const b = balanceSheet(bid, { asof: '2026-08-31' });
console.log('\nBALANCE SHEET 2026-08-31 balanced:', b.balanced);
for (const x of [...b.assets.bank, ...b.assets.other]) console.log('  A ', x.name.padEnd(38), f(x.values[0]));
console.log('  TOTAL ASSETS'.padEnd(42), f(b.assets.total[0]));
for (const x of b.liabilities.rows) console.log('  L ', x.name.padEnd(38), f(x.values[0]));
for (const x of b.equity.rows) console.log('  E ', x.name.padEnd(38), f(x.values[0]));
console.log('  TOTAL L+E'.padEnd(42), f(b.totalLiabilitiesAndEquity[0]));
const c = cashFlow(bid, { from: '2026-01-01', to: '2026-08-31', group: 'month' });
console.log('\nNET CASH by month', c.net.map((v) => (v / 100).toFixed(0)).join(' '));
console.log('holder/account', JSON.stringify(all('SELECT name, institution, last4, opening_balance, opening_date FROM accounts WHERE business_id=?', bid)));
