import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openDb, loadConfig, seed } from '../server/db.js';
import { createService, AppError } from '../server/service.js';
import { createServer } from '../server/http.js';
import {
  MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_ENTITY, ATTACHMENT_ENTITY_TYPES,
  sanitizeAttachmentName, normalizeMimeType, storedExtension, isSafeStoredName, formatFileSize,
} from '../server/attachments.js';

// Runs against the dedicated MySQL test database (ledgerlite_test).
const config = loadConfig();
config.mysql.database = process.env.LEDGERLITE_TEST_DATABASE || 'ledgerlite_test';

// Keep uploaded test files out of the repository's data/ directory.
const tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openbooks-att-'));
const attachmentsDir = path.join(tempDataDir, 'attachments');

const db = await openDb(config);
const svc = createService(db, { dataDir: tempDataDir });
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const server = createServer({ service: svc, publicDir });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.end();
  await fs.rm(tempDataDir, { recursive: true, force: true });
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

async function clearAttachmentFiles() {
  const files = await fs.readdir(attachmentsDir).catch(() => []);
  for (const f of files) await fs.unlink(path.join(attachmentsDir, f)).catch(() => {});
}

async function reset() {
  for (const table of TABLES) await db.query(`DELETE FROM ${table}`);
  await clearAttachmentFiles();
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

async function httpBinary(method, p, { cookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + p, { method, headers });
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buffer };
}

