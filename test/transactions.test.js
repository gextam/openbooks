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
// two items (taxable service on 4100, untaxed product on 4000 with COGS 5000).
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

const lineMap = (entry) => new Map(entry.lines.map((l) => [l.accountNumber, {
  number: l.accountNumber, debit: l.debit, credit: l.credit,
}]));

// ---------------------------------------------------------------- invoices
test('invoices: create, tax, due dates, auto-posted journal, numbering and delete', async () => {
  const { acc, customer, consulting, widget } = await setupBooks();

  const inv1 = await svc.createInvoice({
    date: '2026-03-01',
    customerId: customer.id,
    memo: 'March billing',
    lines: [
      { itemId: consulting.id, quantity: 2 },
      { itemId: widget.id, quantity: 3, taxCodeId: null },
    ],
  });
  assert.equal(inv1.number, 'INV-1001');
  assert.equal(inv1.customerName, 'Acme Corp');
  assert.equal(inv1.date, '2026-03-01');
  assert.equal(inv1.dueDate, '2026-03-31'); // Net 30 from customer terms
  assert.equal(inv1.memo, 'March billing');
  assert.equal(inv1.subtotal, 38997); // 300.00 + 89.97
  assert.equal(inv1.taxTotal, 2475); // 8.25% on 300.00
  assert.equal(inv1.total, 41472);
  assert.equal(inv1.balance, 41472);
  assert.equal(inv1.paidTotal, 0);
  assert.equal(inv1.creditTotal, 0);
  assert.equal(inv1.status, 'open');
  assert.equal(inv1.lines.length, 2);

  const l1 = inv1.lines[0];
  assert.equal(l1.lineNo, 1);
  assert.equal(l1.itemName, 'Consulting');
  assert.equal(l1.description, 'Hourly consulting');
  assert.equal(l1.quantity, 2);
  assert.equal(l1.unitPrice, 15000);
  assert.equal(l1.amount, 30000);
  assert.equal(l1.taxRateBps, 825);
  assert.equal(l1.taxAmount, 2475);
  assert.equal(l1.incomeAccountNumber, '4100');
  const l2 = inv1.lines[1];
  assert.equal(l2.itemName, 'Widget');
  assert.equal(l2.description, 'Widget');
  assert.equal(l2.amount, 8997);
  assert.equal(l2.taxCodeId, null);
  assert.equal(l2.taxAmount, 0);
  assert.equal(l2.incomeAccountNumber, '4000');

  // Auto-posted entry: Dr A/R 414.72; Cr 4100 300.00; Cr 4000 89.97; Cr 2100 24.75
  const je1 = await svc.getEntry(inv1.journalEntryId);
  assert.equal(je1.source, 'invoice');
  assert.equal(je1.reference, 'INV-1001');
  assert.equal(je1.total, 41472);
  const m1 = lineMap(je1);
  assert.deepEqual(m1.get('1100'), { number: '1100', debit: 41472, credit: 0 });
  assert.deepEqual(m1.get('4100'), { number: '4100', debit: 0, credit: 30000 });
  assert.deepEqual(m1.get('4000'), { number: '4000', debit: 0, credit: 8997 });
  assert.deepEqual(m1.get('2100'), { number: '2100', debit: 0, credit: 2475 });
  assert.equal(je1.lines.length, 4);

  // explicit due date, explicit non-taxable override and custom description
  const inv2 = await svc.createInvoice({
    date: '2026-03-05',
    customerId: customer.id,
    dueDate: '2026-04-15',
    lines: [{ itemId: consulting.id, quantity: 1, taxCodeId: null, description: 'Board meeting' }],
  });
  assert.equal(inv2.number, 'INV-1002');
  assert.equal(inv2.dueDate, '2026-04-15');
  assert.equal(inv2.subtotal, 15000);
  assert.equal(inv2.taxTotal, 0);
  assert.equal(inv2.total, 15000);
  assert.equal(inv2.lines[0].description, 'Board meeting');
  const je2 = await svc.getEntry(inv2.journalEntryId);
  assert.equal(je2.lines.length, 2); // no sales tax line when tax is zero
  assert.deepEqual(lineMap(je2).get('1100'), { number: '1100', debit: 15000, credit: 0 });

  // Trial balance reflects both auto-posted invoices and stays balanced
  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totals.debit, 56472);
  const row = (n) => tb.rows.find((r) => r.number === n);
  assert.equal(row('1100').debit, 56472);
  assert.equal(row('4100').credit, 45000);
  assert.equal(row('4000').credit, 8997);
  assert.equal(row('2100').credit, 2475);

  // list + filter
  const all = await svc.listInvoices();
  assert.equal(all.length, 2);
  assert.equal(all[0].number, 'INV-1002'); // newest first
  assert.equal((await svc.listInvoices({ customerId: customer.id })).length, 2);
  await assert.rejects(() => svc.listInvoices({ customerId: 'abc' }), isAppError(400));

  // validation
  await assert.rejects(() => svc.createInvoice({}), isAppError(400));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [],
  }), isAppError(400, /at least one line/i));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: 999999, lines: [{ itemId: consulting.id, quantity: 1 }],
  }), isAppError(400, /customer not found/i));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: consulting.id, quantity: 0 }],
  }), isAppError(400, /quantity/i));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: consulting.id, quantity: 1.2345 }],
  }), isAppError(400, /3 decimal/i));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: consulting.id, quantity: 1, unitPrice: -1 }],
  }), isAppError(400));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: 999999, quantity: 1 }],
  }), isAppError(400, /item not found/i));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: consulting.id, quantity: 1, taxCodeId: 999999 }],
  }), isAppError(400, /tax code not found/i));
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, dueDate: '2026-02-28',
    lines: [{ itemId: consulting.id, quantity: 1 }],
  }), isAppError(400, /before/i));

  // inactive customer cannot be invoiced
  await svc.updateCustomer(customer.id, { isActive: false });
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: widget.id, quantity: 1 }],
  }), isAppError(400, /inactive/i));
  await svc.updateCustomer(customer.id, { isActive: true });

  // document-sourced entries cannot be deleted from the general journal
  await assert.rejects(() => svc.deleteEntry(inv1.journalEntryId), isAppError(409, /delete that transaction/i));

  // deleting an invoice removes its lines and journal entry; numbers are not reused
  assert.equal((await svc.deleteInvoice(inv1.id)).deleted, true);
  await assert.rejects(() => svc.getInvoice(inv1.id), isAppError(404));
  await assert.rejects(() => svc.getEntry(inv1.journalEntryId), isAppError(404));
  const inv3 = await svc.createInvoice({
    date: '2026-03-06', customerId: customer.id,
    lines: [{ itemId: widget.id, quantity: 1, taxCodeId: null }],
  });
  assert.equal(inv3.number, 'INV-1003');

  // manual entries cannot spoof document sources
  const spoof = await svc.createEntry({
    date: '2026-03-07', memo: 'Manual', source: 'invoice',
    lines: [
      { accountId: acc.get('1000').id, debit: 500 },
      { accountId: acc.get('4000').id, credit: 500 },
    ],
  });
  assert.equal(spoof.source, 'manual');
  assert.equal((await svc.deleteEntry(spoof.id)).deleted, true);
});

