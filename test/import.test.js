import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, loadConfig, seed } from '../server/db.js';
import { createService, AppError } from '../server/service.js';
import {
  parseCsv, parseIif, parseImportDate, parseCents, parseBool,
  mapAccountType, itemTypeFromQuickBooks, autoMapFields, detectCsvKind,
} from '../server/import.js';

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

const iif = (...lines) => lines.join('\n');

// ============================================================ pure helpers
test('import helpers: CSV/IIF parsing, dates, cents, types, auto-mapping', () => {
  // --- CSV: quoted fields, escaped quotes, CRLF, embedded newline, dedupe/extra cells
  const csv = parseCsv('Name,Note,Name\r\n"Smith, Co","He said ""hi""",x\r\n"Line1\nLine2",ok,y,extra\r\n');
  assert.equal(csv.delimiter, ',');
  assert.deepEqual(csv.headers, ['Name', 'Note', 'Name (2)']);
  assert.equal(csv.rows.length, 2);
  assert.equal(csv.rows[0].line, 2);
  assert.equal(csv.rows[0].values.Name, 'Smith, Co');
  assert.equal(csv.rows[0].values.Note, 'He said "hi"');
  assert.equal(csv.rows[1].line, 3);
  assert.equal(csv.rows[1].values.Name, 'Line1\nLine2');
  assert.ok(csv.warnings.some((w) => /more values than headers/.test(w)));

  // semicolon-delimited is detected
  const semi = parseCsv('a;b\n1;2\n');
  assert.equal(semi.delimiter, ';');
  assert.deepEqual(semi.rows[0].values, { a: '1', b: '2' });

  // --- IIF: sections, TRNS/SPL pairing, ignored HDR rows, unknown section warning
  const iifText = iif(
    '!HDR\tPROD\tVER',
    'HDR\t"LedgerLite"\t"1"',
    '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
    'ACCNT\t"Petty Cash"\t"BANK"\t"1020"',
    '!TRNS\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO',
    '!SPL\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tDOCNUM\tMEMO',
    'TRNS\t"GENERAL JOURNAL"\t"01/15/2026"\t"Checking"\t"100.00"\t"GJ-1"\t"Move cash"',
    'SPL\t"GENERAL JOURNAL"\t"01/15/2026"\t"Savings"\t"-100.00"\t"GJ-1"\t"Move cash"',
    'ENDTRNS',
    '!MYSTERY\tA\tB',
    'MYSTERY\t1\t2',
  );
  const parsed = parseIif(iifText);
  const byKind = new Map(parsed.sections.map((s) => [s.kind, s]));
  assert.equal(byKind.get('accounts').rows.length, 1);
  assert.equal(byKind.get('accounts').rows[0].values.NAME, 'Petty Cash');
  assert.equal(byKind.get('journal').rows.length, 1);
  const txn = byKind.get('journal').rows[0];
  assert.equal(txn.values.ACCNT, 'Checking');
  assert.equal(txn.values.AMOUNT, '100.00');
  assert.equal(txn.lines.length, 1);
  assert.equal(txn.lines[0].values.ACCNT, 'Savings');
  assert.equal(txn.lines[0].values.AMOUNT, '-100.00');
  // HDR data row is silently ignored; only the unknown section warns
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /!MYSTERY/);

  // --- dates
  assert.equal(parseImportDate('2026-01-15'), '2026-01-15');
  assert.equal(parseImportDate('2026-03-04T10:00:00'), '2026-03-04');
  assert.equal(parseImportDate('1/5/2026'), '2026-01-05');
  assert.equal(parseImportDate("'01/15/26'"), '2026-01-15');
  assert.equal(parseImportDate('2026/02/28'), '2026-02-28');
  assert.equal(parseImportDate('13/01/2026'), null);
  assert.equal(parseImportDate('2026-02-30'), null);
  assert.equal(parseImportDate('not a date'), null);
  assert.equal(parseImportDate(''), null);

  // --- cents
  assert.equal(parseCents('1,234.56'), 123456);
  assert.equal(parseCents('$99.9'), 9990);
  assert.equal(parseCents('(45.00)'), -4500);
  assert.equal(parseCents('-12.30'), -1230);
  assert.equal(parseCents('12.30-'), -1230);
  assert.equal(parseCents('0'), 0);
  assert.equal(parseCents(''), null);
  assert.ok(Number.isNaN(parseCents('abc')));
  assert.ok(Number.isNaN(parseCents('1.2.3')));

  // --- booleans
  assert.equal(parseBool('Yes'), true);
  assert.equal(parseBool('N'), false);
  assert.equal(parseBool('inactive'), false);
  assert.equal(parseBool(''), null);

  // --- QuickBooks account / item types
  const bank = mapAccountType('BANK', '');
  assert.deepEqual([bank.type, bank.subtype], ['asset', 'bank']);
  const ar = mapAccountType('Accounts Receivable (A/R)', '');
  assert.deepEqual([ar.type, ar.subtype], ['asset', 'ar']);
  const ap = mapAccountType('Accounts Payable (A/P)', '');
  assert.deepEqual([ap.type, ap.subtype], ['liability', 'ap']);
  const oca = mapAccountType('Other Current Asset', 'Other Current Assets');
  assert.deepEqual([oca.type, oca.subtype], ['asset', 'other_current_asset']);
  const cogs = mapAccountType('Cost of Goods Sold', '');
  assert.deepEqual([cogs.type, cogs.subtype], ['expense', 'cogs']);
  const fee = mapAccountType('Expense', 'Bank Charges');
  assert.deepEqual([fee.type, fee.subtype], ['expense', 'expense']);
  assert.equal(mapAccountType('ALIEN', ''), null);
  assert.equal(itemTypeFromQuickBooks('SERV'), 'service');
  assert.equal(itemTypeFromQuickBooks('PART'), 'product');
  assert.equal(itemTypeFromQuickBooks('Non-Inventory'), 'product');
  assert.equal(itemTypeFromQuickBooks('Service'), 'service');
  assert.equal(itemTypeFromQuickBooks('Weird'), null);

  // --- auto mapping & detection
  const mapping = autoMapFields('customers', ['Customer', 'Company Name', 'E-mail', 'Billing Address 1', 'Terms']);
  assert.equal(mapping.name, 'Customer');
  assert.equal(mapping.companyName, 'Company Name');
  assert.equal(mapping.email, 'E-mail');
  assert.equal(mapping.billingAddress, 'Billing Address 1');
  assert.equal(mapping.terms, 'Terms');
  assert.equal(mapping.notes, undefined);

  assert.equal(detectCsvKind(['Journal No.', 'Journal Date', 'Account', 'Debit', 'Credit', 'Entry Memo']), 'journal');
  assert.equal(detectCsvKind(['Account Name', 'Account Type', 'Detail Type']), 'accounts');
  assert.equal(detectCsvKind(['Product/Service Name', 'Type', 'SKU', 'Sales Price', 'Income Account']), 'items');
  assert.equal(detectCsvKind(['Vendor', 'Company Name', 'Email']), 'vendors');
  assert.equal(detectCsvKind(['Customer', 'Company Name', 'Email']), 'customers');
  assert.equal(detectCsvKind(['Foo', 'Bar']), null);
});