async function login(email, password = 'password123') {
  const res = await http('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(res.status, 200, `login ${email}: ${JSON.stringify(res.data)}`);
  return res.sessionCookie;
}

async function createEntry(accounts, { date = '2026-05-01', memo = 'Attach test', amount = 2500 } = {}) {
  return svc.createEntry({
    date, memo, reference: 'ATT-1',
    lines: [
      { accountId: accounts.get('1000').id, debit: amount, credit: 0 },
      { accountId: accounts.get('4000').id, debit: 0, credit: amount },
    ],
  });
}

async function listStoredFiles() {
  return (await fs.readdir(attachmentsDir).catch(() => [])).sort();
}

// ================================================================== pure helpers
test('attachment helpers: file name, MIME type and stored-name safety', () => {
  assert.equal(sanitizeAttachmentName('receipt.pdf'), 'receipt.pdf');
  assert.equal(sanitizeAttachmentName('C:\\Users\\me\\Desktop\\Invoice #12.PDF'), 'Invoice #12.PDF');
  assert.equal(sanitizeAttachmentName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeAttachmentName('/var/tmp/../secret.txt'), 'secret.txt');
  assert.equal(sanitizeAttachmentName('bad\u0000\u001fname\n.txt'), 'badname.txt');
  assert.equal(sanitizeAttachmentName(''), 'attachment');
  assert.equal(sanitizeAttachmentName('   '), 'attachment');
  assert.equal(sanitizeAttachmentName(null), 'attachment');
  assert.equal(sanitizeAttachmentName('.'), 'attachment');
  assert.equal(sanitizeAttachmentName('..'), 'attachment');
  const long = sanitizeAttachmentName(`${'a'.repeat(260)}.pdf`);
  assert.equal(long.length, 180);
  assert.ok(long.endsWith('.pdf'));
  assert.equal(sanitizeAttachmentName('noext'.repeat(60)).length, 180);

  assert.equal(normalizeMimeType('application/pdf'), 'application/pdf');
  assert.equal(normalizeMimeType('  Image/PNG  '), 'image/png');
  assert.equal(normalizeMimeType('text/plain; charset=utf-8'), 'text/plain');
  assert.equal(normalizeMimeType('application/vnd.openxmlformats-officedocument.wordprocessingml.document'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  for (const bad of ['', null, undefined, 'not a mime', 'text/plain\r\nX-Injected: 1', '<script>', 'a/b/c']) {
    assert.equal(normalizeMimeType(bad), 'application/octet-stream', `bad mime ${JSON.stringify(bad)}`);
  }

  assert.equal(storedExtension('receipt.PDF'), '.pdf');
  assert.equal(storedExtension('archive.tar.gz'), '.gz');
  assert.equal(storedExtension('Makefile'), '');
  assert.equal(storedExtension('weird.na me'), '');
  assert.equal(storedExtension('x.12345678901'), '');

  assert.equal(isSafeStoredName('a1b2c3-receipt.pdf'), true);
  assert.equal(isSafeStoredName('noext'), true);
  assert.equal(isSafeStoredName('../escape'), false);
  assert.equal(isSafeStoredName('a..b'), false);
  assert.equal(isSafeStoredName('has space.pdf'), false);
  assert.equal(isSafeStoredName(''), false);
  assert.equal(isSafeStoredName('x'.repeat(121)), false);

  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(1536), '1.5 KB');
  assert.equal(formatFileSize(Math.round(2.25 * 1024 * 1024)), '2.25 MB');
  assert.equal(MAX_ATTACHMENT_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_ATTACHMENTS_PER_ENTITY, 20);
  assert.deepEqual(ATTACHMENT_ENTITY_TYPES, [
    'journal_entry', 'invoice', 'credit_memo', 'bill', 'payment', 'bill_payment',
    'customer', 'vendor', 'item',
  ]);
});

// ================================================================ service basics
test('attachments: upload, list, download, delete, validation and per-entity limit', async () => {
  await reset();
  const setup = await svc.setupCompany({ ...ADMIN, name: 'Attach Co' });
  const admin = setup.admin;
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const entry = await createEntry(accounts);
  const customer = await svc.createCustomer({ name: 'Acme Customer' });

  // Upload with a traversal-style name and a data URL prefix.
  const content = 'Receipt for office supplies — $25.00';
  const uploaded = await svc.uploadAttachment({
    entityType: 'journal_entry',
    entityId: entry.id,
    filename: '..\\..\\evil/office receipt.txt',
    mimeType: 'text/plain',
    dataBase64: `data:text/plain;base64,${Buffer.from(content).toString('base64')}`,
  }, { userId: admin.id, userName: admin.name });
  assert.equal(uploaded.entityType, 'journal_entry');
  assert.equal(uploaded.entityId, entry.id);
  assert.equal(uploaded.filename, 'office receipt.txt');
  assert.equal(uploaded.mimeType, 'text/plain');
  assert.equal(uploaded.sizeBytes, Buffer.byteLength(content));
  assert.equal(uploaded.uploadedBy, admin.id);
  assert.equal(uploaded.uploadedByName, admin.name);
  assert.equal(uploaded.downloadUrl, `/api/attachments/${uploaded.id}/download`);
  assert.ok(uploaded.createdAt);

  // Stored on disk under a generated, safe name (not the display name).
  const files = await listStoredFiles();
  assert.equal(files.length, 1);
  assert.notEqual(files[0], 'office receipt.txt');
  assert.ok(isSafeStoredName(files[0]));
  assert.equal(await fs.readFile(path.join(attachmentsDir, files[0]), 'utf8'), content);

  // List and download.
  const listed = await svc.listAttachments('journal_entry', entry.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, uploaded.id);
  assert.deepEqual(await svc.listAttachments('customer', customer.id), []);
  const file = await svc.getAttachmentFile(uploaded.id);
  assert.equal(file.filename, 'office receipt.txt');
  assert.equal(file.mimeType, 'text/plain');
  assert.equal(file.buffer.toString('utf8'), content);
  assert.equal(file.attachment.id, uploaded.id);

  // A second attachment on the same entity; bad MIME type falls back to octet-stream.
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
  const second = await svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry.id, filename: 'scan.bin',
    mimeType: 'nonsense;;', dataBase64: binary.toString('base64'),
  }, { userId: admin.id, userName: admin.name });
  assert.equal(second.mimeType, 'application/octet-stream');
  assert.equal(second.sizeBytes, binary.length);
  assert.deepEqual((await svc.getAttachmentFile(second.id)).buffer, binary);
  assert.equal((await svc.listAttachments('customer', customer.id)).length, 0);
  const custAtt = await svc.uploadAttachment({
    entityType: 'customer', entityId: customer.id, filename: 'contract.pdf',
    mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4').toString('base64'),
  }, { userId: admin.id, userName: admin.name });
  assert.equal((await svc.listAttachments('customer', customer.id)).length, 1);

  // Validation errors.
  await assert.rejects(svc.uploadAttachment({ entityType: 'account', entityId: entry.id, filename: 'a.txt', dataBase64: 'QQ==' }, { userId: admin.id }), isAppError(400, /Unsupported attachment entity type/));
  await assert.rejects(svc.uploadAttachment({ entityType: '', entityId: entry.id, filename: 'a.txt', dataBase64: 'QQ==' }, { userId: admin.id }), isAppError(400, /Unsupported attachment entity type/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: 'abc', filename: 'a.txt', dataBase64: 'QQ==' }, { userId: admin.id }), isAppError(400, /Invalid entity id/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: 0, filename: 'a.txt', dataBase64: 'QQ==' }, { userId: admin.id }), isAppError(400, /Invalid entity id/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: 999999, filename: 'a.txt', dataBase64: 'QQ==' }, { userId: admin.id }), isAppError(404, /was not found/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: entry.id, filename: 'a.txt' }, { userId: admin.id }), isAppError(400, /data is required/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: entry.id, filename: 'a.txt', dataBase64: 'not base64!!' }, { userId: admin.id }), isAppError(400, /not valid base64/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: entry.id, filename: 'a.txt', dataBase64: 'abc' }, { userId: admin.id }), isAppError(400, /not valid base64/));
  await assert.rejects(svc.uploadAttachment({ entityType: 'journal_entry', entityId: entry.id, filename: 'a.txt', dataBase64: '' }, { userId: admin.id }), isAppError(400, /data is required/));
  assert.equal((await svc.listAttachments('journal_entry', entry.id)).length, 2, 'failed uploads created nothing');

  // Too large.
  const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41);
  await assert.rejects(svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry.id, filename: 'big.pdf', dataBase64: big.toString('base64'),
  }, { userId: admin.id }), isAppError(413, /too large/));
  assert.equal((await listStoredFiles()).length, 3);

  // Missing entity / ids for list and download.
  await assert.rejects(svc.listAttachments('journal_entry', 999999), isAppError(404));
  await assert.rejects(svc.listAttachments('bogus', entry.id), isAppError(400));
  await assert.rejects(svc.getAttachmentFile(999999), isAppError(404));
  await assert.rejects(svc.getAttachmentFile('abc'), isAppError(404));
  await assert.rejects(svc.deleteAttachment(999999), isAppError(404));

  // Delete removes the row and the stored file.
  const del = await svc.deleteAttachment(uploaded.id);
  assert.equal(del.deleted, true);
  assert.equal(del.id, uploaded.id);
  assert.equal(del.filename, 'office receipt.txt');
  assert.equal(del.entityType, 'journal_entry');
  assert.equal(del.entityId, entry.id);
  assert.equal((await svc.listAttachments('journal_entry', entry.id)).length, 1);
  assert.equal((await listStoredFiles()).length, 2);
  await assert.rejects(svc.getAttachmentFile(uploaded.id), isAppError(404));
  await assert.rejects(svc.deleteAttachment(uploaded.id), isAppError(404));

  // Per-entity limit.
  await svc.deleteAttachment(second.id);
  await svc.deleteAttachment(custAtt.id);
  for (let i = 0; i < MAX_ATTACHMENTS_PER_ENTITY; i++) {
    await svc.uploadAttachment({
      entityType: 'journal_entry', entityId: entry.id, filename: `note-${i}.txt`,
      mimeType: 'text/plain', dataBase64: Buffer.from(`note ${i}`).toString('base64'),
    }, { userId: admin.id, userName: admin.name });
  }
  assert.equal((await svc.listAttachments('journal_entry', entry.id)).length, MAX_ATTACHMENTS_PER_ENTITY);
  await assert.rejects(svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry.id, filename: 'one-too-many.txt',
    mimeType: 'text/plain', dataBase64: Buffer.from('x').toString('base64'),
  }, { userId: admin.id }), isAppError(400, new RegExp(`at most ${MAX_ATTACHMENTS_PER_ENTITY}`)));
});

