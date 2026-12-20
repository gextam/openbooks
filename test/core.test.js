import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, loadConfig, seed, DEFAULT_ACCOUNTS } from '../server/db.js';
import { createService, AppError } from '../server/service.js';

// Tests run against the dedicated MySQL test database (ledgerlite_test),
// never the live ledgerlite database.
const config = loadConfig();
config.mysql.database = process.env.LEDGERLITE_TEST_DATABASE || 'ledgerlite_test';

const db = await openDb(config);
const svc = createService(db);
let byNumber;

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
  byNumber = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
}

const D = (dollars) => dollars * 100;
const isAppError = (status, pattern) => (err) =>
  err instanceof AppError && err.status === status && (!pattern || pattern.test(err.message));

test('seeds default chart of accounts and company', async () => {
  await reset();
  const accounts = await svc.listAccounts();
  assert.equal(accounts.length, DEFAULT_ACCOUNTS.length);
  assert.ok(accounts.every((a) => a.balance === 0 && a.isActive));
  const company = await svc.getCompany();
  assert.equal(company.name, 'My Company');
  assert.equal(company.currency, 'USD');

  // seed is idempotent
  await seed(db);
  assert.equal((await svc.listAccounts()).length, DEFAULT_ACCOUNTS.length);
});

test('creates a balanced journal entry and computes trial balance', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');

  const entry = await svc.createEntry({
    date: '2026-01-15',
    memo: 'Cash sale',
    reference: 'INV-001',
    lines: [
      { accountId: checking.id, debit: D(1000) },
      { accountId: sales.id, credit: D(1000) },
    ],
  });
  assert.equal(entry.entryNo, 1);
  assert.equal(entry.total, D(1000));
  assert.equal(entry.lines.length, 2);
  assert.equal(entry.lines[0].accountNumber, '1000');

  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totals.debit, D(1000));
  assert.equal(tb.totals.credit, D(1000));

  const checkingRow = tb.rows.find((r) => r.accountId === checking.id);
  const salesRow = tb.rows.find((r) => r.accountId === sales.id);
  assert.equal(checkingRow.debit, D(1000));
  assert.equal(checkingRow.credit, 0);
  assert.equal(salesRow.credit, D(1000));
  assert.equal(salesRow.debit, 0);

  // Trial balance as of a date before the entry shows zero activity
  const tbBefore = await svc.trialBalance('2026-01-14');
  assert.equal(tbBefore.totals.debit, 0);
  assert.equal(tbBefore.totals.credit, 0);
  assert.equal(tbBefore.balanced, true);
});

test('signed account balances follow normal balance rules', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');
  const rent = byNumber.get('6400');

  await svc.createEntry({
    date: '2026-02-01',
    lines: [
      { accountId: checking.id, debit: D(5000) },
      { accountId: sales.id, credit: D(5000) },
    ],
  });
  await svc.createEntry({
    date: '2026-02-05',
    lines: [
      { accountId: rent.id, debit: D(1200) },
      { accountId: checking.id, credit: D(1200) },
    ],
  });

  const accounts = await svc.listAccounts();
  const bal = (n) => accounts.find((a) => a.number === n).balance;
  assert.equal(bal('1000'), D(3800)); // asset: debit-normal
  assert.equal(bal('4000'), D(5000)); // income: credit-normal
  assert.equal(bal('6400'), D(1200)); // expense: debit-normal
  assert.equal(accounts.find((a) => a.number === '1000').hasActivity, true);
  assert.equal(accounts.find((a) => a.number === '1010').hasActivity, false);
});

test('rejects out-of-balance entries', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-03-01',
      lines: [
        { accountId: checking.id, debit: D(100) },
        { accountId: sales.id, credit: D(90) },
      ],
    }),
    isAppError(400, /out of balance/i)
  );
  assert.equal((await svc.listEntries()).length, 0);
});