// ============================================================ IIF end-to-end
test('IIF import: accounts, terms, customers, vendors, items and journal entries (preview → commit → re-import)', async () => {
  await reset();
  const content = iif(
    '!HDR\tPROD\tVER\tREL\tIIFVER\tDATE\tTIME\tACCNTNT',
    'HDR\t"LedgerLite"\t""\t""\t"1"\t"2026-01-31"\t"12:00:00"\t""',
    '!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM',
    'ACCNT\t"Petty Cash"\t"BANK"\t"Cash on hand"\t"1020"',
    'ACCNT\t"Consulting Income"\t"INC"\t"Consulting revenue"\t"4150"',
    'ACCNT\t"Savings Copy"\t"BANK"\t"Duplicate number"\t"1000"',
    'ACCNT\t"Cash Drawer"\t"BANK"\t"Register cash"\t""',
    'ACCNT\t"Weird Account"\t"ALIEN"\t""\t""',
    '!TERMS\tNAME\tDUEDAYS',
    'TERMS\t"Net 45"\t45',
    'TERMS\t"Net 30"\t30',
    '!CUST\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tTERMS\tBILLADDR1\tBILLADDR2\tSHIPADDR1',
    'CUST\t"Harbor Cafe"\t"Harbor Cafe LLC"\t"ap@harborcafe.example"\t"555-0142"\t"Net 30"\t"12 Dock St"\t"Portland, OR 97201"\t"12 Dock St"',
    'CUST\t"Harbor Cafe"\t""\t""\t""\t""\t""\t""\t""',
    'CUST\t"Bad Email Co"\t""\t"not-an-email"\t""\t""\t""\t""\t""',
    '!VEND\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tTERMS\tADDR1',
    'VEND\t"Coastal Paper Co"\t"Coastal Paper LLC"\t"orders@coastalpaper.example"\t"555-0177"\t"Net 15"\t"88 Mill Rd"',
    '!INVITEM\tNAME\tINVITEMTYPE\tPRICE\tCOST\tACCNT\tDESC',
    'INVITEM\t"Bookkeeping - monthly"\t"SERV"\t"450.00"\t"0"\t"Consulting Income"\t"Monthly bookkeeping"',
    'INVITEM\t"Widget Pro"\t"PART"\t"89.50"\t"41.25"\t"No Such Income"\t"Bad income account"',
    'INVITEM\t"Bad Price"\t"SERV"\t"-5"\t"0"\t"Consulting Income"\t""',
    'INVITEM\t"Mystery Item"\t"WEIRD"\t"10"\t"0"\t"Consulting Income"\t""',
    '!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO',
    '!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO',
    'TRNS\t"1"\t"GENERAL JOURNAL"\t"01/15/2026"\t"Checking"\t""\t"1,250.00"\t"GJ-101"\t"Opening balance transfer"',
    'SPL\t"2"\t"GENERAL JOURNAL"\t"01/15/2026"\t"Savings"\t""\t"-1,250.00"\t"GJ-101"\t"Opening balance transfer"',
    'ENDTRNS',
    'TRNS\t"3"\t"GENERAL JOURNAL"\t"01/15/2026"\t"Checking"\t""\t"1,250.00"\t"GJ-101"\t"Opening balance transfer"',
    'SPL\t"4"\t"GENERAL JOURNAL"\t"01/15/2026"\t"Savings"\t""\t"-1,250.00"\t"GJ-101"\t"Opening balance transfer"',
    'ENDTRNS',
    'TRNS\t"5"\t"GENERAL JOURNAL"\t"2026-01-20"\t"Petty Cash"\t""\t"200.00"\t"GJ-102"\t"Petty cash float"',
    'SPL\t"6"\t"GENERAL JOURNAL"\t"2026-01-20"\t"Checking"\t""\t"-200.00"\t"GJ-102"\t"Petty cash float"',
    'ENDTRNS',
    'TRNS\t"7"\t"GENERAL JOURNAL"\t"2026-01-21"\t"Checking"\t""\t"100.00"\t"GJ-103"\t"Out of balance"',
    'SPL\t"8"\t"GENERAL JOURNAL"\t"2026-01-21"\t"Savings"\t""\t"-50.00"\t"GJ-103"\t"Out of balance"',
    'ENDTRNS',
    'TRNS\t"9"\t"GENERAL JOURNAL"\t"2026-01-22"\t"Nowhere"\t""\t"100.00"\t"GJ-104"\t"Missing account"',
    'SPL\t"10"\t"GENERAL JOURNAL"\t"2026-01-22"\t"Savings"\t""\t"-100.00"\t"GJ-104"\t"Missing account"',
    'ENDTRNS',
    'TRNS\t"11"\t"GENERAL JOURNAL"\t"2026-01-25"\t"Checking"\t""\t"75.00"\t""\t"Bank fee reversal"',
    'SPL\t"12"\t"GENERAL JOURNAL"\t"2026-01-25"\t"Savings"\t""\t"-75.00"\t""\t"Bank fee reversal"',
    'ENDTRNS',
    'TRNS\t"13"\t"GENERAL JOURNAL"\t"2026-01-25"\t"Checking"\t""\t"75.00"\t""\t"Bank fee reversal"',
    'SPL\t"14"\t"GENERAL JOURNAL"\t"2026-01-25"\t"Savings"\t""\t"-75.00"\t""\t"Bank fee reversal"',
    'ENDTRNS',
  );

  const preview = await svc.previewImport({ format: 'iif', filename: 'desktop.iif', content });
  assert.equal(preview.format, 'iif');
  assert.equal(preview.filename, 'desktop.iif');
  const sec = new Map(preview.sections.map((s) => [s.kind, s]));

  // per-section counts
  assert.deepEqual(sec.get('terms').counts, { create: 1, skip: 1, error: 0 });
  assert.deepEqual(sec.get('accounts').counts, { create: 3, skip: 1, error: 1 });
  assert.deepEqual(sec.get('customers').counts, { create: 1, skip: 1, error: 1 });
  assert.deepEqual(sec.get('vendors').counts, { create: 1, skip: 0, error: 0 });
  assert.deepEqual(sec.get('items').counts, { create: 2, skip: 0, error: 2 });
  assert.deepEqual(sec.get('journal').counts, { create: 3, skip: 2, error: 2 });
  assert.deepEqual(preview.summary, { create: 11, skip: 5, error: 6, total: 22 });

  // preview rows carry human-readable reasons (and never the raw data payload)
  const findRow = (kind, re) => sec.get(kind).rows.find((r) => re.test(r.label));
  assert.match(findRow('accounts', /Savings Copy/).messages.join(' '), /already exists/);
  assert.match(findRow('accounts', /Cash Drawer/).messages.join(' '), /assigned automatically/);
  assert.match(findRow('accounts', /Weird Account/).messages.join(' '), /Unknown account type/);
  assert.match(findRow('items', /Widget Pro/).messages.join(' '), /was not found/);
  assert.match(findRow('items', /Bad Price/).messages.join(' '), /non-negative/);
  assert.match(findRow('items', /Mystery Item/).messages.join(' '), /not recognized/);
  const dupJournal = sec.get('journal').rows.find((r) => r.status === 'skip' && /GJ-101/.test(r.label));
  assert.match(dupJournal.messages.join(' '), /already been imported/);
  const createdJournal = sec.get('journal').rows.find((r) => r.status === 'create' && /GJ-101/.test(r.label));
  assert.match(createdJournal.label, /GJ-101 · \$1250\.00/);
  assert.match(createdJournal.messages.join(' '), /2 lines/);
  const unbalanced = sec.get('journal').rows.find((r) => r.status === 'error' && /GJ-103/.test(r.label));
  assert.match(unbalanced.messages.join(' '), /out of balance/);
  assert.equal(preview.sections.every((s) => s.rows.every((r) => !('data' in r))), true);

  // --- commit
  const result = await svc.commitImport({ format: 'iif', filename: 'desktop.iif', content });
  assert.ok(result.batchId > 0);
  assert.equal(result.summary.imported, 11);
  assert.equal(result.summary.failed, 0);
  assert.deepEqual(result.created, { terms: 1, accounts: 3, customers: 1, vendors: 1, items: 2, journal: 3 });
  assert.deepEqual(result.failures, []);

  // accounts: planned accounts exist with the right meta; auto-number assigned
  const accounts = await svc.listAccounts();
  const byNumber = new Map(accounts.map((a) => [a.number, a]));
  assert.equal(byNumber.get('1020').name, 'Petty Cash');
  assert.equal(byNumber.get('1020').type, 'asset');
  assert.equal(byNumber.get('1020').subtype, 'bank');
  assert.equal(byNumber.get('4150').name, 'Consulting Income');
  assert.equal(byNumber.get('4150').type, 'income');
  assert.equal(byNumber.get('1030')?.name, 'Cash Drawer');
  assert.equal(accounts.filter((a) => a.number === '1000').length, 1);

  // terms, customers, vendors, items
  const terms = await svc.listTerms();
  assert.equal(terms.find((t) => t.name === 'Net 45').dueDays, 45);
  assert.equal(terms.filter((t) => t.name === 'Net 30').length, 1);

  const customers = await svc.listCustomers();
  assert.equal(customers.length, 1);
  const harbor = customers[0];
  assert.equal(harbor.name, 'Harbor Cafe');
  assert.equal(harbor.companyName, 'Harbor Cafe LLC');
  assert.equal(harbor.email, 'ap@harborcafe.example');
  assert.equal(harbor.phone, '555-0142');
  assert.equal(harbor.termsName, 'Net 30');
  assert.equal(harbor.billingAddress, '12 Dock St, Portland, OR 97201');
  assert.equal(harbor.shippingAddress, '12 Dock St');
  assert.equal(harbor.isActive, true);

  const vendors = await svc.listVendors();
  assert.equal(vendors.length, 1);
  assert.equal(vendors[0].name, 'Coastal Paper Co');
  assert.equal(vendors[0].companyName, 'Coastal Paper LLC');
  assert.equal(vendors[0].termsName, 'Net 15');
  assert.equal(vendors[0].address, '88 Mill Rd');

  const items = await svc.listItems();
  const itemMap = new Map(items.map((i) => [i.name, i]));
  assert.deepEqual([...itemMap.keys()].sort(), ['Bookkeeping - monthly', 'Mystery Item']);
  const bk = itemMap.get('Bookkeeping - monthly');
  assert.equal(bk.type, 'service');
  assert.equal(bk.unitPrice, 45000);
  assert.equal(bk.cost, 0);
  assert.equal(bk.incomeAccountNumber, '4150');
  assert.equal(bk.description, 'Monthly bookkeeping');
  assert.equal(itemMap.get('Mystery Item').type, 'service'); // unrecognized type falls back to service

  // journal entries (manual, balanced, right lines)
  const entries = await svc.listEntries();
  assert.equal(entries.length, 3);
  const gj101 = entries.find((e) => e.reference === 'GJ-101');
  assert.equal(gj101.date, '2026-01-15');
  assert.equal(gj101.memo, 'Opening balance transfer');
  assert.equal(gj101.source, 'manual');
  assert.equal(gj101.total, 125000);
  const debitLine = gj101.lines.find((l) => l.accountNumber === '1000');
  const creditLine = gj101.lines.find((l) => l.accountNumber === '1010');
  assert.equal(debitLine.debit, 125000);
  assert.equal(debitLine.credit, 0);
  assert.equal(creditLine.credit, 125000);
  assert.equal(creditLine.description, 'Opening balance transfer');
  assert.equal(gj101.entryNo, 1);

  const gj102 = entries.find((e) => e.reference === 'GJ-102');
  assert.equal(gj102.date, '2026-01-20');
  assert.equal(gj102.total, 20000);
  assert.ok(gj102.lines.some((l) => l.accountNumber === '1020' && l.debit === 20000));

  const auto = entries.find((e) => e.reference === '' && e.memo === 'Bank fee reversal');
  assert.equal(auto.date, '2026-01-25');
  assert.equal(auto.total, 7500);

  // ledger stays balanced
  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.totals.debit, tb.totals.credit);
  assert.equal(tb.balanced, true);
  // 1250 + 200 + 75 transferred between balance-sheet accounts: net income 0
  assert.equal(tb.totals.debit, 132500);

  // --- re-import is idempotent: everything valid is now skipped, nothing new is written
  const preview2 = await svc.previewImport({ format: 'iif', content });
  assert.equal(preview2.summary.create, 0);
  assert.equal(preview2.summary.error, 6);
  assert.equal(preview2.summary.skip, 16);
  const result2 = await svc.commitImport({ format: 'iif', filename: 'desktop.iif', content });
  assert.equal(result2.summary.imported, 0);
  assert.deepEqual(result2.created, { terms: 0, accounts: 0, customers: 0, vendors: 0, items: 0, journal: 0 });
  assert.equal((await svc.listEntries()).length, 3);
  assert.equal((await svc.listAccounts()).length, accounts.length);

  // both commit attempts were logged as import batches (newest first)
  const batches = await svc.listImportBatches();
  assert.equal(batches.length, 2);
  assert.equal(batches[0].filename, 'desktop.iif');
  assert.equal(batches[0].summary.imported, 0);
  assert.equal(batches[1].filename, 'desktop.iif');
  assert.equal(batches[1].format, 'iif');
  assert.equal(batches[1].summary.imported, 11);
  assert.equal(batches[1].summary.created.journal, 3);
  assert.equal(batches[1].summary.failed, 0);
  assert.ok(batches[0].id > batches[1].id);
  assert.ok(batches[1].createdAt);
});