// ============================================== cleanup on delete / company reset
test('attachments: cleaned up when entities are deleted, removed files, or company is replaced', async () => {
  await reset();
  await svc.setupCompany({ ...ADMIN, name: 'Cleanup Co' });
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const entry = await createEntry(accounts);
  const customer = await svc.createCustomer({ name: 'Temp Customer' });

  const a1 = await svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry.id, filename: 'a.txt',
    dataBase64: Buffer.from('entry attachment').toString('base64'),
  }, {});
  const a2 = await svc.uploadAttachment({
    entityType: 'customer', entityId: customer.id, filename: 'b.txt',
    dataBase64: Buffer.from('customer attachment').toString('base64'),
  }, {});
  assert.equal((await listStoredFiles()).length, 2);

  // Missing attachment files are reported clearly on download.
  const a1Row = (await db.query('SELECT stored_name FROM attachments WHERE id = ?', [a1.id]))[0][0];
  await fs.unlink(path.join(attachmentsDir, a1Row.stored_name));
  assert.equal((await listStoredFiles()).length, 1);
  await assert.rejects(svc.getAttachmentFile(a1.id), isAppError(404, /missing/));

  // Deleting the journal entry removes its attachment row; deleting the
  // customer removes its attachment row and file.
  await svc.deleteEntry(entry.id);
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM attachments WHERE entity_type = ? AND entity_id = ?', ['journal_entry', entry.id]))[0][0].n, 0);
  await svc.deleteCustomer(customer.id);
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM attachments'))[0][0].n, 0);
  assert.deepEqual(await listStoredFiles(), [], 'orphaned files cleaned up');

  // Replacing the company (setup wizard) clears attachments and their files.
  const entry2 = await createEntry(accounts);
  const a3 = await svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry2.id, filename: 'c.txt',
    dataBase64: Buffer.from('old company file').toString('base64'),
  }, {});
  assert.ok(a3.id);
  assert.equal((await listStoredFiles()).length, 1);
  const info = await svc.companySetupInfo();
  assert.equal(info.counts.attachments, 1);
  assert.equal(info.hasExistingData, true);
  await svc.setupCompany({ ...ADMIN, adminName: 'New Admin', adminEmail: 'new@example.com', name: 'Fresh Co', confirmReplace: true });
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM attachments'))[0][0].n, 0);
  assert.deepEqual(await listStoredFiles(), [], 'old company attachment files removed');
  assert.equal((await svc.companySetupInfo()).counts.attachments, 0);

  // Deleting an invoice also removes attachments on the invoice and its auto-posted journal entry.
  const accounts2 = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const cust = await svc.createCustomer({ name: 'Invoice Customer' });
  const item = await svc.createItem({
    name: 'Service', type: 'service', incomeAccountId: accounts2.get('4000').id,
  });
  const inv = await svc.createInvoice({
    customerId: cust.id, date: '2026-05-02', lines: [{ itemId: item.id, quantity: 1, unitPrice: 12000 }],
  });
  assert.ok(inv.journalEntry?.id);
  const invAtt = await svc.uploadAttachment({
    entityType: 'invoice', entityId: inv.id, filename: 'invoice.pdf',
    mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.7 invoice').toString('base64'),
  }, {});
  const jeAtt = await svc.uploadAttachment({
    entityType: 'journal_entry', entityId: inv.journalEntry.id, filename: 'je.txt',
    dataBase64: Buffer.from('entry note').toString('base64'),
  }, {});
  assert.ok(invAtt.id && jeAtt.id);
  assert.equal((await listStoredFiles()).length, 2);
  await svc.deleteInvoice(inv.id);
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM attachments'))[0][0].n, 0);
  assert.deepEqual(await listStoredFiles(), [], 'invoice + journal entry attachment files removed');
});

