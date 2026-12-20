import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, loadConfig, seed, DEFAULT_TERMS } from '../server/db.js';
import { createService, AppError } from '../server/service.js';

// Runs against the dedicated MySQL test database (ledgerlite_test).
const config = loadConfig();
config.mysql.database = process.env.LEDGERLITE_TEST_DATABASE || 'ledgerlite_test';

const db = await openDb(config);
const svc = createService(db);

after(async () => {
  await db.end();
});

async function reset() {
  await db.query('DELETE FROM attachments');
  await db.query('DELETE FROM audit_log');
  await db.query('DELETE FROM bank_reconciliation_items');
  await db.query('DELETE FROM bank_reconciliations');
  await db.query('DELETE FROM sessions');
  await db.query('DELETE FROM users');
  await db.query('DELETE FROM bill_payment_applications');
  await db.query('DELETE FROM bill_payments');
  await db.query('DELETE FROM payment_applications');
  await db.query('DELETE FROM payments');
  await db.query('DELETE FROM credit_memo_applications');
  await db.query('DELETE FROM credit_memos');
  await db.query('DELETE FROM bills');
  await db.query('DELETE FROM invoices');
  await db.query('DELETE FROM doc_counters');
  await db.query('DELETE FROM items');
  await db.query('DELETE FROM customers');
  await db.query('DELETE FROM vendors');
  await db.query('DELETE FROM tax_codes');
  await db.query('DELETE FROM payment_terms');
  await db.query('DELETE FROM journal_lines');
  await db.query('DELETE FROM journal_entries');
  await db.query('DELETE FROM accounts');
  await db.query('DELETE FROM company');
  await seed(db);
  return new Map((await svc.listAccounts()).map((a) => [a.number, a]));
}

const isAppError = (status, pattern) => (err) =>
  err instanceof AppError && err.status === status && (!pattern || pattern.test(err.message));

test('seeds default payment terms and meta includes item types', async () => {
  await reset();
  const terms = await svc.listTerms();
  assert.deepEqual(terms.map((t) => t.name), DEFAULT_TERMS.map((t) => t.name));
  assert.ok(terms.every((t) => t.isActive));
  assert.equal(terms.find((t) => t.name === 'Net 30').dueDays, 30);

  const meta = svc.meta();
  assert.deepEqual(meta.itemTypes.map((t) => t.value), ['service', 'product']);
});

test('payment terms CRUD and validation', async () => {
  await reset();
  const created = await svc.createTerm({ name: 'Net 45', dueDays: 45 });
  assert.equal(created.name, 'Net 45');
  assert.equal(created.dueDays, 45);
  assert.equal(created.isActive, true);

  await assert.rejects(() => svc.createTerm({ name: 'Net 45', dueDays: 10 }), isAppError(409));
  await assert.rejects(() => svc.createTerm({ name: '', dueDays: 10 }), isAppError(400));
  await assert.rejects(() => svc.createTerm({ name: 'Bad', dueDays: -1 }), isAppError(400));
  await assert.rejects(() => svc.createTerm({ name: 'Bad', dueDays: 400 }), isAppError(400));
  await assert.rejects(() => svc.createTerm({ name: 'Bad', dueDays: 1.5 }), isAppError(400));

  const updated = await svc.updateTerm(created.id, { dueDays: 50 });
  assert.equal(updated.dueDays, 50);
  assert.equal(updated.name, 'Net 45');
  await assert.rejects(() => svc.updateTerm(created.id, { name: 'Net 30' }), isAppError(409));
  await assert.rejects(() => svc.updateTerm(999999, { dueDays: 5 }), isAppError(404));

  const del = await svc.deleteTerm(created.id);
  assert.equal(del.deleted, true);
  assert.equal((await svc.listTerms()).length, DEFAULT_TERMS.length);
});