// ------------------------------------------------------------ credit memos
test('credit memos: reversing journal, apply to invoices, over-application guards, delete reopens invoice', async () => {
  const { customer, consulting, widget } = await setupBooks();
  const inv = await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 2 }],
  });
  assert.equal(inv.total, 32475); // 300.00 + tax 24.75

  const cm = await svc.createCreditMemo({
    date: '2026-03-10', customerId: customer.id, memo: 'Billing correction',
    lines: [{ itemId: consulting.id, quantity: 1, description: 'Returned hour' }],
  });
  assert.equal(cm.number, 'CM-1001');
  assert.equal(cm.subtotal, 15000);
  assert.equal(cm.taxTotal, 1238); // round(150.00 * 8.25%) = 12.375 -> 12.38
  assert.equal(cm.total, 16238);
  assert.equal(cm.balance, 16238);
  assert.equal(cm.appliedTotal, 0);
  assert.equal(cm.status, 'open');
  assert.equal(cm.lines[0].description, 'Returned hour');

  // reversing entry: Dr 4100 150.00; Dr 2100 12.38; Cr A/R 162.38
  const je = await svc.getEntry(cm.journalEntryId);
  assert.equal(je.source, 'credit_memo');
  assert.equal(je.reference, 'CM-1001');
  const m = lineMap(je);
  assert.deepEqual(m.get('4100'), { number: '4100', debit: 15000, credit: 0 });
  assert.deepEqual(m.get('2100'), { number: '2100', debit: 1238, credit: 0 });
  assert.deepEqual(m.get('1100'), { number: '1100', debit: 0, credit: 16238 });
  assert.equal(je.total, 16238);

  // validation
  await assert.rejects(() => svc.createCreditMemo({
    date: '2026-03-10', customerId: customer.id, lines: [],
  }), isAppError(400, /at least one line/i));
  await assert.rejects(() => svc.applyCreditMemo(cm.id, { allocations: [] }), isAppError(400, /at least one invoice/i));
  await assert.rejects(() => svc.applyCreditMemo(cm.id, {
    allocations: [{ invoiceId: inv.id, amount: 17000 }],
  }), isAppError(400, /exceed the credit memo balance/i));

  // apply in full
  const applied = await svc.applyCreditMemo(cm.id, { allocations: [{ invoiceId: inv.id, amount: 16238 }] });
  assert.equal(applied.appliedTotal, 16238);
  assert.equal(applied.balance, 0);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.applications.length, 1);
  assert.equal(applied.applications[0].number, 'INV-1001');
  assert.equal(applied.applications[0].amount, 16238);

  let invNow = await svc.getInvoice(inv.id);
  assert.equal(invNow.creditTotal, 16238);
  assert.equal(invNow.balance, 16237);
  assert.equal(invNow.status, 'partial');
  assert.equal(invNow.credits.length, 1);
  assert.equal(invNow.credits[0].number, 'CM-1001');

  // exhausted credit memo cannot be applied again
  await assert.rejects(() => svc.applyCreditMemo(cm.id, {
    allocations: [{ invoiceId: inv.id, amount: 100 }],
  }), isAppError(409, /no remaining balance/i));

  // second credit memo: partial application, guards
  const cm2 = await svc.createCreditMemo({
    date: '2026-03-11', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  assert.equal(cm2.number, 'CM-1002');
  await assert.rejects(() => svc.applyCreditMemo(cm2.id, {
    allocations: [{ invoiceId: inv.id, amount: 16238 }],
  }), isAppError(400, /only has \$162\.37 remaining/i));

  const other = await svc.createCustomer({ name: 'Other Co' });
  const otherInv = await svc.createInvoice({
    date: '2026-03-02', customerId: other.id,
    lines: [{ itemId: widget.id, quantity: 1, taxCodeId: null }],
  });
  await assert.rejects(() => svc.applyCreditMemo(cm2.id, {
    allocations: [{ invoiceId: otherInv.id, amount: 100 }],
  }), isAppError(400, /different customer/i));

  const cm2Applied = await svc.applyCreditMemo(cm2.id, {
    allocations: [{ invoiceId: inv.id, amount: 10000 }],
  });
  assert.equal(cm2Applied.appliedTotal, 10000);
  assert.equal(cm2Applied.balance, 6238);
  assert.equal(cm2Applied.status, 'partial');

  invNow = await svc.getInvoice(inv.id);
  assert.equal(invNow.creditTotal, 26238);
  assert.equal(invNow.balance, 6237);
  assert.equal(invNow.credits.length, 2);

  // invoice with credits applied cannot be deleted
  await assert.rejects(() => svc.deleteInvoice(inv.id), isAppError(409, /payments or credits applied/i));

  // deleting a credit memo reverses its applications and removes its journal entry
  await assert.rejects(() => svc.deleteEntry(cm.journalEntryId), isAppError(409, /delete that transaction/i));
  assert.equal((await svc.deleteCreditMemo(cm.id)).deleted, true);
  await assert.rejects(() => svc.getCreditMemo(cm.id), isAppError(404));
  await assert.rejects(() => svc.getEntry(cm.journalEntryId), isAppError(404));
  invNow = await svc.getInvoice(inv.id);
  assert.equal(invNow.creditTotal, 10000);
  assert.equal(invNow.balance, 22475);
  assert.equal(invNow.status, 'partial');
  assert.equal(invNow.credits.length, 1);
  assert.equal(invNow.credits[0].number, 'CM-1002');

  // remaining credit memo deleted too: invoice returns to fully open and is deletable again
  assert.equal((await svc.listCreditMemos()).length, 1);
  await svc.deleteCreditMemo(cm2.id);
  assert.equal((await svc.listCreditMemos()).length, 0);
  invNow = await svc.getInvoice(inv.id);
  assert.equal(invNow.creditTotal, 0);
  assert.equal(invNow.balance, 32475);
  assert.equal(invNow.status, 'open');
  assert.equal((await svc.deleteInvoice(inv.id)).deleted, true);
  await assert.rejects(() => svc.deleteCustomer(other.id), isAppError(409, /transactions/i));
  await assert.rejects(() => svc.deleteEntry(otherInv.journalEntryId), isAppError(409, /delete that transaction/i));
});

