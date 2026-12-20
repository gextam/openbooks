import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, loadConfig, seed } from '../server/db.js';
import { createService, AppError } from '../server/service.js';
import { createServer } from '../server/http.js';

// Runs against the dedicated MySQL test database (ledgerlite_test).
const config = loadConfig();
config.mysql.database = process.env.LEDGERLITE_TEST_DATABASE || 'ledgerlite_test';

const db = await openDb(config);
const svc = createService(db);
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const server = createServer({ service: svc, publicDir });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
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

const ADMIN = {
  adminName: 'Admin User',
  adminEmail: 'admin@example.com',
  adminPassword: 'password123',
};

async function http(method, p, { body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const sessionSet = setCookies.find((c) => c.startsWith('ob_session='));
  return {
    status: res.status,
    data,
    text,
    headers: res.headers,
    setCookies,
    sessionCookie: sessionSet ? sessionSet.split(';')[0] : null,
  };
}

async function login(email, password = 'password123') {
  const res = await http('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `login ${email}: ${JSON.stringify(res.data)}`);
  return res.sessionCookie;
}

function lineFor(entry, accountId) {
  const line = entry.lines.find((l) => l.accountId === accountId);
  assert.ok(line, `entry #${entry.entryNo} has a line for account ${accountId}`);
  return line;
}

async function createSimpleEntry(accountMap, { date, memo, reference, debitAccount, creditAccount, amount }) {
  return svc.createEntry({
    date, memo, reference,
    lines: [
      { accountId: accountMap.get(debitAccount).id, debit: amount, credit: 0 },
      { accountId: accountMap.get(creditAccount).id, debit: 0, credit: amount },
    ],
  });
}

// ================================================================= voiding
test('journal voiding: manual entries get a dated reversal and stay permanent', async () => {
  await reset();
  const setup = await svc.setupCompany({ ...ADMIN, name: 'SP6 Void Co' });
  const admin = setup.admin;
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));

  const entry = await createSimpleEntry(accounts, {
    date: '2026-04-01', memo: 'Owner draw', reference: 'DRAW-1',
    debitAccount: '3200', creditAccount: '1000', amount: 5000,
  });
  assert.equal(entry.voidedAt, null);
  assert.equal(entry.voidedBy, null);
  assert.equal(entry.reversalEntryId, null);
  assert.equal(entry.reversesEntryId, null);

  const { voidedEntry, reversalEntry } = await svc.voidEntry(entry.id, { userId: admin.id });
  assert.equal(voidedEntry.id, entry.id);
  assert.ok(voidedEntry.voidedAt);
  assert.equal(voidedEntry.voidedBy, admin.id);
  assert.equal(voidedEntry.reversalEntryId, reversalEntry.id);
  assert.equal(voidedEntry.reversesEntryId, null);
  assert.equal(reversalEntry.id, voidedEntry.reversalEntryId);

  assert.equal(reversalEntry.source, 'reversal');
  assert.equal(reversalEntry.reversesEntryId, entry.id);
  assert.equal(reversalEntry.reversalEntryId, null);
  assert.equal(reversalEntry.entryNo, entry.entryNo + 1);
  assert.match(reversalEntry.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(reversalEntry.memo, new RegExp(`Void of entry #${entry.entryNo}`));
  assert.equal(reversalEntry.reference, `VOID #${entry.entryNo}`);
  assert.equal(reversalEntry.total, 5000);
  assert.equal(reversalEntry.lines.length, 2);
  // Debits and credits are swapped (original: Dr Owner's Draw / Cr Checking).
  const revDraw = lineFor(reversalEntry, accounts.get('3200').id);
  const revBank = lineFor(reversalEntry, accounts.get('1000').id);
  assert.equal(revDraw.debit, 0);
  assert.equal(revDraw.credit, 5000);
  assert.equal(revBank.debit, 5000);
  assert.equal(revBank.credit, 0);
  assert.match(revDraw.description, /^Reversal — /);

  // Persisted.
  const reread = await svc.getEntry(entry.id);
  assert.equal(reread.voidedBy, admin.id);
  assert.equal(reread.reversalEntryId, reversalEntry.id);
  const entries = await svc.listEntries();
  assert.equal(entries.length, 2);
  assert.deepEqual(new Set(entries.map((e) => e.id)), new Set([entry.id, reversalEntry.id]));

  // Net effect on the ledger is zero and the trial balance stays balanced.
  const tb = await svc.trialBalance();
  assert.equal(tb.balanced, true);
  for (const num of ['1000', '3200']) {
    const row = tb.rows.find((r) => r.number === num);
    assert.equal(row.debit, 0, `${num} net debit`);
    assert.equal(row.credit, 0, `${num} net credit`);
  }
  const dash = await svc.dashboard();
  assert.equal(dash.equation.balanced, true);
  assert.equal(dash.totals.cash, 0);
  assert.equal(dash.totals.equity, 0);

  // Guards on the voided original and its reversal.
  await assert.rejects(svc.voidEntry(entry.id, { userId: admin.id }), isAppError(409, /already voided/));
  await assert.rejects(svc.voidEntry(reversalEntry.id, { userId: admin.id }), isAppError(400, /Reversal entries cannot be voided/));
  await assert.rejects(svc.deleteEntry(entry.id), isAppError(400, /Voided entries cannot be deleted/));
  await assert.rejects(svc.deleteEntry(reversalEntry.id), isAppError(400, /Reversal entries cannot be deleted/));
  await assert.rejects(svc.voidEntry(999999, { userId: admin.id }), isAppError(404, /Journal entry not found/));

  // Un-voided manual entries can still be deleted normally.
  const temp = await createSimpleEntry(accounts, {
    date: '2026-04-02', memo: 'Mistake', reference: 'M-1',
    debitAccount: '1000', creditAccount: '4000', amount: 700,
  });
  assert.deepEqual(await svc.deleteEntry(temp.id), { deleted: true });
  await assert.rejects(svc.getEntry(temp.id), isAppError(404));

  // Document-sourced entries cannot be voided directly.
  const customer = await svc.createCustomer({ name: 'Void Customer' });
  const item = await svc.createItem({
    name: 'Void Service', type: 'service', unitPrice: 10000,
    incomeAccountId: accounts.get('4000').id,
  });
  const invoice = await svc.createInvoice({
    date: '2026-03-01', customerId: customer.id, lines: [{ itemId: item.id, quantity: 1 }],
  });
  assert.equal(invoice.number, 'INV-1001');
  const invoiceEntry = (await svc.listEntries()).find((e) => e.source === 'invoice');
  assert.ok(invoiceEntry, 'invoice posted a journal entry');
  await assert.rejects(svc.voidEntry(invoiceEntry.id, { userId: admin.id }), isAppError(400, /Only manual journal entries can be voided/));
  assert.equal((await svc.getEntry(invoiceEntry.id)).voidedAt, null);
});

// ============================================================== audit trail
test('audit trail over HTTP: mutations logged with actor, redacted details, filters and role access', async () => {
  await reset();
  const setup = await http('POST', '/api/company/setup', { body: { ...ADMIN, name: 'SP6 Audit Co' } });
  assert.equal(setup.status, 200);
  const adminCookie = setup.sessionCookie;

  // Company setup itself is logged against the new administrator.
  let log = await http('GET', '/api/audit-log', { cookie: adminCookie });
  assert.equal(log.status, 200);
  assert.equal(log.data.entries.length, 1);
  assert.equal(log.data.entries[0].action, 'setup');
  assert.equal(log.data.entries[0].entityType, 'company');
  assert.equal(log.data.entries[0].userEmail, 'admin@example.com');
  assert.match(log.data.entries[0].summary, /SP6 Audit Co/);

  // CRUD through the API is recorded.
  const created = await http('POST', '/api/customers', {
    cookie: adminCookie, body: { name: 'Audit Customer', email: 'audit@example.com' },
  });
  assert.equal(created.status, 200);
  const customerId = created.data.id;
  assert.equal((await http('PUT', `/api/customers/${customerId}`, {
    cookie: adminCookie, body: { name: 'Audit Customer Renamed' },
  })).status, 200);
  assert.equal((await http('DELETE', `/api/customers/${customerId}`, { cookie: adminCookie })).status, 200);

  log = await http('GET', '/api/audit-log?entityType=customer', { cookie: adminCookie });
  assert.equal(log.status, 200);
  assert.equal(log.data.total, 3);
  // Newest first: delete, update, create.
  assert.deepEqual(log.data.entries.map((e) => e.action), ['delete', 'update', 'create']);
  assert.match(log.data.entries[0].summary, new RegExp(`Deleted customer #${customerId}`));
  assert.match(log.data.entries[1].summary, /Updated customer Audit Customer Renamed/);
  assert.match(log.data.entries[2].summary, /Created customer Audit Customer/);
  assert.equal(log.data.entries[2].details.name, 'Audit Customer');
  assert.equal(log.data.entries[2].details.email, 'audit@example.com');
  assert.equal(log.data.entries[2].entityId, String(customerId));
  assert.equal(log.data.entries[2].userId, setup.data.admin.id);

  // Journal post + void are recorded.
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const jeRes = await http('POST', '/api/journal', {
    cookie: adminCookie,
    body: {
      date: '2026-04-03', memo: 'Audit test entry', reference: 'AUD-1',
      lines: [
        { accountId: accounts.get('1000').id, debit: 1000, credit: 0 },
        { accountId: accounts.get('4000').id, debit: 0, credit: 1000 },
      ],
    },
  });
  assert.equal(jeRes.status, 200, JSON.stringify(jeRes.data));
  const je = jeRes.data;
  const voided = await http('POST', `/api/journal/${je.id}/void`, { cookie: adminCookie });
  assert.equal(voided.status, 200);
  assert.equal(voided.data.reversalEntry.source, 'reversal');
  const voidLog = await http('GET', '/api/audit-log?action=void', { cookie: adminCookie });
  assert.equal(voidLog.data.total, 1);
  assert.equal(voidLog.data.entries[0].action, 'void');
  assert.equal(voidLog.data.entries[0].entityType, 'journal_entry');
  assert.equal(voidLog.data.entries[0].entityId, String(je.id));
  assert.match(voidLog.data.entries[0].summary, new RegExp(`Voided journal entry #${je.entryNo} with reversal entry #${voided.data.reversalEntry.entryNo}`));
  const journalCreate = await http('GET', '/api/audit-log?entityType=journal_entry&action=create', { cookie: adminCookie });
  assert.equal(journalCreate.data.total, 1);
  assert.match(journalCreate.data.entries[0].summary, /Posted journal entry #\d+ — Audit test entry/);

  // Passwords never reach the audit details.
  const newUser = await http('POST', '/api/users', {
    cookie: adminCookie,
    body: { name: 'Acc User', email: 'acc@example.com', password: 'supersecret1', role: 'accountant' },
  });
  assert.equal(newUser.status, 200);
  const userLog = await http('GET', '/api/audit-log?entityType=user&action=create', { cookie: adminCookie });
  assert.equal(userLog.data.total, 1);
  assert.equal(userLog.data.entries[0].details.password, '[redacted]');
  assert.equal(userLog.data.entries[0].details.email, 'acc@example.com');
  assert.ok(!JSON.stringify(userLog.data.entries).includes('supersecret1'));
  assert.match(userLog.data.entries[0].summary, /Created user acc@example.com \(accountant\)/);

  // Login/logout are recorded.
  assert.equal((await http('POST', '/api/auth/logout', { cookie: adminCookie })).status, 200);
  const adminCookie2 = await login('admin@example.com');
  assert.equal((await http('POST', '/api/auth/change-password', {
    cookie: adminCookie2, body: { currentPassword: 'password123', newPassword: 'adminpassword2' },
  })).status, 200);
  log = await http('GET', '/api/audit-log?action=login', { cookie: adminCookie2 });
  assert.ok(log.data.total >= 1);
  assert.equal(log.data.entries[0].action, 'login');
  assert.equal((await http('GET', '/api/audit-log?action=logout', { cookie: adminCookie2 })).data.total >= 1, true);
  assert.equal((await http('GET', '/api/audit-log?action=change_password', { cookie: adminCookie2 })).data.entries[0].summary, 'Changed own password');
  const pwdLog = await http('GET', '/api/audit-log?action=change_password', { cookie: adminCookie2 });
  assert.ok(!JSON.stringify(pwdLog.data.entries).includes('adminpassword2'));

  // Pagination / limit.
  const limited = await http('GET', '/api/audit-log?limit=1', { cookie: adminCookie2 });
  assert.equal(limited.data.entries.length, 1);
  assert.ok(limited.data.total > 1);
  const ids = (await http('GET', '/api/audit-log?limit=50', { cookie: adminCookie2 })).data.entries.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'newest first');

  // Role access to the audit log and backups.
  const accountantCookie = await login('acc@example.com', 'supersecret1');
  assert.equal((await http('GET', '/api/audit-log', { cookie: accountantCookie })).status, 200);
  assert.equal((await http('GET', '/api/backup/export', { cookie: accountantCookie })).status, 403);
  assert.equal((await http('POST', '/api/backup/restore', { cookie: accountantCookie, body: {} })).status, 403);
  for (const [role, email] of [['bookkeeper', 'bk@example.com'], ['viewer', 'view@example.com']]) {
    assert.equal((await http('POST', '/api/users', {
      cookie: adminCookie2, body: { name: `${role} user`, email, password: 'password123', role },
    })).status, 200);
    const c = await login(email);
    assert.equal((await http('GET', '/api/audit-log', { cookie: c })).status, 403, `${role} audit-log`);
    assert.equal((await http('GET', '/api/backup/export', { cookie: c })).status, 403, `${role} backup`);
  }
  assert.equal((await http('GET', '/api/audit-log')).status, 401);
  assert.equal((await http('GET', '/api/backup/export')).status, 401);
});

// ====================================================== bank reconciliation
test('bank reconciliation: preview, balance check, completion, history, guards and roles', async () => {
  await reset();
  const setup = await svc.setupCompany({ ...ADMIN, name: 'SP6 Bank Co' });
  const admin = setup.admin;
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const checking = accounts.get('1000');
  const savings = accounts.get('1010');
  const income = accounts.get('4000');
  const rent = accounts.get('6400');

  const dep = await createSimpleEntry(accounts, {
    date: '2026-01-05', memo: 'Customer deposit', reference: 'DEP-1',
    debitAccount: '1000', creditAccount: '4000', amount: 100000,
  });
  const bill = await createSimpleEntry(accounts, {
    date: '2026-01-10', memo: 'January rent', reference: 'RENT-1',
    debitAccount: '6400', creditAccount: '1000', amount: 20000,
  });
  const feb = await createSimpleEntry(accounts, {
    date: '2026-02-03', memo: 'February deposit', reference: 'DEP-2',
    debitAccount: '1000', creditAccount: '4000', amount: 5000,
  });
  const savingsDep = await createSimpleEntry(accounts, {
    date: '2026-01-15', memo: 'Savings deposit', reference: 'SAV-1',
    debitAccount: '1010', creditAccount: '4000', amount: 30000,
  });
  const depLine = lineFor(dep, checking.id);
  const billLine = lineFor(bill, checking.id);
  const febLine = lineFor(feb, checking.id);
  const savingsLine = lineFor(savingsDep, savings.id);

  // Full preview for January: both checking lines cleared against the statement.
  const p1 = await svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 80000,
    clearedLineIds: [depLine.id, billLine.id],
  });
  assert.equal(p1.account.number, '1000');
  assert.equal(p1.statementBalance, 80000);
  assert.equal(p1.beginningBalance, 0);
  assert.equal(p1.selectedTotal, 80000);
  assert.equal(p1.clearedBalance, 80000);
  assert.equal(p1.difference, 0);
  assert.equal(p1.balanced, true);
  assert.equal(p1.bookBalance, 80000);
  assert.equal(p1.outstandingTotal, 0);
  assert.deepEqual(p1.selectedLineIds, [depLine.id, billLine.id]);
  // Only uncleared checking lines dated on/before the statement date are offered.
  assert.equal(p1.lines.length, 2);
  assert.deepEqual(new Set(p1.lines.map((l) => l.id)), new Set([depLine.id, billLine.id]));
  const depView = p1.lines.find((l) => l.id === depLine.id);
  const billView = p1.lines.find((l) => l.id === billLine.id);
  assert.equal(depView.effect, 100000);
  assert.equal(depView.selected, true);
  assert.equal(depView.entryNo, dep.entryNo);
  assert.equal(billView.effect, -20000);
  assert.equal(billView.selected, true);

  // Off by the rent check.
  const p2 = await svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 80000,
    clearedLineIds: [depLine.id],
  });
  assert.equal(p2.clearedBalance, 100000);
  assert.equal(p2.difference, -20000);
  assert.equal(p2.balanced, false);
  assert.equal(p2.selectedTotal, 100000);
  assert.equal(p2.lines.find((l) => l.id === billLine.id).selected, false);

  // Validation guards.
  await assert.rejects(svc.reconciliationPreview({
    accountId: income.id, statementDate: '2026-01-31', statementBalance: 0, clearedLineIds: [],
  }), isAppError(400, /is not a bank account/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 0, clearedLineIds: [savingsLine.id],
  }), isAppError(400, /does not belong to account/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 85000, clearedLineIds: [febLine.id],
  }), isAppError(400, /dated after the statement date/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 0, clearedLineIds: [999999],
  }), isAppError(400, /was not found/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 12.5, clearedLineIds: [],
  }), isAppError(400, /amount in cents/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-02-30', statementBalance: 0, clearedLineIds: [],
  }), isAppError(400, /not a valid calendar date/));
  // clearedLineIds is optional (defaults to none) but must be a list when present.
  const pOmitted = await svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 0,
  });
  assert.deepEqual(pOmitted.selectedLineIds, []);
  assert.equal(pOmitted.clearedBalance, 0);
  assert.equal(pOmitted.difference, 0);
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 0, clearedLineIds: 'nope',
  }), isAppError(400, /must be a list of journal line ids/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: 0, statementDate: '2026-01-31', statementBalance: 0,
  }), isAppError(400, /Choose a bank account/));

  // Unbalanced completion is rejected, balanced completion is stored.
  await assert.rejects(svc.completeReconciliation({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 80000,
    clearedLineIds: [depLine.id],
  }, { userId: admin.id }), isAppError(400, /does not balance/));
  assert.equal((await svc.listReconciliations()).length, 0);

  const first = await svc.completeReconciliation({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 80000,
    clearedLineIds: [depLine.id, billLine.id],
  }, { userId: admin.id });
  assert.equal(first.reconciliation.accountId, checking.id);
  assert.equal(first.reconciliation.accountNumber, '1000');
  assert.equal(first.reconciliation.statementDate, '2026-01-31');
  assert.equal(first.reconciliation.statementBalance, 80000);
  assert.equal(first.reconciliation.beginningBalance, 0);
  assert.equal(first.reconciliation.clearedBalance, 80000);
  assert.equal(first.reconciliation.clearedCount, 2);
  assert.equal(first.reconciliation.completedBy, admin.id);
  assert.equal(first.reconciliation.completedByName, 'Admin User');
  assert.ok(first.reconciliation.completedAt);
  assert.equal(first.reconciliation.status, 'completed');

  // Statement dates must move forward.
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-31', statementBalance: 80000, clearedLineIds: [],
  }), isAppError(400, /after the last completed reconciliation \(2026-01-31\)/));
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-01-15', statementBalance: 0, clearedLineIds: [],
  }), isAppError(400, /after the last completed reconciliation/));
  // Previously cleared lines are no longer selectable / offered.
  const p3 = await svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-02-28', statementBalance: 85000, clearedLineIds: [],
  });
  assert.equal(p3.beginningBalance, 80000);
  assert.equal(p3.bookBalance, 85000);
  assert.equal(p3.clearedBalance, 80000);
  assert.equal(p3.difference, 5000);
  assert.equal(p3.outstandingTotal, 5000);
  assert.deepEqual(p3.lines.map((l) => l.id), [febLine.id]);
  await assert.rejects(svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-02-28', statementBalance: 85000, clearedLineIds: [depLine.id],
  }), isAppError(400, /already cleared in a completed reconciliation/));

  const second = await svc.completeReconciliation({
    accountId: checking.id, statementDate: '2026-02-28', statementBalance: 85000,
    clearedLineIds: [febLine.id],
  }, { userId: admin.id });
  assert.equal(second.reconciliation.beginningBalance, 80000);
  assert.equal(second.reconciliation.clearedCount, 1);

  // Everything cleared: next statement has no open lines and a zero difference.
  const p4 = await svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-03-31', statementBalance: 85000, clearedLineIds: [],
  });
  assert.equal(p4.beginningBalance, 85000);
  assert.equal(p4.beginningBalance + 0, 85000);
  assert.equal(p4.difference, 0);
  assert.equal(p4.lines.length, 0);

  // History lists newest first and can be filtered by account.
  const history = await svc.listReconciliations({ accountId: checking.id });
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((r) => r.statementDate), ['2026-02-28', '2026-01-31']);
  assert.equal(history[0].clearedCount, 1);
  assert.equal(history[1].clearedCount, 2);
  assert.equal((await svc.listReconciliations()).length, 2);
  assert.equal((await svc.listReconciliations({ accountId: savings.id })).length, 0);

  // Only the latest reconciliation for an account can be deleted.
  await assert.rejects(svc.deleteReconciliation(history[1].id), isAppError(400, /Only the latest reconciliation/));
  assert.deepEqual(await svc.deleteReconciliation(history[0].id), { deleted: true });
  await assert.rejects(svc.deleteReconciliation(history[0].id), isAppError(404, /Reconciliation not found/));
  // Its cleared line becomes available again.
  const p5 = await svc.reconciliationPreview({
    accountId: checking.id, statementDate: '2026-03-31', statementBalance: 85000, clearedLineIds: [febLine.id],
  });
  assert.equal(p5.beginningBalance, 80000);
  assert.equal(p5.clearedBalance, 85000);
  assert.equal(p5.difference, 0);
  assert.deepEqual(p5.lines.map((l) => l.id), [febLine.id]);

  // HTTP: viewers can preview but not change; bookkeepers can complete.
  await svc.createUser({ name: 'Viewer User', email: 'view@example.com', password: 'password123', role: 'viewer' });
  await svc.createUser({ name: 'Book Keeper', email: 'bk@example.com', password: 'password123', role: 'bookkeeper' });
  const viewerCookie = await login('view@example.com');
  const bkCookie = await login('bk@example.com');
  const reconBody = {
    accountId: checking.id, statementDate: '2026-03-31', statementBalance: 85000, clearedLineIds: [febLine.id],
  };
  const viewerPreview = await http('POST', '/api/reconciliations/preview', { cookie: viewerCookie, body: reconBody });
  assert.equal(viewerPreview.status, 200);
  assert.equal(viewerPreview.data.balanced, true);
  assert.equal(viewerPreview.data.beginningBalance, 80000);
  assert.equal((await http('POST', '/api/reconciliations', { cookie: viewerCookie, body: reconBody })).status, 403);
  assert.equal((await http('GET', '/api/reconciliations', { cookie: viewerCookie })).status, 200);
  assert.equal((await http('POST', '/api/reconciliations/preview', { body: reconBody })).status, 401);
  const bkComplete = await http('POST', '/api/reconciliations', { cookie: bkCookie, body: reconBody });
  assert.equal(bkComplete.status, 200, JSON.stringify(bkComplete.data));
  assert.equal(bkComplete.data.reconciliation.beginningBalance, 80000);
  assert.equal(bkComplete.data.reconciliation.clearedCount, 1);
  assert.equal(bkComplete.data.reconciliation.completedByName, 'Book Keeper');
  assert.equal((await http('POST', '/api/reconciliations', {
    cookie: bkCookie,
    body: { accountId: savings.id, statementDate: '2026-03-31', statementBalance: 0, clearedLineIds: [] },
  })).status, 200);
});