test('tax codes CRUD and validation', async () => {
  await reset();
  assert.equal((await svc.listTaxCodes()).length, 0);

  const t = await svc.createTaxCode({ name: 'CA Sales Tax', rateBps: 725 });
  assert.equal(t.rateBps, 725);
  assert.equal(t.isActive, true);

  await assert.rejects(() => svc.createTaxCode({ name: 'CA Sales Tax', rateBps: 100 }), isAppError(409));
  await assert.rejects(() => svc.createTaxCode({ name: 'Bad', rateBps: -1 }), isAppError(400));
  await assert.rejects(() => svc.createTaxCode({ name: 'Bad', rateBps: 10001 }), isAppError(400));
  await assert.rejects(() => svc.createTaxCode({ name: 'Bad', rateBps: 12.5 }), isAppError(400));
  await assert.rejects(() => svc.createTaxCode({ name: '   ', rateBps: 0 }), isAppError(400));

  const u = await svc.updateTaxCode(t.id, { rateBps: 750, name: 'CA Sales Tax 7.5' });
  assert.equal(u.rateBps, 750);
  assert.equal(u.name, 'CA Sales Tax 7.5');
  await assert.rejects(() => svc.updateTaxCode(999999, { rateBps: 1 }), isAppError(404));

  const del = await svc.deleteTaxCode(t.id);
  assert.equal(del.deleted, true);
  assert.equal((await svc.listTaxCodes()).length, 0);
});

test('customers CRUD with terms and validation', async () => {
  await reset();
  const terms = await svc.listTerms();
  const net30 = terms.find((t) => t.name === 'Net 30');

  const c = await svc.createCustomer({
    name: 'Acme Corp',
    companyName: 'Acme Corporation',
    email: 'billing@acme.test',
    phone: '555-0100',
    billingAddress: '1 Main St',
    shippingAddress: '2 Dock Rd',
    termsId: net30.id,
    notes: 'VIP',
  });
  assert.equal(c.name, 'Acme Corp');
  assert.equal(c.companyName, 'Acme Corporation');
  assert.equal(c.termsId, net30.id);
  assert.equal(c.termsName, 'Net 30');
  assert.equal(c.isActive, true);

  await assert.rejects(() => svc.createCustomer({ name: '' }), isAppError(400));
  await assert.rejects(() => svc.createCustomer({ name: 'Bad', email: 'not-an-email' }), isAppError(400));
  await assert.rejects(() => svc.createCustomer({ name: 'Bad', termsId: 999999 }), isAppError(400));
  await assert.rejects(() => svc.getCustomer(999999), isAppError(404));

  // a term in use by a customer cannot be deleted
  await assert.rejects(() => svc.deleteTerm(net30.id), isAppError(409));

  const u = await svc.updateCustomer(c.id, { phone: '555-0199', isActive: false, termsId: null });
  assert.equal(u.phone, '555-0199');
  assert.equal(u.isActive, false);
  assert.equal(u.termsId, null);
  assert.equal(u.termsName, null);
  assert.equal(u.name, 'Acme Corp'); // untouched fields preserved

  assert.equal((await svc.listCustomers()).length, 1);
  const del = await svc.deleteCustomer(c.id);
  assert.equal(del.deleted, true);
  assert.equal((await svc.listCustomers()).length, 0);
  await assert.rejects(() => svc.getCustomer(c.id), isAppError(404));
});

test('vendors CRUD with terms and validation', async () => {
  await reset();
  const terms = await svc.listTerms();
  const net15 = terms.find((t) => t.name === 'Net 15');

  const v = await svc.createVendor({
    name: 'City Power & Light',
    companyName: 'CP&L LLC',
    email: 'bills@cpl.test',
    phone: '555-0200',
    address: '3 Utility Way',
    termsId: net15.id,
    notes: 'Monthly electric',
  });
  assert.equal(v.name, 'City Power & Light');
  assert.equal(v.termsName, 'Net 15');
  assert.equal(v.isActive, true);

  await assert.rejects(() => svc.createVendor({ name: '  ' }), isAppError(400));
  await assert.rejects(() => svc.createVendor({ name: 'Bad', email: 'nope' }), isAppError(400));
  await assert.rejects(() => svc.createVendor({ name: 'Bad', termsId: 999999 }), isAppError(400));
  await assert.rejects(() => svc.deleteTerm(net15.id), isAppError(409));

  const u = await svc.updateVendor(v.id, { address: '4 Utility Way', isActive: false });
  assert.equal(u.address, '4 Utility Way');
  assert.equal(u.isActive, false);
  assert.equal(u.name, 'City Power & Light');

  assert.equal((await svc.listVendors()).length, 1);
  const del = await svc.deleteVendor(v.id);
  assert.equal(del.deleted, true);
  assert.equal((await svc.listVendors()).length, 0);
  await assert.rejects(() => svc.getVendor(v.id), isAppError(404));
});