// -------------------------------------------------------- customer payments
test('customer payments: applied at receipt, unapplied credit, later apply and delete', async () => {
  const { acc, customer, consulting, widget } = await setupBooks();
  const checking = acc.get('1000');

  const inv1 = await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  const inv2 = await svc.createInvoice({
    date: '2026-03-02', customerId: customer.id,
    lines: [{ itemId: widget.id, quantity: 2, taxCodeId: null }],
  });
  assert.equal(inv1.total, 16238);
  assert.equal(inv2.total, 5998);

  // payment exceeds the invoice: remainder becomes unapplied credit
  const pay1 = await svc.createPayment({
    date: '2026-03-05', customerId: customer.id, method: 'check', reference: '1042',
    accountId: checking.id, amount: 20000,
    allocations: [{ invoiceId: inv1.id, amount: 16238 }],
  });
  assert.equal(pay1.number, 'PMT-1001');
  assert.equal(pay1.method, 'check');
  assert.equal(pay1.methodLabel, 'Check');
  assert.equal(pay1.accountNumber, '1000');
  assert.equal(pay1.amount, 20000);
  assert.equal(pay1.applied, 16238);
  assert.equal(pay1.unapplied, 3762);
  assert.equal(pay1.applications.length, 1);
  assert.equal(pay1.applications[0].number, 'INV-1001');

  const je = await svc.getEntry(pay1.journalEntryId);
  assert.equal(je.source, 'payment');
  assert.equal(je.reference, 'PMT-1001');
  const m = lineMap(je);
  assert.deepEqual(m.get('1000'), { number: '1000', debit: 20000, credit: 0 });
  assert.deepEqual(m.get('1100'), { number: '1100', debit: 0, credit: 20000 });
  assert.equal(je.lines.length, 2);

  let inv1Now = await svc.getInvoice(inv1.id);
  assert.equal(inv1Now.status, 'paid');
  assert.equal(inv1Now.balance, 0);
  assert.equal(inv1Now.paidTotal, 16238);
  assert.equal(inv1Now.payments.length, 1);
  assert.equal(inv1Now.payments[0].number, 'PMT-1001');
  await assert.rejects(() => svc.deleteInvoice(inv1.id), isAppError(409, /payments or credits applied/i));

  // payment saved with no allocations is fully unapplied
  const pay2 = await svc.createPayment({
    date: '2026-03-06', customerId: customer.id, method: 'bank_transfer',
    accountId: checking.id, amount: 5000,
  });
  assert.equal(pay2.number, 'PMT-1002');
  assert.equal(pay2.methodLabel, 'Bank transfer');
  assert.equal(pay2.applied, 0);
  assert.equal(pay2.unapplied, 5000);
  assert.equal(pay2.applications.length, 0);

  // apply the remainder of pay1 to inv2
  const pay1b = await svc.applyPayment(pay1.id, { allocations: [{ invoiceId: inv2.id, amount: 3762 }] });
  assert.equal(pay1b.applied, 20000);
  assert.equal(pay1b.unapplied, 0);
  assert.equal(pay1b.applications.length, 2);
  let inv2Now = await svc.getInvoice(inv2.id);
  assert.equal(inv2Now.paidTotal, 3762);
  assert.equal(inv2Now.balance, 2236);
  assert.equal(inv2Now.status, 'partial');
  await assert.rejects(() => svc.applyPayment(pay1.id, {
    allocations: [{ invoiceId: inv2.id, amount: 1 }],
  }), isAppError(409, /fully applied/i));

  // validation
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: customer.id, accountId: checking.id, amount: 0,
  }), isAppError(400));
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: 999999, accountId: checking.id, amount: 100,
  }), isAppError(400, /customer not found/i));
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: customer.id, accountId: acc.get('4000').id, amount: 100,
  }), isAppError(400, /bank or cash/i));
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: customer.id, accountId: acc.get('1100').id, amount: 100,
  }), isAppError(400, /bank or cash/i));
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: customer.id, method: 'barter', accountId: checking.id, amount: 100,
  }), isAppError(400, /invalid payment method/i));
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: customer.id, accountId: checking.id, amount: 100,
    allocations: [{ invoiceId: inv2.id, amount: 200 }],
  }), isAppError(400, /exceeds the payment amount/i));
  await assert.rejects(() => svc.createPayment({
    date: '2026-03-06', customerId: customer.id, accountId: checking.id, amount: 5000,
    allocations: [{ invoiceId: inv2.id, amount: 2237 }],
  }), isAppError(400, /only has \$22\.36 remaining/i));
  await assert.rejects(() => svc.applyPayment(pay2.id, { allocations: [] }), isAppError(400, /at least one invoice/i));
  await assert.rejects(() => svc.applyPayment(pay2.id, {
    allocations: [{ invoiceId: inv2.id, amount: 2500 }],
  }), isAppError(400, /only has \$22\.36 remaining/i));

  // apply part of pay2
  const pay2b = await svc.applyPayment(pay2.id, { allocations: [{ invoiceId: inv2.id, amount: 2000 }] });
  assert.equal(pay2b.applied, 2000);
  assert.equal(pay2b.unapplied, 3000);
  inv2Now = await svc.getInvoice(inv2.id);
  assert.equal(inv2Now.paidTotal, 5762);
  assert.equal(inv2Now.balance, 236);
  assert.equal(inv2Now.status, 'partial');

  // applications exceed unapplied amount (invoice balance is large enough to reach that check)
  const pay3 = await svc.createPayment({ date: '2026-03-07', customerId: customer.id, accountId: checking.id, amount: 100 });
  await assert.rejects(() => svc.applyPayment(pay3.id, {
    allocations: [{ invoiceId: inv2.id, amount: 150 }],
  }), isAppError(400, /exceed the unapplied payment amount/i));
  await svc.deletePayment(pay3.id);

  // customer with transactions cannot be deleted
  await assert.rejects(() => svc.deleteCustomer(customer.id), isAppError(409, /transactions/i));

  // deleting a payment reopens what it paid and removes its journal entry
  await assert.rejects(() => svc.deleteEntry(pay2.journalEntryId), isAppError(409, /delete that transaction/i));
  assert.equal((await svc.deletePayment(pay2.id)).deleted, true);
  await assert.rejects(() => svc.getPayment(pay2.id), isAppError(404));
  await assert.rejects(() => svc.getEntry(pay2.journalEntryId), isAppError(404));
  inv2Now = await svc.getInvoice(inv2.id);
  assert.equal(inv2Now.paidTotal, 3762);
  assert.equal(inv2Now.balance, 2236);
  assert.equal(inv2Now.status, 'partial');
  assert.equal(inv2Now.payments.length, 1);
  assert.equal(inv2Now.payments[0].number, 'PMT-1001');

  const list = await svc.listPayments();
  assert.equal(list.length, 1);
  assert.equal(list[0].unapplied, 0);

  // remove the last payment: both invoices reopen and become deletable
  await svc.deletePayment(pay1.id);
  inv1Now = await svc.getInvoice(inv1.id);
  assert.equal(inv1Now.status, 'open');
  assert.equal(inv1Now.balance, 16238);
  assert.equal(inv1Now.payments.length, 0);
  assert.equal((await svc.deleteInvoice(inv1.id)).deleted, true);
  const inv2After = await svc.getInvoice(inv2.id);
  assert.equal(inv2After.balance, 5998);
  assert.equal(inv2After.status, 'open');
});

