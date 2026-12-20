import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, loadConfig, seed, DEFAULT_ACCOUNTS, DEFAULT_TERMS } from '../server/db.js';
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
  'audit_log', 'attachments', 'bank_reconciliation_items', 'bank_reconciliations', 'sessions', 'users', 'import_batches',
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

// Every new company starts with the administrator entered in the wizard.
const ADMIN = {
  adminName: 'Admin User',
  adminEmail: 'admin@example.com',
  adminPassword: 'password123',
};

/** Put non-default data in every corner of the books so a reset has work to do. */
async function seedActivity(accounts) {
  await svc.updateCompany({
    name: 'Old Books Inc',
    legalName: 'Old Books Incorporated',
    address: '1 Old Rd',
    fiscalYearStartMonth: 7,
    currency: 'EUR',
  });
  await svc.createAccount({ number: '1020', name: 'Petty Cash', type: 'asset', subtype: 'bank' });
  await svc.createTerm({ name: 'Net 45', dueDays: 45 });
  await svc.createTaxCode({ name: 'GST 5%', rateBps: 500 });
  await svc.createCustomer({ name: 'Acme Corp' });
  await svc.createVendor({ name: 'City Power' });
  await svc.createItem({
    name: 'Widget',
    type: 'product',
    unitPrice: 2999,
    cost: 1200,
    incomeAccountId: accounts.get('4000').id,
  });
  await svc.createEntry({
    date: '2026-02-01',
    memo: 'Owner investment',
    reference: 'CHK-1',
    lines: [
      { accountId: accounts.get('1000').id, debit: 100000, credit: 0 },
      { accountId: accounts.get('3000').id, debit: 0, credit: 100000 },
    ],
  });
  await svc.createUser({ name: 'Old Admin', email: 'old-admin@example.com', password: 'password123', role: 'admin' });
  await svc.createUser({ name: 'Book Keeper', email: 'bookkeeper@example.com', password: 'password123', role: 'bookkeeper' });
  await db.query(
    "INSERT INTO import_batches (format, filename, summary) VALUES ('iif', 'old.iif', JSON_OBJECT('imported', 1))"
  );
}

const DEFAULT_NUMBERS = DEFAULT_ACCOUNTS.map((a) => a.number).sort();
const DEFAULT_TERM_NAMES = DEFAULT_TERMS.map((t) => t.name).sort();

