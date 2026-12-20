import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, loadConfig, seed } from '../server/db.js';
import { createService, AppError } from '../server/service.js';

// Runs against the dedicated MySQL test database (ledgerlite_test).
const config = loadConfig();
config.mysql.database = process.env.LEDGERLITE_TEST_DATABASE || 'ledgerlite_test';

const db = await openDb(config);
const svc = createService(db);

after(async () => {
  await db.end();
});

const isAppError = (status, pattern) => (err) =>
  err instanceof AppError && err.status === status && (!pattern || pattern.test(err.message));

const TABLES = [
  'audit_log', 'attachments', 'bank_reconciliation_items', 'bank_reconciliations', 'sessions', 'users',
  'bill_payment_applications', 'bill_payments', 'payment_applications', 'payments',
  'credit_memo_applications', 'credit_memos', 'bills', 'invoices', 'doc_counters',
  'items', 'customers', 'vendors', 'tax_codes', 'payment_terms',
  'journal_lines', 'journal_entries', 'accounts', 'company',
];

async function reset() {
  for (const table of TABLES) await db.query(`DELETE FROM ${table}`);
  await seed(db);
  return new Map((await svc.listAccounts()).map((a) => [a.number, a]));
}

// Standard fixtures: 8.25% sales tax, Acme on Net 30, City Power & Light on Net 15,
// Consulting (taxable service on 4100) and Widget (untaxed product on 4000, COGS 5000).
async function setupBooks() {
  const acc = await reset();
  const tax = await svc.createTaxCode({ name: 'Sales Tax 8.25%', rateBps: 825 });
  const terms = await svc.listTerms();
  const net30 = terms.find((t) => t.name === 'Net 30');
  const net15 = terms.find((t) => t.name === 'Net 15');
  const customer = await svc.createCustomer({ name: 'Acme Corp', termsId: net30.id });
  const consulting = await svc.createItem({
    name: 'Consulting', type: 'service', description: 'Hourly consulting',
    unitPrice: 15000, incomeAccountId: acc.get('4100').id, taxCodeId: tax.id,
  });
  const widget = await svc.createItem({
    name: 'Widget', type: 'product', unitPrice: 2999, cost: 1200,
    incomeAccountId: acc.get('4000').id, expenseAccountId: acc.get('5000').id,
  });
  const vendor = await svc.createVendor({ name: 'City Power & Light', termsId: net15.id });
  return { acc, tax, net30, net15, customer, consulting, widget, vendor };
}

const rowMap = (rows) => new Map(rows.map((r) => [r.number, r]));

// ------------------------------------------------------------- profit & loss
test('profit & loss: sections, totals, date range filtering and validation', async () => {
  const { acc, customer, consulting, widget, vendor } = await setupBooks();

  await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id,
    lines: [
      { itemId: consulting.id, quantity: 2 },
      { itemId: widget.id, quantity: 1, taxCodeId: null },
    ],
  });
  await svc.createBill({
    date: '2026-03-02', vendorId: vendor.id,
    lines: [
      { accountId: acc.get('6600').id, quantity: 1, unitCost: 10000, description: 'Power' },
      { itemId: widget.id, quantity: 2 },
    ],
  });
  await svc.createEntry({
    date: '2026-03-03', memo: 'March rent',
    lines: [
      { accountId: acc.get('6400').id, debit: 80000 },
      { accountId: acc.get('1000').id, credit: 80000 },
    ],
  });
  // outside the reporting period
  await svc.createInvoice({
    date: '2026-04-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });

  const pl = await svc.profitAndLoss({ from: '2026-03-01', to: '2026-03-31' });
  assert.equal(pl.from, '2026-03-01');
  assert.equal(pl.to, '2026-03-31');

  assert.deepEqual(pl.income.map((r) => r.number), ['4000', '4100']);
  const income = rowMap(pl.income);
  assert.equal(income.get('4000').amount, 2999);
  assert.equal(income.get('4000').name, 'Sales Income');
  assert.equal(income.get('4100').amount, 30000);

  assert.equal(pl.cogs.length, 1);
  assert.equal(pl.cogs[0].number, '5000');
  assert.equal(pl.cogs[0].amount, 2400);

  assert.deepEqual(pl.expenses.map((r) => r.number), ['6400', '6600']);
  const expenses = rowMap(pl.expenses);
  assert.equal(expenses.get('6400').amount, 80000);
  assert.equal(expenses.get('6600').amount, 10000);

  assert.equal(pl.totals.income, 32999);
  assert.equal(pl.totals.cogs, 2400);
  assert.equal(pl.totals.grossProfit, 30599);
  assert.equal(pl.totals.expenses, 90000);
  assert.equal(pl.totals.netIncome, -59401); // net loss $594.01

  // April invoice is excluded by the end date
  const april = await svc.profitAndLoss({ from: '2026-04-01', to: '2026-04-30' });
  assert.equal(april.totals.income, 15000);
  assert.equal(april.totals.netIncome, 15000);

  // Empty period returns zeros
  const empty = await svc.profitAndLoss({ from: '2026-01-01', to: '2026-01-31' });
  assert.equal(empty.income.length, 0);
  assert.equal(empty.expenses.length, 0);
  assert.equal(empty.totals.netIncome, 0);

  await assert.rejects(() => svc.profitAndLoss({ from: '2026-04-01', to: '2026-03-01' }),
    isAppError(400, /must not be after/i));
  await assert.rejects(() => svc.profitAndLoss({ from: '2026-02-30', to: '2026-03-01' }),
    isAppError(400, /valid calendar date/i));
});