// --------------------------------------------------------- bills & payments
test('bills and bill payments: postings, terms, validation, delete rules', async () => {
  const { acc, vendor, widget } = await setupBooks();
  const checking = acc.get('1000');
  const utilities = acc.get('6600');
  const advertising = acc.get('6000');

  const bill1 = await svc.createBill({
    date: '2026-04-01', vendorId: vendor.id, memo: 'March utilities',
    lines: [
      { accountId: utilities.id, quantity: 1, unitCost: 18550, description: 'Electric service' },
      { itemId: widget.id, quantity: 4 },
    ],
  });
  assert.equal(bill1.number, 'BILL-1001');
  assert.equal(bill1.vendorName, 'City Power & Light');
  assert.equal(bill1.dueDate, '2026-04-16'); // Net 15 from vendor terms
  assert.equal(bill1.total, 23350);
  assert.equal(bill1.balance, 23350);
  assert.equal(bill1.paidTotal, 0);
  assert.equal(bill1.status, 'open');
  assert.equal(bill1.lines.length, 2);
  const bl1 = bill1.lines[0];
  assert.equal(bl1.accountNumber, '6600');
  assert.equal(bl1.description, 'Electric service');
  assert.equal(bl1.quantity, 1);
  assert.equal(bl1.unitCost, 18550);
  assert.equal(bl1.amount, 18550);
  const bl2 = bill1.lines[1];
  assert.equal(bl2.itemName, 'Widget');
  assert.equal(bl2.accountNumber, '5000'); // item's expense/COGS account
  assert.equal(bl2.quantity, 4);
  assert.equal(bl2.unitCost, 1200);
  assert.equal(bl2.amount, 4800);

  // entry: Dr 6600 185.50; Dr 5000 48.00; Cr A/P 233.50
  const je1 = await svc.getEntry(bill1.journalEntryId);
  assert.equal(je1.source, 'bill');
  assert.equal(je1.reference, 'BILL-1001');
  const m1 = lineMap(je1);
  assert.deepEqual(m1.get('6600'), { number: '6600', debit: 18550, credit: 0 });
  assert.deepEqual(m1.get('5000'), { number: '5000', debit: 4800, credit: 0 });
  assert.deepEqual(m1.get('2000'), { number: '2000', debit: 0, credit: 23350 });

  const bill2 = await svc.createBill({
    date: '2026-04-03', vendorId: vendor.id, dueDate: '2026-05-01', memo: 'Spring ads',
    lines: [{ accountId: advertising.id, quantity: 2.5, unitCost: 40000, description: 'Billboard' }],
  });
  assert.equal(bill2.number, 'BILL-1002');
  assert.equal(bill2.dueDate, '2026-05-01');
  assert.equal(bill2.total, 100000);

  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  const row = (n) => tb.rows.find((r) => r.number === n);
  assert.equal(row('2000').credit, 123350);
  assert.equal(row('6600').debit, 18550);
  assert.equal(row('5000').debit, 4800);
  assert.equal(row('6000').debit, 100000);

  // validation
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: vendor.id, lines: [],
  }), isAppError(400, /at least one line/i));
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: 999999,
    lines: [{ accountId: utilities.id, quantity: 1, unitCost: 100 }],
  }), isAppError(400, /vendor not found/i));
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: vendor.id, lines: [{ quantity: 1, unitCost: 100 }],
  }), isAppError(400, /choose an expense account/i));
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: vendor.id,
    lines: [{ accountId: acc.get('4000').id, quantity: 1, unitCost: 100 }],
  }), isAppError(400, /expense or asset account/i));
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: vendor.id,
    lines: [{ accountId: acc.get('1100').id, quantity: 1, unitCost: 100 }],
  }), isAppError(400, /expense or asset account/i));
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: vendor.id,
    lines: [{ accountId: utilities.id, quantity: 1, unitCost: 0 }],
  }), isAppError(400, /greater than zero/i));
  await assert.rejects(() => svc.createBill({
    date: '2026-04-01', vendorId: vendor.id, dueDate: '2026-03-01',
    lines: [{ accountId: utilities.id, quantity: 1, unitCost: 100 }],
  }), isAppError(400, /before/i));

  // inactive vendor and inactive item are rejected
  const vendor2 = await svc.createVendor({ name: 'Other Vendor' });
  const otherBill = await svc.createBill({
    date: '2026-04-02', vendorId: vendor2.id,
    lines: [{ accountId: utilities.id, quantity: 1, unitCost: 5000 }],
  });
  await svc.updateVendor(vendor2.id, { isActive: false });
  await assert.rejects(() => svc.createBill({
    date: '2026-04-02', vendorId: vendor2.id,
    lines: [{ accountId: utilities.id, quantity: 1, unitCost: 100 }],
  }), isAppError(400, /inactive/i));
  await svc.updateVendor(vendor2.id, { isActive: true });
  await svc.updateItem(widget.id, { isActive: false });
  await assert.rejects(() => svc.createBill({
    date: '2026-04-02', vendorId: vendor.id, lines: [{ itemId: widget.id, quantity: 1 }],
  }), isAppError(400, /inactive/i));
  await svc.updateItem(widget.id, { isActive: true });

  // list + filter
  assert.equal((await svc.listBills()).length, 3);
  assert.equal((await svc.listBills({ vendorId: vendor.id })).length, 2);
  assert.equal((await svc.listBills({ vendorId: vendor2.id })).length, 1);

  // bill payment validation
  await assert.rejects(() => svc.createBillPayment({
    date: '2026-04-10', vendorId: vendor.id, accountId: checking.id,
  }), isAppError(400, /at least one bill/i));
  await assert.rejects(() => svc.createBillPayment({
    date: '2026-04-10', vendorId: vendor2.id, accountId: checking.id,
    allocations: [{ billId: bill1.id, amount: 100 }],
  }), isAppError(400, /different vendor/i));
  await assert.rejects(() => svc.createBillPayment({
    date: '2026-04-10', vendorId: vendor.id, accountId: acc.get('4000').id,
    allocations: [{ billId: bill1.id, amount: 100 }],
  }), isAppError(400, /bank or cash/i));
  await assert.rejects(() => svc.createBillPayment({
    date: '2026-04-10', vendorId: vendor.id, accountId: checking.id,
    allocations: [{ billId: bill1.id, amount: 30000 }],
  }), isAppError(400, /only has \$233\.50 remaining/i));

  // payment across two bills
  const bp1 = await svc.createBillPayment({
    date: '2026-04-10', vendorId: vendor.id, method: 'bank_transfer', reference: 'ACH-77',
    accountId: checking.id,
    allocations: [{ billId: bill1.id, amount: 10000 }, { billId: bill2.id, amount: 50000 }],
  });
  assert.equal(bp1.number, 'BP-1001');
  assert.equal(bp1.amount, 60000);
  assert.equal(bp1.applied, 60000);
  assert.equal(bp1.accountNumber, '1000');
  assert.equal(bp1.applications.length, 2);

  const jeBp = await svc.getEntry(bp1.journalEntryId);
  assert.equal(jeBp.source, 'bill_payment');
  assert.equal(jeBp.reference, 'BP-1001');
  const mBp = lineMap(jeBp);
  assert.deepEqual(mBp.get('2000'), { number: '2000', debit: 60000, credit: 0 });
  assert.deepEqual(mBp.get('1000'), { number: '1000', debit: 0, credit: 60000 });

  let b1 = await svc.getBill(bill1.id);
  assert.equal(b1.paidTotal, 10000);
  assert.equal(b1.balance, 13350);
  assert.equal(b1.status, 'partial');
  assert.equal(b1.payments.length, 1);
  assert.equal(b1.payments[0].number, 'BP-1001');
  const b2 = await svc.getBill(bill2.id);
  assert.equal(b2.paidTotal, 50000);
  assert.equal(b2.balance, 50000);
  assert.equal(b2.status, 'partial');

  // pay the rest of bill 1
  const bp2 = await svc.createBillPayment({
    date: '2026-04-12', vendorId: vendor.id, accountId: checking.id,
    allocations: [{ billId: bill1.id, amount: 13350 }],
  });
  assert.equal(bp2.number, 'BP-1002');
  assert.equal(bp2.amount, 13350);
  b1 = await svc.getBill(bill1.id);
  assert.equal(b1.status, 'paid');
  assert.equal(b1.balance, 0);
  await assert.rejects(() => svc.createBillPayment({
    date: '2026-04-13', vendorId: vendor.id, accountId: checking.id,
    allocations: [{ billId: bill1.id, amount: 100 }],
  }), isAppError(400, /already paid/i));

  // delete rules
  await assert.rejects(() => svc.deleteEntry(bp1.journalEntryId), isAppError(409, /delete that transaction/i));
  await assert.rejects(() => svc.deleteBill(bill1.id), isAppError(409, /payments applied/i));
  assert.equal((await svc.deleteBillPayment(bp2.id)).deleted, true);
  await assert.rejects(() => svc.getEntry(bp2.journalEntryId), isAppError(404));
  b1 = await svc.getBill(bill1.id);
  assert.equal(b1.status, 'partial');
  assert.equal(b1.paidTotal, 10000);
  assert.equal(b1.balance, 13350);

  // unpaid bill can be deleted along with its journal entry; numbering continues
  const bill3 = await svc.createBill({
    date: '2026-04-05', vendorId: vendor.id,
    lines: [{ accountId: utilities.id, quantity: 1, unitCost: 2500 }],
  });
  assert.equal(bill3.number, 'BILL-1004'); // BILL-1003 went to the other vendor's bill
  assert.equal((await svc.deleteBill(bill3.id)).deleted, true);
  await assert.rejects(() => svc.getBill(bill3.id), isAppError(404));
  await assert.rejects(() => svc.getEntry(bill3.journalEntryId), isAppError(404));

  // vendors with bills or bill payments cannot be deleted
  await assert.rejects(() => svc.deleteVendor(vendor.id), isAppError(409, /transactions/i));
  await assert.rejects(() => svc.deleteVendor(vendor2.id), isAppError(409, /transactions/i));
  assert.equal((await svc.listBillPayments()).length, 1);
  assert.equal((await svc.listBillPayments())[0].applied, 60000);
  assert.ok(otherBill.id > 0);
});