// ====================================================== CSV customers + mapping
test('CSV customers: kind detection, explicit column mapping, defaults and duplicate skip', async () => {
  await reset();
  await svc.createCustomer({ name: 'Acme Corp' });

  const content = [
    'Client,Company,Contact Email,Terms,Billing Address 1,Notes,Account Manager',
    'acme corp,Acme Corp Inc,acme@example.com,Net 30,1 Main St,dup,Someone',
    '"Bluebird Studio","Bluebird LLC","hi@bluebird.example","Net 30","1 Art Way","VIP account","Ignored"',
    '"No Terms Co","","","","","",""',
    '"Mystery Terms Co","","","Weird Terms","","",""',
    '"Bad Email Ltd","","not-an-email","","","",""',
  ].join('\n');

  // Headers are not recognizable without a hint → 400 asking the user to choose a data type
  await assert.rejects(
    svc.previewImport({ format: 'csv', content }),
    isAppError(400, /Could not tell what this CSV contains/)
  );

  // Unknown mapped column is rejected
  await assert.rejects(
    svc.previewImport({ format: 'csv', content, kind: 'customers', mapping: { name: 'No Such Column' } }),
    isAppError(400, /"No Such Column" for Customer name was not found/)
  );

  // Explicit kind, no mapping: "Client" cannot be auto-mapped → every row errors on missing name
  const unmapped = await svc.previewImport({ format: 'csv', content, kind: 'customers' });
  assert.equal(unmapped.detected.kind, 'customers');
  assert.equal(unmapped.summary.create, 0);
  assert.equal(unmapped.summary.error, 5);
  assert.ok(unmapped.sections[0].rows.every((r) => /Customer name is required/.test(r.messages.join(' '))));
  assert.ok(!unmapped.mapping.name);

  // Map the non-standard columns and set a default payment term
  const mapping = {
    name: 'Client', companyName: 'Company', email: 'Contact Email', terms: 'Terms',
    billingAddress: 'Billing Address 1', notes: 'Notes', isActive: '',
  };
  const preview = await svc.previewImport({
    format: 'csv', content, kind: 'customers', mapping, defaults: { terms: 'Net 15' },
  });
  assert.equal(preview.detected.mapping.name, 'Client');
  assert.equal(preview.detected.mapping.isActive, undefined); // explicitly skipped
  assert.equal(preview.headers[0], 'Client');
  assert.deepEqual(preview.summary, { create: 3, skip: 1, error: 1, total: 5 });
  const rows = preview.sections[0].rows;
  assert.equal(rows[0].status, 'skip');
  assert.match(rows[0].messages.join(' '), /already exists/);
  assert.equal(rows[1].status, 'create');
  assert.deepEqual(rows[1].messages, []);
  assert.equal(rows[2].status, 'create');
  assert.deepEqual(rows[2].messages, []);
  assert.equal(rows[3].status, 'create');
  assert.match(rows[3].messages.join(' '), /Payment terms "Weird Terms" were not found; imported without terms/);
  assert.equal(rows[4].status, 'error');
  assert.match(rows[4].messages.join(' '), /Email address looks invalid/);

  const result = await svc.commitImport({
    format: 'csv', content, kind: 'customers', mapping, defaults: { terms: 'Net 15' }, filename: 'clients.csv',
  });
  assert.equal(result.summary.imported, 3);
  assert.equal(result.created.customers, 3);

  const customers = await svc.listCustomers();
  assert.equal(customers.length, 4); // Acme + 3 new
  const blue = customers.find((c) => c.name === 'Bluebird Studio');
  assert.equal(blue.companyName, 'Bluebird LLC');
  assert.equal(blue.email, 'hi@bluebird.example');
  assert.equal(blue.termsName, 'Net 30');
  assert.equal(blue.billingAddress, '1 Art Way');
  assert.equal(blue.notes, 'VIP account');
  assert.equal(blue.isActive, true);
  const noTerms = customers.find((c) => c.name === 'No Terms Co');
  assert.equal(noTerms.termsName, 'Net 15'); // fallback default terms
  assert.equal(noTerms.email, '');
  const unknownTerms = customers.find((c) => c.name === 'Mystery Terms Co');
  assert.equal(unknownTerms.termsName, null); // unknown explicit terms are not replaced by the default
  assert.equal(customers.find((c) => c.name === 'Acme Corp').companyName, ''); // existing customer untouched

  // Re-import: all four customers are duplicates now
  const again = await svc.previewImport({ format: 'csv', content, kind: 'customers', mapping });
  assert.equal(again.summary.create, 0);
  assert.equal(again.summary.skip, 4);
  assert.equal(again.summary.error, 1);
});