// ============================================================ backup and restore
test('attachments: included in backups with file contents and restored transactionally', async () => {
  await reset();
  await svc.setupCompany({ ...ADMIN, name: 'Backup Attach Co' });
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const entry = await createEntry(accounts);
  const original = Buffer.from('%PDF-1.4\nOriginal receipt bytes\n\u0000\u0001\u0002', 'utf8');
  const att = await svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry.id, filename: 'receipt scan.pdf',
    mimeType: 'application/pdf', dataBase64: original.toString('base64'),
  }, {});
  const storedRow = (await db.query('SELECT stored_name FROM attachments WHERE id = ?', [att.id]))[0][0];

  const backup = await svc.exportBackup();
  assert.equal(backup.format, 'openbooks-backup');
  assert.equal(backup.counts.attachments, 1);
  assert.equal(backup.tables.attachments.length, 1);
  const row = backup.tables.attachments[0];
  assert.equal(row.filename, 'receipt scan.pdf');
  assert.equal(row._contentBase64, original.toString('base64'));
  assert.equal(row.stored_name, storedRow.stored_name);
  assert.equal(backup.counts.journal_entries, 1);

  // Change state after the backup: remove the attachment, add a new entry + attachment.
  await svc.deleteAttachment(att.id);
  const entry2 = await createEntry(accounts, { memo: 'After backup' });
  const later = await svc.uploadAttachment({
    entityType: 'journal_entry', entityId: entry2.id, filename: 'later.txt',
    dataBase64: Buffer.from('after backup').toString('base64'),
  }, {});
  const laterRow = (await db.query('SELECT stored_name FROM attachments WHERE id = ?', [later.id]))[0][0];
  assert.deepEqual(await listStoredFiles(), [laterRow.stored_name]);

  // Invalid attachment data in a backup is rejected before anything changes.
  const badName = structuredClone(backup);
  badName.tables.attachments[0].stored_name = '../escape.pdf';
  await assert.rejects(svc.restoreBackup({ backup: badName, confirm: true }), isAppError(400, /invalid stored file name/));
  const badType = structuredClone(backup);
  badType.tables.attachments[0].entity_type = 'account';
  await assert.rejects(svc.restoreBackup({ backup: badType, confirm: true }), isAppError(400, /invalid entity reference/));
  const badData = structuredClone(backup);
  badData.tables.attachments[0]._contentBase64 = 'not*valid*base64';
  await assert.rejects(svc.restoreBackup({ backup: badData, confirm: true }), isAppError(400, /invalid file data/));
  const badEntity = structuredClone(backup);
  badEntity.tables.attachments[0].entity_id = 0;
  await assert.rejects(svc.restoreBackup({ backup: badEntity, confirm: true }), isAppError(400, /invalid entity reference/));
  // Nothing changed after the rejected restores.
  assert.equal((await db.query('SELECT COUNT(*) AS n FROM attachments'))[0][0].n, 1);
  assert.deepEqual(await listStoredFiles(), [laterRow.stored_name]);

  // Restore.
  const restored = await svc.restoreBackup({ backup, confirm: true });
  assert.equal(restored.restored.counts.attachments, 1);
  assert.equal(restored.restored.counts.journal_entries, 1);
  const rows = (await db.query('SELECT * FROM attachments'))[0];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].filename, 'receipt scan.pdf');
  assert.equal(rows[0].size_bytes, original.length);
  assert.equal(rows[0].mime_type, 'application/pdf');
  assert.equal(rows[0].stored_name, storedRow.stored_name);
  // The restored file is downloadable with identical bytes and the new file is gone.
  const file = await svc.getAttachmentFile(rows[0].id);
  assert.deepEqual(file.buffer, original);
  assert.equal(file.filename, 'receipt scan.pdf');
  assert.deepEqual(await listStoredFiles(), [storedRow.stored_name], 'pre-restore file removed, restored file present');

  // Sanitized fields: a backup with an odd filename/MIME still restores safely.
  const odd = structuredClone(backup);
  odd.tables.attachments[0].filename = '../../strange\u0001name.pdf';
  odd.tables.attachments[0].mime_type = 'not a mime';
  const oddRestore = await svc.restoreBackup({ backup: odd, confirm: true });
  assert.equal(oddRestore.restored.counts.attachments, 1);
  const oddRow = (await db.query('SELECT * FROM attachments'))[0][0];
  assert.equal(oddRow.filename, 'strangename.pdf');
  assert.equal(oddRow.mime_type, 'application/octet-stream');
  assert.deepEqual((await svc.getAttachmentFile(oddRow.id)).buffer, original);
});

