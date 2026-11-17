// Statement readers, checked with made-up statements (no real customer data in the repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChase, looksLikeChase, cleanDescription, toCents } from '../server/parsers/chase.js';
import { parseCsv, parseGenericPdf, parseDate, parseMoney } from '../server/parsers/generic.js';
import { fakePages } from './helpers.js';

const chase = (overrides = {}) => fakePages([
  overrides.period || 'January 01, 2026 through January 30, 2026',
  'JPMorgan Chase Bank, N.A.',
  'Chase.com',
  'ACME TEST LLC',
  '100 MAIN ST',
  'MIAMI FL 33100',
  'Chase Business Complete Checking',
  'CHECKING SUMMARY',
  'INSTANCES AMOUNT',
  'Beginning Balance $1,000.00',
  'Deposits and Additions 2 700.00',
  'ATM & Debit Card Withdrawals 1 -50.25',
  'Electronic Withdrawals 2 -300.00',
  'Fees 1 -15.00',
  'Ending Balance 6 $1,334.75',
  'DEPOSITS AND ADDITIONS',
  'DATE DESCRIPTION AMOUNT',
  overrides.first || '01/02 Zelle Payment From Jane Roe Abc123456789 $500.00',
  '01/15 Deposit 1234567 200.00',
  'Total Deposits and Additions $700.00',
], [
  overrides.period || 'January 01, 2026 through January 30, 2026',
  'ATM & DEBIT CARD WITHDRAWALS',
  'DATE DESCRIPTION AMOUNT',
  '01/07 Card Purchase 01/06 Test Cafe Miami FL Card 1111 $50.25',
  'Total ATM & Debit Card Withdrawals $50.25',
  'ATM & DEBIT CARD SUMMARY',
  'Total Card Purchases $50.25',
  'ELECTRONIC WITHDRAWALS',
  'DATE DESCRIPTION AMOUNT',
  '01/09 Orig CO Name:Phoneco Orig ID:123 Desc Date:010826 CO Entry 100.00',
  '>Descr:Payment Sec:PPD Trace#:1 Eed:260109 Ind ID:',
  '>Ind Name:Acme Test LLC Trn: 1Tc',
  '01/21 01/21 Online Transfer To Chk ...9999 Transaction#: 555 200.00',
  'Total Electronic Withdrawals $300.00',
  'FEES',
  'DATE DESCRIPTION AMOUNT',
  '01/30 Monthly Service Fee $15.00',
  'Total Fees $15.00',
  'DAILY ENDING BALANCE',
  'DATE AMOUNT DATE AMOUNT DATE AMOUNT',
  '01/02 $1,500.00 01/09 1,349.75 01/21 1,349.75',
  '01/07 1,449.75 01/15 1,549.75 01/30 1,334.75',
  'IN CASE OF ERRORS OR QUESTIONS ABOUT YOUR ELECTRONIC FUNDS TRANSFERS:',
  '01/01 This line is in the disclosures and must be ignored 9.99',
]);

test('Chase statement: every line, sign and check', () => {
  const pages = chase();
  assert.equal(looksLikeChase(pages), true);
  const st = parseChase(pages);
  assert.equal(st.holder, 'ACME TEST LLC');
  assert.equal(st.periodStart, '2026-01-01'); assert.equal(st.periodEnd, '2026-01-30');
  assert.equal(st.beginningBalance, 100000); assert.equal(st.endingBalance, 133475);
  assert.equal(st.transactions.length, 6);
  assert.deepEqual(st.transactions.map((t) => t.amount), [50000, 20000, -5025, -10000, -20000, -1500]);
  assert.equal(st.reconciliation.ok, true, JSON.stringify(st.reconciliation.checks.filter((c) => !c.ok)));
  const [zelle, deposit, card, ach, transfer, fee] = st.transactions;
  assert.equal(zelle.payee, 'Jane Roe'); assert.equal(zelle.method, 'Zelle'); assert.equal(zelle.date, '2026-01-02');
  assert.equal(deposit.method, 'Deposit');
  assert.equal(card.payee, 'Test Cafe Miami'); assert.equal(card.method, 'Card');
  assert.equal(ach.payee, 'Phoneco'); assert.match(ach.description, /Ind Name:Acme Test LLC/);
  assert.equal(transfer.method, 'Transfer'); assert.equal(transfer.counterAccount, '9999');
  assert.equal(fee.payee, 'Monthly Service Fee'); assert.equal(fee.method, 'Fee');
});

test('Chase statement: a misread amount is caught by reconciliation', () => {
  const st = parseChase(chase({ first: '01/02 Zelle Payment From Jane Roe Abc123456789 $510.00' }));
  assert.equal(st.reconciliation.ok, false);
  const failed = st.reconciliation.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.ok(failed.includes('Beginning + activity = ending balance'));
  assert.ok(failed.includes('Daily ending balances'));
});