// ================================================================ fresh setup
test('company setup: fresh books accept a wizard profile and create the admin user', async () => {
  await reset();

  const before = await svc.companySetupInfo();
  assert.equal(before.hasExistingData, false);
  assert.equal(before.defaultAccountCount, DEFAULT_ACCOUNTS.length);
  assert.equal(before.defaultTermCount, DEFAULT_TERMS.length);
  for (const n of [
    'entries', 'customers', 'vendors', 'items', 'invoices', 'creditMemos', 'bills',
    'payments', 'billPayments', 'importBatches', 'taxCodes', 'changedAccounts', 'changedTerms', 'extraUsers',
  ]) {
    assert.equal(before.counts[n], 0, `count ${n}`);
  }

  const res = await svc.setupCompany({
    ...ADMIN,
    name: '  Harbor Coffee LLC  ',
    legalName: 'Harbor Coffee Holdings',
    address: '12 Dock St\nPortland, OR 97201',
    fiscalYearStartMonth: 4,
    currency: 'cad',
  });

  assert.equal(res.openingEntry, null);
  assert.equal(res.company.id, 1);
  assert.equal(res.company.name, 'Harbor Coffee LLC');
  assert.equal(res.company.legalName, 'Harbor Coffee Holdings');
  assert.equal(res.company.address, '12 Dock St\nPortland, OR 97201');
  assert.equal(res.company.fiscalYearStartMonth, 4);
  assert.equal(res.company.currency, 'CAD');
  // Persisted, not just echoed back.
  assert.deepEqual(await svc.getCompany(), res.company);

  // The wizard's administrator is created as an active Admin, without leaking the hash.
  assert.equal(res.admin.name, 'Admin User');
  assert.equal(res.admin.email, 'admin@example.com');
  assert.equal(res.admin.role, 'admin');
  assert.equal(res.admin.isActive, true);
  assert.equal(res.admin.passwordHash, undefined);
  assert.equal(res.admin.password_hash, undefined);
  const users = await svc.listUsers();
  assert.equal(users.length, 1);
  assert.equal(users[0].id, res.admin.id);

  // The new admin can sign in; a wrong password is rejected.
  const login = await svc.authenticate('ADMIN@example.com', 'password123');
  assert.equal(login.user.id, res.admin.id);
  assert.equal(login.user.role, 'admin');
  assert.ok(login.token);
  const sessionUser = await svc.getSessionUser(login.token);
  assert.equal(sessionUser.id, res.admin.id);
  await assert.rejects(svc.authenticate('admin@example.com', 'wrong-password'), isAppError(401, /Invalid email or password/));

  // One admin user on a fresh company does not count as "existing data".
  const rightAfter = await svc.companySetupInfo();
  assert.equal(rightAfter.hasExistingData, false);
  assert.equal(rightAfter.counts.extraUsers, 0);

  // Standard chart of accounts, payment terms and empty books were re-seeded.
  const accounts = await svc.listAccounts();
  assert.equal(accounts.length, DEFAULT_ACCOUNTS.length);
  assert.deepEqual(accounts.map((a) => a.number).sort(), DEFAULT_NUMBERS);
  const terms = await svc.listTerms();
  assert.equal(terms.length, DEFAULT_TERMS.length);
  assert.deepEqual(terms.map((t) => t.name).sort(), DEFAULT_TERM_NAMES);
  assert.equal((await svc.listTaxCodes()).length, 0);
  assert.equal((await svc.listCustomers()).length, 0);
  assert.equal((await svc.listVendors()).length, 0);
  assert.equal((await svc.listItems()).length, 0);
  assert.equal((await svc.listImportBatches()).length, 0);
  assert.equal((await svc.listEntries()).length, 0);

  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totals.debit, 0);
  assert.equal(tb.totals.credit, 0);

  // Document numbering restarts from the beginning.
  const entry = await svc.createEntry({
    date: '2026-05-01',
    memo: 'First entry of the new company',
    lines: [
      { accountId: accounts.find((a) => a.number === '1000').id, debit: 5000, credit: 0 },
      { accountId: accounts.find((a) => a.number === '4000').id, debit: 0, credit: 5000 },
    ],
  });
  assert.equal(entry.entryNo, 1);

  // Books now contain data → the guard engages.
  const afterSetup = await svc.companySetupInfo();
  assert.equal(afterSetup.hasExistingData, true);
  assert.equal(afterSetup.counts.entries, 1);

  // Extra users also count as existing data.
  await svc.createUser({ name: 'Second User', email: 'second@example.com', password: 'password123', role: 'viewer' });
  const withExtraUser = await svc.companySetupInfo();
  assert.equal(withExtraUser.counts.extraUsers, 1);
  assert.equal(withExtraUser.hasExistingData, true);
});