// --------------------------------------------------------------- balance sheet
test('balance sheet: sections, current earnings, balanced equation and as-of filtering', async () => {
  const { acc, customer, consulting, widget, vendor } = await setupBooks();

  await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id,
    lines: [
      { itemId: consulting.id, quantity: 2 },
      { itemId: widget.id, quantity: 1, taxCodeId: null },
    ],
  });
  await svc.createBill({
    date: '2026-03-02', vendorId: vendor.id,
    lines: [{ accountId: acc.get('6600').id, quantity: 1, unitCost: 10000 }],
  });
  await svc.createEntry({
    date: '2026-03-03', memo: 'March rent',
    lines: [
      { accountId: acc.get('6400').id, debit: 80000 },
      { accountId: acc.get('1000').id, credit: 80000 },
    ],
  });
  await svc.createInvoice({
    date: '2026-04-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });

  // Before any activity
  const empty = await svc.balanceSheet({ asOf: '2026-02-28' });
  assert.equal(empty.assets.length, 0);
  assert.equal(empty.liabilities.length, 0);
  assert.equal(empty.equity.length, 0);
  assert.equal(empty.totals.netIncome, 0);
  assert.equal(empty.balanced, true);

  const bs = await svc.balanceSheet({ asOf: '2026-03-31' });
  assert.equal(bs.asOf, '2026-03-31');
  assert.deepEqual(bs.assets.map((r) => r.number), ['1000', '1100']);
  const assets = rowMap(bs.assets);
  assert.equal(assets.get('1000').amount, -80000); // rent paid by check
  assert.equal(assets.get('1100').amount, 35474); // open invoice total
  assert.equal(bs.totals.assets, -44526);

  assert.deepEqual(bs.liabilities.map((r) => r.number), ['2000', '2100']);
  const liabilities = rowMap(bs.liabilities);
  assert.equal(liabilities.get('2000').amount, 10000);
  assert.equal(liabilities.get('2100').amount, 2475);
  assert.equal(bs.totals.liabilities, 12475);

  assert.equal(bs.equity.length, 0);
  assert.equal(bs.totals.equity, 0);
  assert.equal(bs.totals.netIncome, -57001);
  assert.equal(bs.totals.equityWithEarnings, -57001);
  assert.equal(bs.totals.liabilitiesAndEquity, -44526);
  assert.equal(bs.balanced, true);

  // April activity flows into the as-of date when it is included
  const april = await svc.balanceSheet({ asOf: '2026-04-30' });
  const aprilAssets = rowMap(april.assets);
  assert.equal(aprilAssets.get('1100').amount, 51712);
  assert.equal(april.totals.netIncome, -42001);
  assert.equal(april.totals.liabilities, 13713);
  assert.equal(april.totals.assets, -28288);
  assert.equal(april.balanced, true);

  await assert.rejects(() => svc.balanceSheet({ asOf: '2026-13-01' }),
    isAppError(400, /valid calendar date/i));
});