// ============================================== CSV accounts & items + defaults
test('CSV accounts and items: auto-detect, type mapping, default accounts/tax and validation', async () => {
  const acc = await reset();
  const tax = await svc.createTaxCode({ name: 'Sales Tax 8.25%', rateBps: 825 });
  await svc.createItem({
    name: 'Consulting', type: 'service', unitPrice: 15000,
    incomeAccountId: acc.get('4100').id,
  });

  // --- chart of accounts CSV (auto-detected)
  const accountsCsv = [
    'Account Name,QB Type,Detail Type,Account No.,Description,Active',
    '"Petty Cash 2",Bank,Checking,1030,Drawer cash,No',
    '"Merchant Fees",Expense,Bank Charges,6850,Card processing fees,Yes',
    '"Accounts Receivable",Other Current Asset,Accounts Receivable (A/R),1100,Duplicate,Yes',
    '"Broken Type",Mystery,,6999,,Yes',
  ].join('\n');
  const accPreview = await svc.previewImport({ format: 'csv', content: accountsCsv, kind: 'auto' });
  assert.equal(accPreview.detected.kind, 'accounts');
  assert.equal(accPreview.detected.mapping.type, 'QB Type');
  assert.equal(accPreview.detected.mapping.subtype, 'Detail Type');
  assert.equal(accPreview.detected.mapping.number, 'Account No.');
  assert.deepEqual(accPreview.summary, { create: 2, skip: 1, error: 1, total: 4 });
  const badType = accPreview.sections[0].rows.find((r) => r.status === 'error');
  assert.match(badType.messages.join(' '), /Unknown account type/);

  const accCommit = await svc.commitImport({ format: 'csv', content: accountsCsv, kind: 'accounts', filename: 'accounts.csv' });
  assert.equal(accCommit.created.accounts, 2);
  const accounts = await svc.listAccounts();
  const petty = accounts.find((a) => a.number === '1030');
  assert.equal(petty.name, 'Petty Cash 2');
  assert.equal(petty.type, 'asset');
  assert.equal(petty.subtype, 'bank');
  assert.equal(petty.description, 'Drawer cash');
  assert.equal(petty.isActive, false);
  const fees = accounts.find((a) => a.number === '6850');
  assert.equal(fees.type, 'expense');
  assert.equal(fees.subtype, 'expense');
  assert.equal(fees.isActive, true);
  assert.equal(accounts.filter((a) => a.number === '1100').length, 1);

  // --- items CSV (auto-detected) with default income account + default tax code
  const itemsCsv = [
    'Product/Service Name,Type,SKU,Sales Price,Purchase Cost,Income Account,Expense Account,Description',
    'consulting,Service,CON-01,150.00,0,Services Income,,Duplicate name (case-insensitive)',
    'Retainer Plus,Service,RTN-01,200.00,0,,,Monthly retainer',
    'Gadget,Product,GAD-01,49.99,20.50,Sales Income,Cost of Goods Sold,Handheld gadget',
    'Mystery Income Item,Service,MYS-01,10.00,0,Bad Account,,Unknown income account',
    'Bad Cost Item,Product,BAD-01,10.00,-1,Sales Income,,Negative cost',
  ].join('\n');
  const itemDefaults = { incomeAccount: '4100', taxCode: 'Sales Tax 8.25%' };
  const itemPreview = await svc.previewImport({ format: 'csv', content: itemsCsv, defaults: itemDefaults });
  assert.equal(itemPreview.detected.kind, 'items');
  assert.equal(itemPreview.detected.mapping.unitPrice, 'Sales Price');
  assert.equal(itemPreview.detected.mapping.cost, 'Purchase Cost');
  assert.deepEqual(itemPreview.summary, { create: 2, skip: 1, error: 2, total: 5 });
  const itemRows = itemPreview.sections[0].rows;
  assert.match(itemRows[0].messages.join(' '), /already exists/);
  assert.equal(itemRows[1].status, 'create');
  assert.match(itemRows[3].messages.join(' '), /"Bad Account" was not found/);
  assert.match(itemRows[4].messages.join(' '), /non-negative/);

  const itemCommit = await svc.commitImport({
    format: 'csv', content: itemsCsv, defaults: itemDefaults, filename: 'items.csv',
  });
  assert.equal(itemCommit.created.items, 2);
  const items = await svc.listItems();
  assert.deepEqual(items.map((i) => i.name).sort(), ['Consulting', 'Gadget', 'Retainer Plus']);
  const retainer = items.find((i) => i.name === 'Retainer Plus');
  assert.equal(retainer.type, 'service');
  assert.equal(retainer.sku, 'RTN-01');
  assert.equal(retainer.unitPrice, 20000);
  assert.equal(retainer.cost, 0);
  assert.equal(retainer.incomeAccountNumber, '4100'); // default income account
  assert.equal(retainer.expenseAccountId, null);
  assert.equal(retainer.taxCodeId, tax.id); // default tax code
  assert.equal(retainer.description, 'Monthly retainer');
  const gadget = items.find((i) => i.name === 'Gadget');
  assert.equal(gadget.type, 'product');
  assert.equal(gadget.unitPrice, 4999);
  assert.equal(gadget.cost, 2050);
  assert.equal(gadget.incomeAccountNumber, '4000');
  assert.equal(gadget.expenseAccountNumber, '5000');
  assert.equal(gadget.taxCodeId, tax.id);
});