// ============================================ replacing existing books + opening
test('company setup: replacing existing books needs confirmation, wipes everything and posts the opening balance', async () => {
  const accounts = await reset();
  await seedActivity(accounts);

  const info = await svc.companySetupInfo();
  assert.equal(info.hasExistingData, true);
  assert.equal(info.counts.entries, 1);
  assert.equal(info.counts.customers, 1);
  assert.equal(info.counts.vendors, 1);
  assert.equal(info.counts.items, 1);
  assert.equal(info.counts.importBatches, 1);
  assert.equal(info.counts.taxCodes, 1);
  assert.equal(info.counts.changedAccounts, 1);
  assert.equal(info.counts.changedTerms, 1);
  assert.equal(info.counts.extraUsers, 1);

  const payload = {
    ...ADMIN,
    name: 'Harbor Coffee LLC',
    legalName: 'Harbor Coffee Holdings',
    address: '12 Dock St, Portland, OR 97201',
    fiscalYearStartMonth: 1,
    currency: 'USD',
    openingBalance: 250000,
    openingAccountNumber: '1010',
    openingDate: '2026-01-01',
  };

  // No confirmation → 409 and nothing is touched.
  await assert.rejects(svc.setupCompany(payload), isAppError(409, /replace/i));
  // Truthy-but-not-true values do not bypass the guard either.
  await assert.rejects(svc.setupCompany({ ...payload, confirmReplace: 1 }), isAppError(409, /replace/i));
  await assert.rejects(svc.setupCompany({ ...payload, confirmReplace: 'yes' }), isAppError(409, /replace/i));

  assert.equal((await svc.getCompany()).name, 'Old Books Inc');
  assert.equal((await svc.listEntries()).length, 1);
  assert.equal((await svc.listCustomers()).length, 1);
  assert.equal((await svc.listAccounts()).length, DEFAULT_ACCOUNTS.length + 1);
  assert.equal((await svc.listUsers()).length, 2);

  // Confirmed → all books replaced, old users removed and a balanced opening entry is posted.
  const res = await svc.setupCompany({ ...payload, confirmReplace: true });
  assert.equal(res.company.name, 'Harbor Coffee LLC');
  assert.equal(res.company.fiscalYearStartMonth, 1);
  assert.equal(res.company.currency, 'USD');
  assert.equal(res.admin.email, 'admin@example.com');
  assert.equal(res.admin.role, 'admin');

  const usersAfter = await svc.listUsers();
  assert.equal(usersAfter.length, 1);
  assert.equal(usersAfter[0].email, 'admin@example.com');
  assert.equal(usersAfter[0].role, 'admin');
  // Old users and their sessions no longer work.
  await assert.rejects(svc.authenticate('old-admin@example.com', 'password123'), isAppError(401));
  await assert.rejects(svc.authenticate('bookkeeper@example.com', 'password123'), isAppError(401));

  assert.ok(res.openingEntry, 'opening entry returned');
  assert.equal(res.openingEntry.entryNo, 1);
  assert.equal(res.openingEntry.date, '2026-01-01');
  assert.equal(res.openingEntry.memo, 'Opening balances');
  assert.equal(res.openingEntry.reference, 'OPENING');
  assert.equal(res.openingEntry.total, 250000);
  assert.equal(res.openingEntry.lines.length, 2);
  const debitLine = res.openingEntry.lines.find((l) => l.debit > 0);
  const creditLine = res.openingEntry.lines.find((l) => l.credit > 0);
  assert.equal(debitLine.accountNumber, '1010');
  assert.equal(debitLine.debit, 250000);
  assert.equal(debitLine.credit, 0);
  assert.equal(creditLine.accountNumber, '3000');
  assert.equal(creditLine.debit, 0);
  assert.equal(creditLine.credit, 250000);

  // Everything from the old books is gone and defaults are back.
  const accountsAfter = await svc.listAccounts();
  assert.equal(accountsAfter.length, DEFAULT_ACCOUNTS.length);
  assert.deepEqual(accountsAfter.map((a) => a.number).sort(), DEFAULT_NUMBERS);
  assert.equal((await svc.listTerms()).length, DEFAULT_TERMS.length);
  assert.equal((await svc.listTaxCodes()).length, 0);
  assert.equal((await svc.listCustomers()).length, 0);
  assert.equal((await svc.listVendors()).length, 0);
  assert.equal((await svc.listItems()).length, 0);
  assert.equal((await svc.listImportBatches()).length, 0);
  const entries = await svc.listEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, res.openingEntry.id);

  // Reports reflect the opening position and stay in balance.
  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totals.debit, 250000);
  assert.equal(tb.totals.credit, 250000);
  const dash = await svc.dashboard();
  assert.equal(dash.equation.balanced, true);
  assert.equal(dash.totals.cash, 250000);
  assert.equal(dash.totals.equity, 250000);
  assert.equal(dash.totals.assets, 250000);
  assert.equal(dash.totals.liabilities, 0);
  assert.equal(dash.totals.netIncome, 0);

  // Next entry in the new books continues numbering after the opening entry.
  const next = await svc.createEntry({
    date: '2026-01-15',
    memo: 'Second entry',
    lines: [
      { accountId: accountsAfter.find((a) => a.number === '1000').id, debit: 1000, credit: 0 },
      { accountId: accountsAfter.find((a) => a.number === '4000').id, debit: 0, credit: 1000 },
    ],
  });
  assert.equal(next.entryNo, 2);

  // A second setup without opening balances empties the books again.
  await assert.rejects(svc.setupCompany({ name: 'Second Co', ...ADMIN }), isAppError(409, /replace/i));
  const res2 = await svc.setupCompany({ name: 'Second Co', ...ADMIN, confirmReplace: true });
  assert.equal(res2.openingEntry, null);
  assert.equal(res2.company.name, 'Second Co');
  assert.equal(res2.company.legalName, '');
  assert.equal(res2.company.address, '');
  assert.equal(res2.company.fiscalYearStartMonth, 1);
  assert.equal(res2.company.currency, 'USD');
  assert.equal((await svc.listEntries()).length, 0);
  assert.equal((await svc.listUsers()).length, 1);
  const dash2 = await svc.dashboard();
  assert.equal(dash2.totals.assets, 0);
  assert.equal(dash2.totals.equity, 0);
  assert.equal(dash2.equation.balanced, true);
  const info2 = await svc.companySetupInfo();
  assert.equal(info2.hasExistingData, false);

  // Numbering restarts at 1 for a brand-new book.
  const accounts2 = await svc.listAccounts();
  const freshEntry = await svc.createEntry({
    date: '2026-01-15',
    memo: 'First entry again',
    lines: [
      { accountId: accounts2.find((a) => a.number === '1000').id, debit: 1000, credit: 0 },
      { accountId: accounts2.find((a) => a.number === '4000').id, debit: 0, credit: 1000 },
    ],
  });
  assert.equal(freshEntry.entryNo, 1);
});