test('rejects malformed lines, dates and inactive accounts', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');

  // both debit and credit on one line
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-03-01',
      lines: [
        { accountId: checking.id, debit: D(50), credit: D(50) },
        { accountId: sales.id, credit: D(50) },
      ],
    }),
    isAppError(400, /not both/i)
  );

  // zero amounts
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-03-01',
      lines: [
        { accountId: checking.id, debit: 0 },
        { accountId: sales.id, credit: 0 },
      ],
    }),
    isAppError(400)
  );

  // single line
  await assert.rejects(
    () => svc.createEntry({ date: '2026-03-01', lines: [{ accountId: checking.id, debit: D(10) }] }),
    isAppError(400, /two lines/i)
  );

  // fractional cents are rejected
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-03-01',
      lines: [
        { accountId: checking.id, debit: 10.5 },
        { accountId: sales.id, credit: 10.5 },
      ],
    }),
    isAppError(400)
  );

  // bad date
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-02-30',
      lines: [
        { accountId: checking.id, debit: D(10) },
        { accountId: sales.id, credit: D(10) },
      ],
    }),
    isAppError(400, /valid calendar date/i)
  );

  // unknown account
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-03-01',
      lines: [
        { accountId: 999999, debit: D(10) },
        { accountId: sales.id, credit: D(10) },
      ],
    }),
    isAppError(400, /does not exist/i)
  );

  // inactive account
  await svc.updateAccount(checking.id, { isActive: false });
  await assert.rejects(
    () => svc.createEntry({
      date: '2026-03-01',
      lines: [
        { accountId: checking.id, debit: D(10) },
        { accountId: sales.id, credit: D(10) },
      ],
    }),
    isAppError(400, /inactive/i)
  );
});

test('entry numbers increment and deleting an entry restores balances', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');
  const make = () => svc.createEntry({
    date: '2026-04-01',
    lines: [
      { accountId: checking.id, debit: D(250) },
      { accountId: sales.id, credit: D(250) },
    ],
  });

  const e1 = await make();
  const e2 = await make();
  assert.equal(e1.entryNo, 1);
  assert.equal(e2.entryNo, 2);

  const del = await svc.deleteEntry(e1.id);
  assert.equal(del.deleted, true);
  assert.equal((await svc.listEntries()).length, 1);

  const accounts = await svc.listAccounts();
  assert.equal(accounts.find((a) => a.number === '1000').balance, D(250));
  assert.equal(accounts.find((a) => a.number === '4000').balance, D(250));
  await assert.rejects(() => svc.deleteEntry(999999), isAppError(404));
});

test('account CRUD rules: duplicates, activity protection, type change guard', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');

  await assert.rejects(
    () => svc.createAccount({ number: '1000', name: 'Dup', type: 'asset' }),
    isAppError(409)
  );
  await assert.rejects(
    () => svc.createAccount({ number: '1999', name: '', type: 'asset' }),
    isAppError(400)
  );
  await assert.rejects(
    () => svc.createAccount({ number: '1999', name: 'Bad', type: 'banana' }),
    isAppError(400)
  );
  await assert.rejects(
    () => svc.createAccount({ number: '1999', name: 'BadSub', type: 'asset', subtype: 'ap' }),
    isAppError(400)
  );

  const created = await svc.createAccount({ number: '1999', name: 'Petty Cash', type: 'asset', subtype: 'bank' });
  assert.equal(created.name, 'Petty Cash');
  assert.equal(created.subtype, 'bank');

  const renamed = await svc.updateAccount(created.id, { name: 'Cash Box' });
  assert.equal(renamed.name, 'Cash Box');
  assert.equal(renamed.number, '1999');

  await svc.createEntry({
    date: '2026-05-01',
    lines: [
      { accountId: checking.id, debit: D(10) },
      { accountId: sales.id, credit: D(10) },
    ],
  });

  await assert.rejects(() => svc.deleteAccount(checking.id), isAppError(409));
  await assert.rejects(
    () => svc.updateAccount(checking.id, { type: 'liability' }),
    isAppError(409)
  );

  // unused account can be deleted
  const del = await svc.deleteAccount(created.id);
  assert.equal(del.deleted, true);
  await assert.rejects(() => svc.getAccount(created.id), isAppError(404));
});