// ================================================================ CSV journal
test('CSV journal: grouped by journal no. / date+memo, validation errors and partial import', async () => {
  await reset();

  // Grouped by "Journal No."
  const content = [
    'Journal No.,Journal Date,Account,Debit,Credit,Description,Entry Memo',
    'JE-201,01/31/2026,Checking,850.00,,January bank interest,Interest income',
    'JE-201,01/31/2026,Savings,,850.00,January bank interest,Interest income',
    'JE-202,2026-02-03,6400,1200.00,,February rent,Rent expense',
    'JE-202,2026-02-03,Checking,,1200.00,February rent,Rent expense',
    'JE-203,2026-02-04,Checking,500.00,,Unbalanced entry,Should fail',
    'JE-203,2026-02-04,Savings,,400.00,,Should fail',
    'JE-204,13/40/2026,Checking,10.00,,Bad date,Bad date',
    'JE-204,13/40/2026,Savings,,10.00,,Bad date',
    'JE-205,2026-02-05,Checking,100.00,100.00,,Both sides',
    'JE-205,2026-02-05,Savings,,0,Zero line,Zero line',
    'JE-206,2026-02-06,Ghost Account,50.00,,Missing account,Missing account',
    'JE-206,2026-02-06,Savings,,50.00,Missing account,Missing account',
    'JE-207,2026-02-07,Checking,-25.00,,Negative debit,Negative debit',
    'JE-207,2026-02-07,Savings,,25.00,,Negative debit',
    'JE-208,2026-02-08,Checking,10.00,,Mixed dates,Mixed dates',
    'JE-208,2026-02-09,Savings,,10.00,,Mixed dates',
  ].join('\n');

  const preview = await svc.previewImport({ format: 'csv', content, kind: 'auto' });
  assert.equal(preview.detected.kind, 'journal');
  assert.equal(preview.detected.mapping.group, 'Journal No.');
  assert.equal(preview.detected.mapping.date, 'Journal Date');
  assert.equal(preview.detected.mapping.memo, 'Entry Memo');
  assert.deepEqual(preview.summary, { create: 2, skip: 0, error: 6, total: 8 });

  const messagesFor = (ref) => preview.sections[0].rows.filter((r) => r.label.startsWith(ref))
    .map((r) => `${r.status}: ${r.messages.join(' | ')}`).join('\n');
  assert.match(messagesFor('JE-203'), /out of balance: debits \$500\.00 vs credits \$400\.00/);
  assert.match(messagesFor('JE-204'), /not recognized/);
  assert.match(messagesFor('JE-205'), /either a debit or a credit, not both/);
  assert.match(messagesFor('JE-205'), /enter a debit or a credit/);
  assert.match(messagesFor('JE-205'), /enter a debit or a credit/); // zero-amount line is reported too
  assert.match(messagesFor('JE-206'), /account "Ghost Account" was not found/);
  assert.match(messagesFor('JE-207'), /debit must not be negative/);
  assert.match(messagesFor('JE-208'), /must share the same date/);
  assert.equal(preview.sections[0].rows.filter((r) => r.label.startsWith('JE-201')).length, 1);

  const result = await svc.commitImport({ format: 'csv', content, filename: 'journal-jan-feb.csv' });
  assert.equal(result.created.journal, 2);
  assert.equal(result.summary.imported, 2);

  let entries = await svc.listEntries();
  assert.equal(entries.length, 2);
  const je201 = entries.find((e) => e.reference === 'JE-201');
  assert.equal(je201.date, '2026-01-31');
  assert.equal(je201.memo, 'Interest income');
  assert.equal(je201.source, 'manual');
  assert.equal(je201.total, 85000);
  const chk = je201.lines.find((l) => l.accountNumber === '1000');
  const sav = je201.lines.find((l) => l.accountNumber === '1010');
  assert.equal(chk.debit, 85000);
  assert.equal(chk.description, 'January bank interest');
  assert.equal(sav.credit, 85000);
  const je202 = entries.find((e) => e.reference === 'JE-202');
  assert.equal(je202.date, '2026-02-03');
  assert.equal(je202.total, 120000);
  assert.ok(je202.lines.some((l) => l.accountNumber === '6400' && l.debit === 120000));
  assert.ok(je202.lines.some((l) => l.accountNumber === '1000' && l.credit === 120000));

  // Re-import: valid entries are duplicates now, errors remain errors
  const again = await svc.previewImport({ format: 'csv', content });
  assert.equal(again.summary.create, 0);
  assert.equal(again.summary.skip, 2);
  assert.equal(again.summary.error, 6);
  assert.equal((await svc.listEntries()).length, 2);

  // --- grouped by date + memo when there is no journal number column
  const content2 = [
    'Date,Memo,Account,Debit,Credit',
    '2026-02-10,Owner draw,3200,300.00,',
    '2026-02-10,Owner draw,1000,,300.00',
    '2026-02-10,Owner draw,1000,-300.00,',
  ].join('\n');
  const preview2 = await svc.previewImport({ format: 'csv', content: content2 });
  assert.equal(preview2.detected.kind, 'journal');
  assert.equal(preview2.detected.mapping.memo, 'Memo');
  assert.equal(preview2.sections[0].rows.length, 1);
  assert.equal(preview2.sections[0].rows[0].status, 'error');
  assert.match(preview2.sections[0].rows[0].messages.join(' '), /debit must not be negative/);

  const good2 = [
    'Date,Memo,Account,Debit,Credit',
    '2026-02-10,Owner draw,3200,300.00,',
    '2026-02-10,Owner draw,1000,,300.00',
  ].join('\n');
  const preview3 = await svc.previewImport({ format: 'csv', content: good2 });
  assert.equal(preview3.summary.create, 1);
  const result3 = await svc.commitImport({ format: 'csv', content: good2, filename: 'owner-draw.csv' });
  assert.equal(result3.created.journal, 1);
  const draw = result3.created.journal === 1 ? (await svc.listEntries()).find((e) => e.memo === 'Owner draw') : null;
  assert.equal(draw.date, '2026-02-10');
  assert.equal(draw.reference, '');
  assert.equal(draw.total, 30000);
  assert.ok(draw.lines.some((l) => l.accountNumber === '3200' && l.debit === 30000));
  assert.ok(draw.lines.some((l) => l.accountNumber === '1000' && l.credit === 30000));

  // same date + memo + total posted again is treated as a duplicate
  const dup = await svc.previewImport({ format: 'csv', content: good2 });
  assert.equal(dup.summary.create, 0);
  assert.equal(dup.summary.skip, 1);

  // ledger is still balanced: 850 between bank accounts + 1200 rent + 300 draw
  const tb = await svc.trialBalance('2026-12-31');
  assert.equal(tb.balanced, true);
  assert.equal(tb.totals.debit, 150000);
  entries = await svc.listEntries();
  assert.equal(entries.length, 3);
});