// ---------------------------------------------------------------- A/R aging
test('A/R aging: buckets from due dates, open balances, credits/payments and totals', async () => {
  const { acc, tax, customer, consulting, widget } = await setupBooks();
  const checking = acc.get('1000');

  const invA = await svc.createInvoice({
    date: '2026-01-05', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  assert.equal(invA.dueDate, '2026-02-04');
  const invB = await svc.createInvoice({
    date: '2026-01-20', customerId: customer.id,
    lines: [{ itemId: widget.id, quantity: 2, taxCodeId: null }],
  });
  const invC = await svc.createInvoice({
    date: '2026-02-10', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 2 }],
  });
  const invD = await svc.createInvoice({
    date: '2026-04-01', customerId: customer.id,
    lines: [{ itemId: widget.id, quantity: 1, taxCodeId: null }],
  });
  assert.equal(invD.total, 2999);

  // Reduce invoice C with a credit memo and invoice A with a payment
  const cm = await svc.createCreditMemo({
    date: '2026-03-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  await svc.applyCreditMemo(cm.id, { allocations: [{ invoiceId: invC.id, amount: 10000 }] });
  await svc.createPayment({
    date: '2026-03-10', customerId: customer.id, method: 'check',
    accountId: checking.id, amount: 5000,
    allocations: [{ invoiceId: invA.id, amount: 5000 }],
  });

  // Second customer, overdue more than 90 days
  const beta = await svc.createCustomer({ name: 'Beta LLC' });
  const invBeta = await svc.createInvoice({
    date: '2025-12-01', customerId: beta.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });

  const aging = await svc.arAging({ asOf: '2026-03-31' });
  assert.equal(aging.asOf, '2026-03-31');
  assert.deepEqual(aging.buckets.map((b) => b.key), ['current', 'd1_30', 'd31_60', 'd61_90', 'd90_plus']);
  assert.deepEqual(aging.customers.map((c) => c.name), ['Acme Corp', 'Beta LLC']);

  const acme = aging.customers.find((c) => c.name === 'Acme Corp');
  assert.equal(acme.invoices.length, 3); // invoice D is dated after asOf
  assert.equal(acme.current, 0);
  assert.equal(acme.d1_30, 22475); // invoice C (32,475 − 10,000 credit)
  assert.equal(acme.d31_60, 17236); // invoice A (16,238 − 5,000) + invoice B (5,998)
  assert.equal(acme.d61_90, 0);
  assert.equal(acme.d90_plus, 0);
  assert.equal(acme.total, 39711);
  const byNumber = new Map(acme.invoices.map((i) => [i.number, i]));
  assert.equal(byNumber.get('INV-1001').balance, 11238);
  assert.equal(byNumber.get('INV-1001').daysPastDue, 55);
  assert.equal(byNumber.get('INV-1001').bucket, 'd31_60');
  assert.equal(byNumber.get('INV-1003').balance, 22475);
  assert.equal(byNumber.get('INV-1003').daysPastDue, 19);

  const betaRow = aging.customers.find((c) => c.name === 'Beta LLC');
  assert.equal(betaRow.d90_plus, 16238);
  assert.equal(betaRow.total, 16238);

  assert.deepEqual(aging.totals, {
    current: 0, d1_30: 22475, d31_60: 17236, d61_90: 0, d90_plus: 16238, total: 55949,
  });

  // As-of date filters invoices by their own date (balances stay current)
  const early = await svc.arAging({ asOf: '2026-01-31' });
  const earlyAcme = early.customers.find((c) => c.name === 'Acme Corp');
  assert.deepEqual(earlyAcme.invoices.map((i) => i.number), ['INV-1001', 'INV-1002']);
  assert.equal(earlyAcme.current, 17236); // both due after 2026-01-31
  assert.equal(early.totals.d31_60, 0);
  assert.equal(early.totals.d61_90, 16238); // Beta's invoice is due on its invoice date (no terms): 61 days past due
  assert.equal(early.totals.d90_plus, 0);

  await assert.rejects(() => svc.arAging({ asOf: '2026-02-31' }), isAppError(400));
});

// ---------------------------------------------------------------- A/P aging
test('A/P aging: vendor buckets, partial bill payments and date filtering', async () => {
  const { acc, vendor } = await setupBooks();
  const checking = acc.get('1000');

  const bill1 = await svc.createBill({
    date: '2026-01-05', vendorId: vendor.id,
    lines: [{ accountId: acc.get('6600').id, quantity: 1, unitCost: 7500, description: 'January power' }],
  });
  assert.equal(bill1.dueDate, '2026-01-20');
  const bill2 = await svc.createBill({
    date: '2026-02-15', vendorId: vendor.id,
    lines: [{ accountId: acc.get('6000').id, quantity: 1, unitCost: 50000, description: 'Ads' }],
  });
  assert.equal(bill2.dueDate, '2026-03-02');
  const bill3 = await svc.createBill({
    date: '2026-03-20', vendorId: vendor.id,
    lines: [{ accountId: acc.get('6600').id, quantity: 1, unitCost: 2500 }],
  });
  const bill4 = await svc.createBill({
    date: '2026-04-05', vendorId: vendor.id,
    lines: [{ accountId: acc.get('6600').id, quantity: 1, unitCost: 1000 }],
  });
  assert.ok(bill3.id > 0 && bill4.id > 0);

  await svc.createBillPayment({
    date: '2026-03-01', vendorId: vendor.id, method: 'check',
    accountId: checking.id,
    allocations: [{ billId: bill2.id, amount: 20000 }],
  });

  const aging = await svc.apAging({ asOf: '2026-03-31' });
  assert.equal(aging.vendors.length, 1);
  const row = aging.vendors[0];
  assert.equal(row.name, 'City Power & Light');
  assert.equal(row.bills.length, 3); // bill4 dated after asOf
  assert.equal(row.current, 2500); // bill3 due 2026-04-04
  assert.equal(row.d1_30, 30000); // bill2 (50,000 − 20,000)
  assert.equal(row.d31_60, 0);
  assert.equal(row.d61_90, 7500); // bill1 due 2026-01-20
  assert.equal(row.d90_plus, 0);
  assert.equal(row.total, 40000);

  const byNumber = new Map(row.bills.map((b) => [b.number, b]));
  assert.equal(byNumber.get('BILL-1002').balance, 30000);
  assert.equal(byNumber.get('BILL-1002').daysPastDue, 29);
  assert.equal(byNumber.get('BILL-1001').daysPastDue, 70);

  assert.deepEqual(aging.totals, {
    current: 2500, d1_30: 30000, d31_60: 0, d61_90: 7500, d90_plus: 0, total: 40000,
  });

  // Date filter: only bills dated on or before 2026-02-28
  const early = await svc.apAging({ asOf: '2026-02-28' });
  assert.deepEqual(early.vendors[0].bills.map((b) => b.number), ['BILL-1001', 'BILL-1002']);
  assert.equal(early.totals.total, 37500); // 7,500 + 30,000 (payment applied)

  await assert.rejects(() => svc.apAging({ asOf: 'yesterday' }), isAppError(400));
});

// ----------------------------------------------------------------- cash flow
test('cash flow: beginning/ending cash, category breakdown and period filtering', async () => {
  const { acc, customer, consulting, vendor } = await setupBooks();
  const checking = acc.get('1000');

  await svc.createEntry({
    date: '2026-01-01', memo: 'Owner investment',
    lines: [
      { accountId: checking.id, debit: 500000 },
      { accountId: acc.get('3000').id, credit: 500000 },
    ],
  });
  const inv = await svc.createInvoice({
    date: '2026-02-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  await svc.createPayment({
    date: '2026-02-10', customerId: customer.id, method: 'check',
    accountId: checking.id, amount: 10000,
    allocations: [{ invoiceId: inv.id, amount: 10000 }],
  });
  const bill = await svc.createBill({
    date: '2026-02-15', vendorId: vendor.id,
    lines: [{ accountId: acc.get('6600').id, quantity: 1, unitCost: 5000 }],
  });
  await svc.createBillPayment({
    date: '2026-03-01', vendorId: vendor.id, accountId: checking.id,
    allocations: [{ billId: bill.id, amount: 5000 }],
  });
  await svc.createEntry({
    date: '2026-03-05', memo: 'March rent',
    lines: [
      { accountId: acc.get('6400').id, debit: 80000 },
      { accountId: checking.id, credit: 80000 },
    ],
  });
  await svc.createEntry({
    date: '2026-03-10', memo: 'Cash sale',
    lines: [
      { accountId: checking.id, debit: 25000 },
      { accountId: acc.get('4100').id, credit: 25000 },
    ],
  });

  const cf = await svc.cashFlow({ from: '2026-02-01', to: '2026-03-31' });
  assert.equal(cf.from, '2026-02-01');
  assert.equal(cf.to, '2026-03-31');
  assert.equal(cf.beginningCash, 500000);
  assert.equal(cf.endingCash, 450000); // 5,000 + 100 − 50 − 800 + 250
  assert.equal(cf.netChange, -50000);
  assert.deepEqual(cf.categories.map((c) => c.source), ['payment', 'bill_payment', 'manual']);
  const cat = new Map(cf.categories.map((c) => [c.source, c]));
  assert.deepEqual(cat.get('payment'), {
    source: 'payment', label: 'Customer receipts', inflow: 10000, outflow: 0, net: 10000,
  });
  assert.deepEqual(cat.get('bill_payment'), {
    source: 'bill_payment', label: 'Vendor bill payments', inflow: 0, outflow: 5000, net: -5000,
  });
  assert.equal(cat.get('manual').label, 'Manual journal entries');
  assert.equal(cat.get('manual').inflow, 25000);
  assert.equal(cat.get('manual').outflow, 80000);
  assert.equal(cat.get('manual').net, -55000);
  assert.deepEqual(cf.totals, { inflow: 35000, outflow: 85000, net: -50000 });

  // Narrower period starts after the payment
  const march = await svc.cashFlow({ from: '2026-03-01', to: '2026-03-31' });
  assert.equal(march.beginningCash, 510000);
  assert.equal(march.endingCash, 450000);
  assert.equal(march.netChange, -60000);
  assert.deepEqual(march.categories.map((c) => c.source), ['bill_payment', 'manual']);

  // No activity
  const quiet = await svc.cashFlow({ from: '2026-04-01', to: '2026-04-30' });
  assert.equal(quiet.netChange, 0);
  assert.equal(quiet.categories.length, 0);
  assert.deepEqual(quiet.totals, { inflow: 0, outflow: 0, net: 0 });

  await assert.rejects(() => svc.cashFlow({ from: '2026-04-01', to: '2026-03-01' }), isAppError(400));
});

// ---------------------------------------------------------------------- CSV
test('CSV exports: headers, escaping, totals and filenames', async () => {
  const { acc, tax, consulting } = await setupBooks();
  const customer = await svc.createCustomer({
    name: 'Acme, Inc. "West"',
    termsId: (await svc.listTerms()).find((t) => t.name === 'Net 30').id,
  });
  const inv = await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  assert.equal(inv.total, 16238);
  assert.ok(tax.id > 0);

  const aging = await svc.arAgingCsv({ asOf: '2026-03-31' });
  assert.equal(aging.filename, 'ar-aging_2026-03-31.csv');
  const agingLines = aging.csv.trim().split('\r\n');
  assert.equal(agingLines[0], 'As of,2026-03-31,,,,,');
  assert.equal(agingLines[1], 'Customer,Current,1–30 days,31–60 days,61–90 days,90+ days,Total');
  assert.equal(agingLines[2], '"Acme, Inc. ""West""",162.38,0.00,0.00,0.00,0.00,162.38');
  assert.equal(agingLines[3], 'Total,162.38,0.00,0.00,0.00,0.00,162.38');

  const pl = await svc.profitAndLossCsv({ from: '2026-03-01', to: '2026-03-31' });
  assert.equal(pl.filename, 'profit-and-loss_2026-03-01_2026-03-31.csv');
  assert.ok(pl.csv.startsWith('Section,Number,Account,Amount\r\n'));
  assert.ok(pl.csv.includes('Income,4100,Services Income,150.00\r\n'));
  assert.ok(pl.csv.includes('Net income,,,150.00\r\n'));

  const bs = await svc.balanceSheetCsv({ asOf: '2026-03-31' });
  assert.equal(bs.filename, 'balance-sheet_2026-03-31.csv');
  assert.ok(bs.csv.includes('Total assets,,,162.38\r\n'));
  assert.ok(bs.csv.includes('Total liabilities,,,12.38\r\n'));
  assert.ok(bs.csv.includes('Current earnings,,,150.00\r\n'));
  assert.ok(bs.csv.includes('Balanced,,,Yes\r\n'));

  const tb = await svc.trialBalanceCsv({ asOf: '2026-03-31' });
  assert.equal(tb.filename, 'trial-balance_2026-03-31.csv');
  assert.ok(tb.csv.includes('1100,Accounts Receivable,asset,162.38,\r\n'));
  assert.ok(tb.csv.includes('Total,,,162.38,162.38\r\n'));

  const gl = await svc.generalLedgerCsv(acc.get('1100').id, '2026-03-01', '2026-03-31');
  assert.equal(gl.filename, 'general-ledger_1100_2026-03-01_2026-03-31.csv');
  const glLines = gl.csv.trim().split('\r\n');
  assert.equal(glLines[0], 'Date,Entry,Memo,Reference,Description,Debit,Credit,Balance');
  assert.equal(
    glLines[1],
    '2026-03-01,#1,"Invoice INV-1001 — Acme, Inc. ""West""",INV-1001,"Invoice INV-1001 — Acme, Inc. ""West""",162.38,,162.38'
  );
  assert.equal(glLines[2], ',,Closing balance,,,,,162.38');

  const cf = await svc.cashFlowCsv({ from: '2026-03-01', to: '2026-03-31' });
  assert.equal(cf.filename, 'cash-flow_2026-03-01_2026-03-31.csv');
  assert.ok(cf.csv.startsWith('Category,Inflow,Outflow,Net\r\n'));
  assert.ok(cf.csv.includes('Beginning cash,,,0.00\r\n'));
  assert.ok(cf.csv.includes('Ending cash,,,0.00\r\n'));
});