// ================================================================ validation
test('company setup: invalid input is rejected before anything is deleted', async () => {
  const accounts = await reset();
  await seedActivity(accounts);

  const base = { name: 'Valid Co', ...ADMIN, confirmReplace: true };
  await assert.rejects(svc.setupCompany({ ...base, name: '   ' }), isAppError(400, /name is required/i));
  await assert.rejects(svc.setupCompany({ ...ADMIN, confirmReplace: true }), isAppError(400, /name is required/i));
  await assert.rejects(svc.setupCompany({ ...base, fiscalYearStartMonth: 0 }), isAppError(400, /1-12/));
  await assert.rejects(svc.setupCompany({ ...base, fiscalYearStartMonth: 13 }), isAppError(400, /1-12/));
  await assert.rejects(svc.setupCompany({ ...base, fiscalYearStartMonth: 2.5 }), isAppError(400, /1-12/));
  await assert.rejects(svc.setupCompany({ ...base, fiscalYearStartMonth: 'jan' }), isAppError(400, /1-12/));
  await assert.rejects(svc.setupCompany({ ...base, currency: 'US' }), isAppError(400, /3-letter/));
  await assert.rejects(svc.setupCompany({ ...base, currency: 'US1' }), isAppError(400, /3-letter/));
  await assert.rejects(svc.setupCompany({ ...base, currency: 'USDD' }), isAppError(400, /3-letter/));
  await assert.rejects(svc.setupCompany({ ...base, openingBalance: -1 }), isAppError(400, /non-negative/));
  await assert.rejects(svc.setupCompany({ ...base, openingBalance: 10.5 }), isAppError(400, /non-negative/));
  await assert.rejects(svc.setupCompany({ ...base, openingBalance: 'abc' }), isAppError(400, /non-negative/));
  await assert.rejects(
    svc.setupCompany({ ...base, openingBalance: 1_000_000_000_001 }),
    isAppError(400, /too large/i)
  );
  await assert.rejects(
    svc.setupCompany({ ...base, openingBalance: 100, openingAccountNumber: '1100' }),
    isAppError(400, /Checking \(1000\) or Savings \(1010\)/)
  );
  await assert.rejects(
    svc.setupCompany({ ...base, openingBalance: 100, openingDate: '2026-02-31' }),
    isAppError(400, /not a valid calendar date/)
  );
  await assert.rejects(
    svc.setupCompany({ ...base, openingBalance: 100, openingDate: '01/15/2026' }),
    isAppError(400, /YYYY-MM-DD/)
  );

  // Administrator account validation
  await assert.rejects(svc.setupCompany({ ...base, adminName: '   ' }), isAppError(400, /Administrator name is required/));
  await assert.rejects(svc.setupCompany({ ...base, adminEmail: '' }), isAppError(400, /Administrator email is required/));
  await assert.rejects(svc.setupCompany({ ...base, adminEmail: 'not-an-email' }), isAppError(400, /Administrator email is not valid/));
  await assert.rejects(svc.setupCompany({ ...base, adminPassword: 'short' }), isAppError(400, /Administrator password must be at least 8/));
  await assert.rejects(svc.setupCompany({ ...base, adminPassword: undefined }), isAppError(400, /Administrator password must be at least 8/));
  await assert.rejects(
    svc.setupCompany({ ...base, adminPassword: 'x'.repeat(201) }),
    isAppError(400, /Administrator password must be at most 200/)
  );

  // Failed attempts left the old books and users untouched.
  assert.equal((await svc.getCompany()).name, 'Old Books Inc');
  assert.equal((await svc.listEntries()).length, 1);
  assert.equal((await svc.listCustomers()).length, 1);
  assert.equal((await svc.listAccounts()).length, DEFAULT_ACCOUNTS.length + 1);
  assert.equal((await svc.listImportBatches()).length, 1);
  assert.equal((await svc.listUsers()).length, 2);
  const info = await svc.companySetupInfo();
  assert.equal(info.hasExistingData, true);
  assert.equal(info.counts.entries, 1);
});