// =========================================================== guards & metadata
test('import validation guards, meta and batch history', async () => {
  await assert.rejects(svc.previewImport({ format: 'pdf', content: 'x' }), isAppError(400, /format must be/));
  await assert.rejects(svc.previewImport({ format: 'iif', content: '   ' }), isAppError(400, /Choose a file/));
  await assert.rejects(
    svc.previewImport({ format: 'iif', content: '!HDR\tPROD\tVER\nHDR\t"x"\t"1"' }),
    isAppError(400, /No importable QuickBooks sections/)
  );
  await assert.rejects(
    svc.previewImport({ format: 'csv', content: 'Foo,Bar\n1,2' }),
    isAppError(400, /Could not tell what this CSV contains/)
  );
  await assert.rejects(svc.commitImport({ format: 'csv', content: '' }), isAppError(400));

  // defaults are validated against the live lists / chart of accounts
  const tiny = '!ACCNT\tNAME\tACCNTTYPE\nACCNT\t"New Bank"\t"BANK"\n';
  await assert.rejects(
    svc.previewImport({ format: 'iif', content: tiny, defaults: { terms: 'No Such Term' } }),
    isAppError(400, /Default payment terms "No Such Term" were not found/)
  );
  await assert.rejects(
    svc.previewImport({ format: 'iif', content: tiny, defaults: { incomeAccount: '1000' } }),
    isAppError(400, /is not an income account/)
  );
  await assert.rejects(
    svc.previewImport({ format: 'iif', content: tiny, defaults: { expenseAccount: '4100' } }),
    isAppError(400, /must be an expense or asset account/)
  );

  // import meta
  const meta = svc.importMeta();
  assert.deepEqual(meta.formats.map((f) => f.value), ['iif', 'csv']);
  assert.deepEqual(meta.kinds.map((k) => k.value), ['accounts', 'customers', 'vendors', 'items', 'journal']);
  assert.ok(meta.fields.journal.some((f) => f.key === 'group'));
  assert.ok(meta.fields.customers.find((f) => f.key === 'name').required);
  assert.ok(!meta.fields.customers.find((f) => f.key === 'notes').required);
  assert.ok(meta.previewRowLimit > 0);
  assert.equal(meta.maxFileBytes, 5_000_000);

  // batch history from the commits made earlier in this file (newest first, summary parsed)
  const batches = await svc.listImportBatches();
  assert.ok(batches.length >= 2);
  for (let i = 1; i < batches.length; i++) assert.ok(batches[i - 1].id > batches[i].id);
  const byFile = new Map(batches.map((b) => [b.filename, b]));
  const journalBatch = byFile.get('journal-jan-feb.csv');
  assert.equal(journalBatch.format, 'csv');
  assert.equal(journalBatch.summary.imported, 2);
  assert.equal(journalBatch.summary.error, 6);
  assert.equal(journalBatch.summary.created.journal, 2);
  assert.ok(journalBatch.createdAt);
  const owner = byFile.get('owner-draw.csv');
  assert.equal(owner.summary.created.journal, 1);
  assert.equal(owner.summary.imported, 1);
});