test('items CRUD with account and tax validation', async () => {
  const accounts = await reset();
  const sales = accounts.get('4000');
  const services = accounts.get('4100');
  const cogs = accounts.get('5000');
  const checking = accounts.get('1000');
  const tax = await svc.createTaxCode({ name: 'State Tax', rateBps: 600 });

  const item = await svc.createItem({
    name: 'Consulting — hourly',
    type: 'service',
    sku: 'CONS-1',
    description: 'Strategy consulting',
    unitPrice: 15000,
    cost: 0,
    incomeAccountId: services.id,
    taxCodeId: tax.id,
  });
  assert.equal(item.name, 'Consulting — hourly');
  assert.equal(item.unitPrice, 15000);
  assert.equal(item.incomeAccountNumber, '4100');
  assert.equal(item.taxCodeName, 'State Tax');
  assert.equal(item.taxRateBps, 600);
  assert.equal(item.expenseAccountId, null);
  assert.equal(item.isActive, true);

  const product = await svc.createItem({
    name: 'Widget',
    type: 'product',
    unitPrice: 2999,
    cost: 1200,
    incomeAccountId: sales.id,
    expenseAccountId: cogs.id,
  });
  assert.equal(product.cost, 1200);
  assert.equal(product.expenseAccountNumber, '5000');
  assert.equal(product.taxCodeId, null);

  // validations
  await assert.rejects(() => svc.createItem({ name: '', incomeAccountId: sales.id }), isAppError(400));
  await assert.rejects(() => svc.createItem({ name: 'Bad' }), isAppError(400, /income account/i));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: checking.id }), isAppError(400, /income account/i));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: sales.id, unitPrice: -1 }), isAppError(400));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: sales.id, unitPrice: 10.5 }), isAppError(400));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: sales.id, cost: -5 }), isAppError(400));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: sales.id, expenseAccountId: sales.id }), isAppError(400, /expense or asset/i));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: sales.id, type: 'banana' }), isAppError(400));
  await assert.rejects(() => svc.createItem({ name: 'Bad', incomeAccountId: sales.id, taxCodeId: 999999 }), isAppError(400));

  // a tax code in use by an item cannot be deleted
  await assert.rejects(() => svc.deleteTaxCode(tax.id), isAppError(409));

  // update
  const upd = await svc.updateItem(item.id, { unitPrice: 17500, isActive: false, taxCodeId: null });
  assert.equal(upd.unitPrice, 17500);
  assert.equal(upd.isActive, false);
  assert.equal(upd.taxCodeId, null);
  assert.equal(upd.name, 'Consulting — hourly');
  assert.equal(upd.sku, 'CONS-1');
  await assert.rejects(() => svc.getItem(999999), isAppError(404));

  assert.equal((await svc.listItems()).length, 2);
  await svc.deleteItem(item.id);
  assert.equal((await svc.listItems()).length, 1);

  // tax code is free again once no item uses it
  await svc.deleteTaxCode(tax.id);
  assert.equal((await svc.listTaxCodes()).length, 0);
});

test('account deactivation blocks new items from using it as income account', async () => {
  const accounts = await reset();
  const sales = accounts.get('4000');
  await svc.updateAccount(sales.id, { isActive: false });
  await assert.rejects(
    () => svc.createItem({ name: 'Bad', incomeAccountId: sales.id }),
    isAppError(400, /inactive/i)
  );
});