test('Chase statement: a period that crosses New Year dates each line in the right year', () => {
  const pages = fakePages([
    'December 13, 2025 through January 14, 2026', 'JPMorgan Chase Bank, N.A.', 'CHECKING SUMMARY',
    'Beginning Balance $10.00', 'Deposits and Additions 2 30.00', 'Ending Balance 2 $40.00',
    'DEPOSITS AND ADDITIONS', '12/15 Deposit 1 $10.00', '01/05 Deposit 2 20.00', 'Total Deposits and Additions $30.00',
  ]);
  const st = parseChase(pages);
  assert.deepEqual(st.transactions.map((t) => t.date), ['2025-12-15', '2026-01-05']);
  assert.equal(st.reconciliation.ok, true);
});

test('descriptions become readable payees', () => {
  assert.deepEqual(cleanDescription('Zelle Payment To Example Metal &Fabrication Test123456789'), { payee: 'Example Metal &Fabrication', method: 'Zelle', direction: 'to' });
  assert.equal(cleanDescription('ZELLE PAYMENT FROM JOHN DOE 123456789').payee, 'John Doe');
  assert.equal(cleanDescription('Online Transfer From Chk ...1111 Transaction#: 12345678901').counterAccount, '1111');
  assert.equal(cleanDescription('Card Purchase With Pin 01/12 Example Pharmacy Test City FL Card 2222').payee, 'Example Pharmacy Test City');
  assert.equal(cleanDescription('Monthly Service Fee').method, 'Fee');
  assert.equal(cleanDescription('Overdraft Fee For A $252.49 Item - Details: Orig CO Name:Somebody').payee, 'Overdraft Fee');
  assert.deepEqual(cleanDescription('08/11 Payment To Chase Card Ending IN 4321'), { payee: 'Chase Card ...4321', method: 'Card payment', counterAccount: '4321' });
  assert.deepEqual(cleanDescription('12/03 Online Realtime Transfer To 360 Performance Savings 2560 Transaction#: 289'), { payee: 'Transfer to 360 Performance Savings ...2560', method: 'Transfer', direction: 'to', counterAccount: '2560' });
  assert.equal(cleanDescription('01/21 Online Transfer To Chk ...3333 Transaction#: 12345678902').payee, 'Transfer to Chk ...3333');
  assert.equal(cleanDescription('Online Payment 12345678901 To Some Landlord LLC').payee, 'Some Landlord LLC');
  assert.equal(toCents('$1,234.56'), 123456); assert.equal(toCents('-15.00'), -1500); assert.equal(toCents('(20.10)'), -2010);
});

test('CSV: bank export with a running balance is verified', () => {
  const st = parseCsv('Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #\nDEBIT,03/05/2026,"SHELL OIL 123, MIAMI FL",-40.00,DEBIT_CARD,1445.00,,\nCREDIT,03/03/2026,ZELLE PAYMENT FROM JOHN DOE 123456789,500.00,QUICKPAY_CREDIT,1485.00,,\nDEBIT,03/01/2026,MONTHLY SERVICE FEE,-15.00,FEE_TRANSACTION,985.00,,\n');
  assert.equal(st.transactions.length, 3);
  assert.deepEqual(st.transactions.map((t) => t.date), ['2026-03-01', '2026-03-03', '2026-03-05']);
  assert.equal(st.transactions[2].description, 'SHELL OIL 123, MIAMI FL');
  assert.equal(st.beginningBalance, 100000); assert.equal(st.endingBalance, 144500);
  assert.equal(st.reconciliation.ok, true);
});

test('CSV: debit/credit columns, semicolons, categories and preamble lines', () => {
  const st = parseCsv('Account: test\nFecha;Descripcion;Debit;Credit;Categoria\n2026-04-01;Office Depot #22;25.10;;Supplies & Equipment\n2026-04-02;Client payment;;300.00;Sales\n');
  assert.deepEqual(st.transactions.map((t) => [t.date, t.amount, t.categoryName]), [['2026-04-01', -2510, 'Supplies & Equipment'], ['2026-04-02', 30000, 'Sales']]);
  assert.equal(st.reconciliation.ok, null);
});

test('CSV: unusable files explain themselves', () => {
  assert.throws(() => parseCsv('hello world'), /empty|Could not find/);
  assert.throws(() => parseCsv('a,b,c\n1,2,3\n'), /Could not find Date, Description and Amount/);
  assert.throws(() => parseCsv('Date,Description,Amount\nnot a date,x,1.00\n'), /No transactions/);
  assert.equal(parseDate('1/5/26'), '2026-01-05'); assert.equal(parseDate('2026-1-5'), '2026-01-05');
});

test('other banks: sections decide the sign and balances verify the result', () => {
  const pages = fakePages([
    'Some Other Bank', 'Statement period 2026',
    'Beginning balance on January 1, 2026 $1,000.00',
    'Deposits and other credits',
    '01/03/26 Customer payment 250.00',
    'Withdrawals and other debits',
    '01/04/26 Hardware store -40.00',
    '01/09/26 Rent 500.00',
    'Ending balance on January 31, 2026 $710.00',
  ]);
  const st = parseGenericPdf(pages);
  assert.deepEqual(st.transactions.map((t) => t.amount), [25000, -4000, -50000]);
  assert.equal(st.reconciliation.ok, true);
});