// ======================================================================= HTTP
test('attachments over HTTP: upload/download headers, role permissions, size limits and audit trail', async () => {
  await reset();
  const setup = await svc.setupCompany({ ...ADMIN, name: 'HTTP Attach Co' });
  assert.equal(setup.admin.email, 'admin@example.com');
  const accounts = new Map((await svc.listAccounts()).map((a) => [a.number, a]));
  const entry = await createEntry(accounts);
  await svc.createUser({ name: 'Acc User', email: 'acc@example.com', password: 'password123', role: 'accountant' });
  await svc.createUser({ name: 'Book Keeper', email: 'bk@example.com', password: 'password123', role: 'bookkeeper' });
  await svc.createUser({ name: 'Viewer User', email: 'view@example.com', password: 'password123', role: 'viewer' });

  const adminCookie = await login('admin@example.com');
  const accCookie = await login('acc@example.com');
  const bkCookie = await login('bk@example.com');
  const viewCookie = await login('view@example.com');

  // Unauthenticated access is rejected; unknown entities / bad payloads are validated.
  assert.equal((await http('GET', `/api/attachments?entityType=journal_entry&entityId=${entry.id}`)).status, 401);
  assert.equal((await http('POST', '/api/attachments', { body: { entityType: 'journal_entry', entityId: entry.id, filename: 'x.txt', dataBase64: 'QQ==' } })).status, 401);
  assert.equal((await http('GET', '/api/attachments/1/download')).status, 401);
  assert.equal((await http('GET', `/api/attachments?entityType=account&entityId=${entry.id}`, { cookie: adminCookie })).status, 400);
  assert.equal((await http('GET', '/api/attachments?entityType=journal_entry&entityId=999999', { cookie: adminCookie })).status, 404);
  assert.equal((await http('GET', '/api/attachments/999999/download', { cookie: adminCookie })).status, 404);
  assert.equal((await http('POST', '/api/attachments', { cookie: adminCookie, body: { entityType: 'journal_entry', entityId: entry.id, filename: 'x.txt', dataBase64: '!!!' } })).status, 400);

  // Viewer is read-only: cannot upload or delete...
  const viewerUpload = await http('POST', '/api/attachments', {
    cookie: viewCookie,
    body: { entityType: 'journal_entry', entityId: entry.id, filename: 'v.txt', dataBase64: Buffer.from('viewer').toString('base64') },
  });
  assert.equal(viewerUpload.status, 403);

  // ...but a bookkeeper can upload; the response is the attachment object.
  const bytes = Buffer.from('Bookkeeper receipt — café ☕', 'utf8');
  const uploaded = await http('POST', '/api/attachments', {
    cookie: bkCookie,
    body: {
      entityType: 'journal_entry', entityId: entry.id, filename: 'café receipt.txt',
      mimeType: 'text/plain', dataBase64: bytes.toString('base64'),
    },
  });
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
  assert.equal(uploaded.data.filename, 'café receipt.txt');
  assert.equal(uploaded.data.sizeBytes, bytes.length);
  assert.equal(uploaded.data.entityType, 'journal_entry');
  assert.equal(uploaded.data.entityId, entry.id);
  assert.equal(uploaded.data.uploadedByName, 'Book Keeper');
  const attId = uploaded.data.id;

  // Every role can list and download; the download has safe attachment headers and exact bytes.
  for (const cookie of [adminCookie, accCookie, bkCookie, viewCookie]) {
    const listed = await http('GET', `/api/attachments?entityType=journal_entry&entityId=${entry.id}`, { cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.data.attachments.length, 1);
    assert.equal(listed.data.attachments[0].id, attId);
    const dl = await httpBinary('GET', `/api/attachments/${attId}/download`, { cookie });
    assert.equal(dl.status, 200);
    assert.deepEqual(dl.buffer, bytes);
    assert.equal(dl.headers.get('content-type'), 'text/plain');
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dl.headers.get('content-security-policy'), /sandbox/);
    const cd = dl.headers.get('content-disposition');
    assert.match(cd, /^attachment; filename="caf_ receipt\.txt"; filename\*=UTF-8''caf%C3%A9%20receipt\.txt$/);
    assert.equal(Number(dl.headers.get('content-length')), bytes.length);
  }
  // Viewer delete is forbidden.
  assert.equal((await http('DELETE', `/api/attachments/${attId}`, { cookie: viewCookie })).status, 403);

  // A file larger than the 1 MB default JSON body limit but under 5 MB is accepted.
  const medium = Buffer.alloc(1_500_000, 0x42);
  const mediumRes = await http('POST', '/api/attachments', {
    cookie: accCookie,
    body: { entityType: 'journal_entry', entityId: entry.id, filename: 'large.bin', mimeType: 'application/octet-stream', dataBase64: medium.toString('base64') },
  });
  assert.equal(mediumRes.status, 200, JSON.stringify(mediumRes.data).slice(0, 200));
  assert.equal(mediumRes.data.sizeBytes, medium.length);
  const mediumDl = await httpBinary('GET', `/api/attachments/${mediumRes.data.id}/download`, { cookie: viewCookie });
  assert.equal(mediumDl.status, 200);
  assert.equal(mediumDl.buffer.length, medium.length);

  // Over 5 MB is rejected with 413.
  const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 10, 0x43);
  const tooBigRes = await http('POST', '/api/attachments', {
    cookie: adminCookie,
    body: { entityType: 'journal_entry', entityId: entry.id, filename: 'huge.bin', dataBase64: tooBig.toString('base64') },
  });
  assert.equal(tooBigRes.status, 413, JSON.stringify(tooBigRes.data));

  // Accountant deletes the medium file; audit log records uploads (base64 redacted) and deletion.
  const delMedium = await http('DELETE', `/api/attachments/${mediumRes.data.id}`, { cookie: accCookie });
  assert.equal(delMedium.status, 200);
  assert.equal(delMedium.data.deleted, true);
  assert.equal(delMedium.data.filename, 'large.bin');
  const delAgain = await http('DELETE', `/api/attachments/${mediumRes.data.id}`, { cookie: accCookie });
  assert.equal(delAgain.status, 404);

  const audit = await http('GET', '/api/audit-log?limit=50', { cookie: adminCookie });
  assert.equal(audit.status, 200);
  const entries = audit.data.entries;
  const uploadLog = entries.find((e) => e.action === 'create' && e.entityType === 'attachment' && e.entityId === String(attId));
  assert.ok(uploadLog, 'upload was audited');
  assert.equal(uploadLog.entityType, 'attachment');
  assert.equal(uploadLog.summary, `Attached café receipt.txt to journal entry #${entry.id}`);
  assert.equal(uploadLog.userEmail, 'bk@example.com');
  assert.equal(uploadLog.details.dataBase64, `[base64: ${bytes.toString('base64').length} chars]`);
  assert.equal(uploadLog.details.filename, 'café receipt.txt');
  const deleteLog = entries.find((e) => e.action === 'delete' && e.entityType === 'attachment' && e.entityId === String(mediumRes.data.id));
  assert.ok(deleteLog, 'delete was audited');
  assert.equal(deleteLog.summary, `Removed attachment "large.bin" from journal entry #${entry.id}`);
  assert.equal(deleteLog.userEmail, 'acc@example.com');
  // GET list/download are not audited.
  assert.equal(entries.filter((e) => e.summary.includes('download')).length, 0);
});