// ================================================== opening balance edge cases
test('company setup: opening balance defaults, checking deposits and zero balance', async () => {
  await reset();

  // Checking (1000) is the default bank account and today is the default date.
  const checking = await svc.setupCompany({
    ...ADMIN,
    name: 'Checking Start Co',
    openingBalance: 123456,
  });
  assert.ok(checking.openingEntry);
  assert.match(checking.openingEntry.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(checking.openingEntry.lines.find((l) => l.debit > 0).accountNumber, '1000');
  assert.equal(checking.openingEntry.lines.find((l) => l.credit > 0).accountNumber, '3000');
  // Omitted profile fields fall back to clean defaults.
  assert.equal(checking.company.fiscalYearStartMonth, 1);
  assert.equal(checking.company.currency, 'USD');

  // Zero opening balance means empty books — no journal entry at all.
  const zero = await svc.setupCompany({
    ...ADMIN,
    name: 'Zero Start Co',
    openingBalance: 0,
    confirmReplace: true,
  });
  assert.equal(zero.openingEntry, null);
  assert.equal((await svc.listEntries()).length, 0);
  assert.equal((await svc.dashboard()).totals.cash, 0);

  // Omitted opening balance behaves the same way.
  const omitted = await svc.setupCompany({ ...ADMIN, name: 'Omitted Start Co', confirmReplace: true });
  assert.equal(omitted.openingEntry, null);
  assert.equal((await svc.listEntries()).length, 0);
});