// ------------------------------------------------------------- guard rails
test('SP3 guard rails: in-use items/tax codes, inactive flags, meta payment methods', async () => {
  const { tax, customer, consulting, widget } = await setupBooks();
  const inv = await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });

  await assert.rejects(() => svc.deleteTaxCode(tax.id), isAppError(409, /in use/i));
  await assert.rejects(() => svc.deleteItem(consulting.id), isAppError(409, /used by transactions/i));
  await assert.rejects(() => svc.deleteCustomer(customer.id), isAppError(409, /transactions/i));
  assert.equal((await svc.deleteItem(widget.id)).deleted, true); // unused item still deletable

  const meta = svc.meta();
  assert.deepEqual(meta.paymentMethods.map((m) => m.value), ['check', 'cash', 'card', 'bank_transfer', 'other']);
  assert.equal(meta.paymentMethods.find((m) => m.value === 'bank_transfer').label, 'Bank transfer');

  // inactive items cannot be sold, credited or used on a bill
  await svc.updateItem(consulting.id, { isActive: false });
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-02', customerId: customer.id, lines: [{ itemId: consulting.id, quantity: 1 }],
  }), isAppError(400, /inactive/i));
  await assert.rejects(() => svc.createCreditMemo({
    date: '2026-03-02', customerId: customer.id, lines: [{ itemId: consulting.id, quantity: 1 }],
  }), isAppError(400, /inactive/i));
  await svc.updateItem(consulting.id, { isActive: true });

  // inactive tax codes cannot be charged explicitly ...
  await svc.updateTaxCode(tax.id, { isActive: false });
  await assert.rejects(() => svc.createInvoice({
    date: '2026-03-02', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1, taxCodeId: tax.id }],
  }), isAppError(400, /inactive/i));
  // ... and an item's inactive default tax code is ignored (treated as non-taxable)
  const untaxed = await svc.createInvoice({
    date: '2026-03-02', customerId: customer.id,
    lines: [{ itemId: consulting.id, quantity: 1 }],
  });
  assert.equal(untaxed.taxTotal, 0);
  assert.equal(untaxed.total, 15000);
  assert.equal(inv.total, 16238);
});