test('general ledger shows opening, running balance and closing', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');
  const rent = byNumber.get('6400');

  await svc.createEntry({
    date: '2026-01-10',
    memo: 'Sale A',
    lines: [
      { accountId: checking.id, debit: D(1000) },
      { accountId: sales.id, credit: D(1000) },
    ],
  });
  await svc.createEntry({
    date: '2026-02-15',
    memo: 'Rent',
    lines: [
      { accountId: rent.id, debit: D(300) },
      { accountId: checking.id, credit: D(300) },
    ],
  });
  await svc.createEntry({
    date: '2026-03-20',
    memo: 'Sale B',
    lines: [
      { accountId: checking.id, debit: D(200) },
      { accountId: sales.id, credit: D(200) },
    ],
  });

  // Full ledger
  const full = await svc.generalLedger(checking.id);
  assert.equal(full.opening, 0);
  assert.equal(full.lines.length, 3);
  assert.deepEqual(full.lines.map((l) => l.balance), [D(1000), D(700), D(900)]);
  assert.equal(full.closing, D(900));

  // Period ledger: March only -> opening should be 700 from Jan+Feb
  const march = await svc.generalLedger(checking.id, '2026-03-01', '2026-03-31');
  assert.equal(march.opening, D(700));
  assert.equal(march.lines.length, 1);
  assert.equal(march.lines[0].balance, D(900));
  assert.equal(march.closing, D(900));

  // Credit-normal account: income running balance goes up on credits
  const incomeLedger = await svc.generalLedger(sales.id);
  assert.equal(incomeLedger.lines[0].balance, D(1000));
  assert.equal(incomeLedger.lines[1].balance, D(1200));
  assert.equal(incomeLedger.closing, D(1200));

  await assert.rejects(
    () => svc.generalLedger(checking.id, '2026-05-01', '2026-04-01'),
    isAppError(400)
  );
});

test('dashboard totals satisfy the accounting equation', async () => {
  await reset();
  const checking = byNumber.get('1000');
  const sales = byNumber.get('4000');
  const rent = byNumber.get('6400');
  const cc = byNumber.get('2300');
  const equity = byNumber.get('3000');

  // Owner invests 10,000
  await svc.createEntry({
    date: '2026-01-01',
    memo: 'Owner investment',
    lines: [
      { accountId: checking.id, debit: D(10000) },
      { accountId: equity.id, credit: D(10000) },
    ],
  });
  // Sale on account 2,000
  await svc.createEntry({
    date: '2026-01-05',
    memo: 'Invoice 1001',
    lines: [
      { accountId: byNumber.get('1100').id, debit: D(2000) },
      { accountId: sales.id, credit: D(2000) },
    ],
  });
  // Pay rent by credit card 500
  await svc.createEntry({
    date: '2026-01-06',
    memo: 'Rent',
    lines: [
      { accountId: rent.id, debit: D(500) },
      { accountId: cc.id, credit: D(500) },
    ],
  });

  const d = await svc.dashboard();
  assert.equal(d.totals.assets, D(12000));       // 10000 cash + 2000 AR
  assert.equal(d.totals.cash, D(10000));          // only bank accounts
  assert.equal(d.totals.liabilities, D(500));
  assert.equal(d.totals.equity, D(10000));
  assert.equal(d.totals.income, D(2000));
  assert.equal(d.totals.expenses, D(500));
  assert.equal(d.totals.netIncome, D(1500));
  assert.equal(d.equation.balanced, true);        // 12000 = 500 + 10000 + 1500
  assert.equal(d.counts.entries, 3);
  assert.equal(d.recent.length, 3);
  assert.equal(d.recent[0].entryNo, 3);           // most recent first
});

test('company settings update with validation', async () => {
  await reset();
  const updated = await svc.updateCompany({ name: 'Acme LLC', fiscalYearStartMonth: 4, currency: 'eur' });
  assert.equal(updated.name, 'Acme LLC');
  assert.equal(updated.fiscalYearStartMonth, 4);
  assert.equal(updated.currency, 'EUR');
  await assert.rejects(() => svc.updateCompany({ name: '   ' }), isAppError(400));
  await assert.rejects(() => svc.updateCompany({ fiscalYearStartMonth: 13 }), isAppError(400));
  await assert.rejects(() => svc.updateCompany({ currency: 'USDD' }), isAppError(400));
});