// ========================================================= backup & restore
test('backup & restore: export, transactional restore, validation and admin-only HTTP', async () => {
  await reset();
  const setup = await svc.setupCompany({ ...ADMIN, name: 'SP6 Backup Co' });
  const admin = setup.admin;
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const customer = await svc.createCustomer({ name: 'Backup Customer', email: 'backup@example.com' });
  const accountant = await svc.createUser({ name: 'Acc User', email: 'acc@example.com', password: 'password123', role: 'accountant' });
  const entry = await createSimpleEntry(accounts, {
    date: '2026-05-01', memo: 'Backup entry', reference: 'BK-1',
    debitAccount: '1000', creditAccount: '4000', amount: 25000,
  });
  await svc.createTerm({ name: 'Net 45', dueDays: 45 });
  await svc.recordAudit({
    userId: admin.id, userName: 'Admin User', userEmail: 'admin@example.com',
    action: 'note', entityType: 'test', entityId: '1', summary: 'Pre-backup audit entry', details: { ok: true },
  });

  // Export structure.
  const backup = await svc.exportBackup();
  assert.equal(backup.format, 'openbooks-backup');
  assert.equal(backup.version, 1);
  assert.ok(backup.exportedAt);
  assert.equal(backup.company.name, 'SP6 Backup Co');
  assert.equal(backup.tables.audit_log.length, 1);
  assert.equal(backup.tables.audit_log[0].summary, 'Pre-backup audit entry');
  assert.equal(backup.tables.users.length, 2);
  assert.equal(backup.tables.customers.length, 1);
  assert.equal(backup.tables.customers[0].name, 'Backup Customer');
  assert.equal(backup.tables.journal_entries.length, 1);
  assert.equal(backup.tables.journal_lines.length, 2);
  assert.equal(backup.tables.accounts.length, 30);
  assert.equal(backup.tables.payment_terms.length, 5);
  assert.equal(backup.tables.sessions, undefined);
  assert.equal(backup.counts.customers, 1);
  assert.ok(backup.tables.users.every((u) => u.password_hash && u.password_hash.startsWith('scrypt$')));

  // Mutate everything after the backup.
  await svc.updateCompany({ name: 'Changed Company' });
  await svc.createCustomer({ name: 'After Backup Customer' });
  await svc.createEntry({
    date: '2026-05-02', memo: 'After backup entry',
    lines: [
      { accountId: accounts.get('1000').id, debit: 9000, credit: 0 },
      { accountId: accounts.get('4000').id, debit: 0, credit: 9000 },
    ],
  });
  const tempUser = await svc.createUser({ name: 'Temp User', email: 'temp@example.com', password: 'password123', role: 'viewer' });
  await svc.voidEntry(entry.id, { userId: admin.id });
  assert.equal((await svc.getCompany()).name, 'Changed Company');
  assert.equal((await svc.getCompany()).id, 1);
  assert.equal((await svc.listUsers()).length, 3);
  assert.equal(backup.tables.users.length, 2);

  // Validation before anything is changed.
  await assert.rejects(svc.restoreBackup({ backup }), isAppError(409, /Confirm to continue/));
  await assert.rejects(svc.restoreBackup({ backup, confirm: 1 }), isAppError(409, /Confirm to continue/));
  await assert.rejects(svc.restoreBackup({ confirm: true }), isAppError(400, /Backup payload is required/));
  await assert.rejects(svc.restoreBackup({ backup: { ...backup, format: 'other' }, confirm: true }), isAppError(400, /Unsupported backup file format/));
  await assert.rejects(svc.restoreBackup({ backup: { ...backup, version: 99 }, confirm: true }), isAppError(400, /Unsupported backup version/));
  await assert.rejects(svc.restoreBackup({ backup: { ...backup, company: null }, confirm: true }), isAppError(400, /missing the company record/));
  await assert.rejects(svc.restoreBackup({ backup: { ...backup, tables: null }, confirm: true }), isAppError(400, /missing table data/));
  await assert.rejects(svc.restoreBackup({
    backup: { ...backup, tables: { ...backup.tables, customers: 'nope' } }, confirm: true,
  }), isAppError(400, /must be a list of rows/));
  await assert.rejects(svc.restoreBackup({
    backup: { ...backup, tables: { ...backup.tables, customers: ['bad'] } }, confirm: true,
  }), isAppError(400, /contains an invalid row/));
  const noAdmin = structuredClone(backup);
  for (const u of noAdmin.tables.users) u.is_active = 0;
  await assert.rejects(svc.restoreBackup({ backup: noAdmin, confirm: true }), isAppError(400, /at least one active administrator/));
  // Nothing changed by the failed validations.
  assert.equal((await svc.getCompany()).name, 'Changed Company');
  assert.equal((await svc.listUsers()).length, 3);
  assert.equal((await svc.listCustomers()).length, 2);

  // HTTP export is admin-only and sends a JSON attachment.
  const adminCookie = await login('admin@example.com');
  const accountantCookie = await login('acc@example.com');
  const exported = await http('GET', '/api/backup/export', { cookie: adminCookie });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type') || '', /application\/json/);
  assert.match(exported.headers.get('content-disposition') || '', /attachment; filename="openbooks-backup-\d{8}T\d{6}Z\.json"/);
  const exportedJson = JSON.parse(exported.text);
  assert.equal(exportedJson.format, 'openbooks-backup');
  assert.equal(exportedJson.company.name, 'Changed Company');
  assert.equal(exportedJson.tables.customers.length, 2);
  assert.equal((await http('GET', '/api/backup/export', { cookie: accountantCookie })).status, 403);
  assert.equal((await http('GET', '/api/backup/export')).status, 401);

  // A restore with a bad payload over HTTP keeps the books intact.
  const badRestore = await http('POST', '/api/backup/restore', {
    cookie: adminCookie, body: { backup: { format: 'nope' }, confirm: true },
  });
  assert.equal(badRestore.status, 400);
  assert.equal((await svc.getCompany()).name, 'Changed Company');
  assert.equal((await http('POST', '/api/backup/restore', { cookie: accountantCookie, body: { backup, confirm: true } })).status, 403);

  // Restoring over HTTP replaces the data and signs the restored admin in again.
  // Create a session for the temp user first to show sessions are cleared.
  const tempLogin = await svc.authenticate('temp@example.com', 'password123');
  assert.ok(await svc.getSessionUser(tempLogin.token));
  const restored = await http('POST', '/api/backup/restore', {
    cookie: adminCookie, body: { backup, confirm: true },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.data));
  assert.equal(restored.data.user.email, 'admin@example.com');
  assert.equal(restored.data.user.role, 'admin');
  assert.equal(restored.data.user.passwordHash, undefined);
  assert.equal(restored.data.restored.company.name, 'SP6 Backup Co');
  assert.equal(restored.data.restored.counts.customers, 1);
  assert.equal(restored.data.restored.counts.users, 2);
  assert.ok(restored.sessionCookie, 'fresh session cookie issued');

  // Data is back to the exported snapshot.
  assert.equal((await svc.getCompany()).name, 'SP6 Backup Co');
  assert.equal((await svc.getCompany()).id, 1);
  assert.equal((await svc.getCompany()).currency, 'USD');
  const customersAfter = await svc.listCustomers();
  assert.equal(customersAfter.length, 1);
  assert.equal(customersAfter[0].name, 'Backup Customer');
  assert.equal(customersAfter[0].email, 'backup@example.com');
  const usersAfter = await svc.listUsers();
  assert.equal(usersAfter.length, 2);
  assert.deepEqual(new Set(usersAfter.map((u) => u.email)), new Set(['admin@example.com', 'acc@example.com']));
  assert.equal(usersAfter.some((u) => u.email === 'temp@example.com'), false);
  assert.ok((await svc.listTerms()).some((t) => t.name === 'Net 45' && t.dueDays === 45));
  const entriesAfter = await svc.listEntries();
  assert.equal(entriesAfter.length, 1);
  assert.equal(entriesAfter[0].id, entry.id);
  assert.equal(entriesAfter[0].voidedAt, null);
  assert.equal(entriesAfter[0].reference, 'BK-1');
  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totals.debit, 25000);
  assert.equal(tb.totals.credit, 25000);
  // New IDs continue after the restored rows.
  const next = await svc.createCustomer({ name: 'Post-restore Customer' });
  assert.ok(next.id > customer.id);
  assert.equal((await svc.updateCompany({ name: 'SP6 Backup Co' })).name, 'SP6 Backup Co');
  // Clean up the post-restore customer for the remaining assertions? not needed.

  // Sessions: old cookies/tokens were cleared, only the freshly issued one works.
  assert.equal(await svc.getSessionUser(tempLogin.token), null);
  assert.equal((await http('GET', '/api/auth/me', { cookie: adminCookie })).data.authenticated, false);
  const me = await http('GET', '/api/auth/me', { cookie: restored.sessionCookie });
  assert.equal(me.status, 200);
  assert.equal(me.data.authenticated, true);
  assert.equal(me.data.user.email, 'admin@example.com');
  // Restored users keep their passwords (old password still works after restore).
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'acc@example.com', password: 'password123' } })).status, 200);

  // The restore itself is in the audit trail, and the pre-backup audit row survived the restore.
  const auditLog = await http('GET', '/api/audit-log', { cookie: restored.sessionCookie });
  assert.equal(auditLog.status, 200);
  assert.ok(auditLog.data.entries.some((e) => e.action === 'restore' && e.entityType === 'backup' && e.userEmail === 'admin@example.com'));
  assert.ok(auditLog.data.entries.some((e) => e.action === 'note' && e.summary === 'Pre-backup audit entry' && e.userEmail === 'admin@example.com'));
  // Pre-backup note + the restore itself + the accountant's sign-in just above.
  assert.equal(auditLog.data.total, 3);
  assert.equal(tempUser.id > 0, true);
});