test('amounts in every format banks print', () => {
  const cases = { '$1,234.56': 123456, '(20.10)': -2010, '-45.00': -4500, '+45.00': 4500, '$-45.00': -4500, '45.00-': -4500, '45.00 CR': 4500, '45.00 DR': -4500, '234,56': 23456, '-234,56': -23456, '1.234,56': 123456, '1,234': 123400, '12,345,678.90': 1234567890, '100': 10000, '.50': 50, '0.00': 0 };
  for (const [text, cents] of Object.entries(cases)) assert.equal(parseMoney(text), cents, text);
  for (const junk of ['', 'abc', '12/31/2025', '1.2.3', '12.3.4', '1,23,4', 'DEBIT', '2026-03-05']) assert.equal(parseMoney(junk), null, junk);
});

test('dates: a time of day never moves the date, day-first files are detected, impossible dates are refused', () => {
  assert.equal(parseDate('12/31/2025 23:30'), '2025-12-31');
  assert.equal(parseDate('2026-01-05T23:59:59Z'), '2026-01-05');
  assert.equal(parseDate('Jan 5, 2026'), '2026-01-05'); assert.equal(parseDate('5-Jan-26'), '2026-01-05');
  assert.equal(parseDate('13/01/2026'), null, 'there is no month 13');
  assert.equal(parseDate('13/01/2026', { dayFirst: true }), '2026-01-13');
  const st = parseCsv('Fecha;Concepto;Importe\n13/01/2026;Compra;-234,56\n02/01/2026;Ingreso;1.000,00\n');
  assert.deepEqual(st.transactions.map((t) => [t.date, t.amount]), [['2026-01-02', 100000], ['2026-01-13', -23456]]);
});

test('CSV: rows that cannot be read are counted, never dropped silently', () => {
  const st = parseCsv('Date,Description,Amount\n01/05/2026,Deposit,+100.00\n01/06/2026,Coffee,-5.00\n01/07/2026,Mystery,12.3.4\n01/08/2026,Refund,5.00 CR\n');
  assert.deepEqual(st.transactions.map((t) => t.amount), [10000, -500, 500]);
  assert.equal(st.reconciliation.ok, false);
  assert.match(st.reconciliation.checks.find((c) => c.name === 'Rows that could not be read').detail, /^1 row /);
  assert.throws(() => parseCsv('Date,Description,Amount\n01/07/2026,Mystery,12.3.4\n'), /1 row had a date or amount/);
});

test('CSV: card exports that list purchases as positive can be reversed', () => {
  const csv = 'Date,Description,Amount\n05/01/2026,OFFICE STORE,50.00\n05/02/2026,PAYMENT THANK YOU,-200.00\n';
  assert.deepEqual(parseCsv(csv).transactions.map((t) => t.amount), [5000, -20000]);
  assert.deepEqual(parseCsv(csv, { flip: true }).transactions.map((t) => t.amount), [-5000, 20000]);
});

test('other banks: a credit card statement is read as money owed, across a year end', () => {
  const pages = fakePages([
    'Some Card Company', 'Account ending in 4321', 'Statement period 12/15/2025 - 01/14/2026',
    'Previous Balance $1,234.56', 'Payment Due Date 02/10/2026', 'Minimum Payment Due $35.00',
    'PAYMENTS AND OTHER CREDITS', '12/20 Payment Thank You -500.00',
    'PURCHASE', '12/28 12/29 AMAZON MARKETPLACE 25.00', '01/05 01/06 OFFICE SUPPLY CO 100.00',
    'New Balance $859.56',
  ]);
  const st = parseGenericPdf(pages);
  assert.equal(st.product, 'Credit card'); assert.equal(st.last4, '4321');
  assert.deepEqual(st.transactions.map((t) => [t.date, t.amount]), [['2025-12-20', 50000], ['2025-12-28', -2500], ['2026-01-05', -10000]]);
  assert.equal(st.beginningBalance, -123456, 'what is owed is a negative balance'); assert.equal(st.endingBalance, -85956);
  assert.equal(st.periodStart, '2025-12-15'); assert.equal(st.periodEnd, '2026-01-14');
  assert.equal(st.reconciliation.ok, true, JSON.stringify(st.reconciliation.checks));
});

test('other banks: dates without a year are not trusted when the statement mentions two years', () => {
  const pages = fakePages(['Community Bank', 'Statement for December 2025 and January 2026', 'Beginning balance $100.00', 'Deposits', '12/20 Deposit 50.00', '01/05 Deposit 25.00', 'Ending balance $175.00']);
  const st = parseGenericPdf(pages);
  assert.equal(st.reconciliation.ok, null, 'the totals tie out, but the year of each line is a guess');
  assert.ok(st.reconciliation.checks.some((c) => c.name === 'Year of each line'));
});
