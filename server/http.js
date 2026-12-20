// OpenBooks — tiny zero-dependency HTTP server: JSON API + static UI hosting.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './service.js';
import { SESSION_COOKIE, SESSION_TTL_DAYS, roleLabel } from './auth.js';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const MAX_BODY_BYTES = 1024 * 1024;
// A 5 MB attachment is ~6.7 MB once base64-encoded inside JSON.
const ATTACHMENT_BODY_LIMIT = Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) + 128 * 1024;
const RESTORE_BODY_LIMIT = 100 * 1024 * 1024;

/** RFC 6266 Content-Disposition value with an ASCII fallback and UTF-8 filename*. */
function contentDispositionValue(filename) {
  const clean = String(filename || 'download.bin').replace(/[\r\n]/g, '');
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download.bin';
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function sendJson(res, status, data, cookies = []) {
  const body = JSON.stringify(data);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (cookies.length) headers['Set-Cookie'] = cookies;
  res.writeHead(status, headers);
  res.end(body);
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    const raw = part.slice(idx + 1).trim();
    try { out[key] = decodeURIComponent(raw); } catch { out[key] = raw; }
  }
  return out;
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  return !!req.socket?.encrypted;
}

function sessionCookie(token, req) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_DAYS * 24 * 60 * 60}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie(req) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

// --- authorization rules -----------------------------------------------------
const PUBLIC_ANY = new Set(['/api/auth/login', '/api/auth/logout', '/api/auth/bootstrap', '/api/auth/me']);
const PUBLIC_GET = new Set(['/api/meta', '/api/company', '/api/company/setup']);

function isPublicRoute(method, pathname) {
  if (PUBLIC_ANY.has(pathname)) return true;
  return (method === 'GET' || method === 'HEAD') && PUBLIC_GET.has(pathname);
}

function matchesPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

// Areas a bookkeeper may not change (accountant + admin only).
const ACCOUNTANT_ONLY_PREFIXES = ['/api/accounts', '/api/terms', '/api/tax-codes', '/api/company'];

/** Returns null when allowed, otherwise { status, error }. User is always authenticated here. */
function authorize(method, pathname, user) {
  if (pathname === '/api/auth/change-password') return null;
  if (matchesPrefix(pathname, '/api/users')) {
    return user.role === 'admin' ? null : { status: 403, error: 'Only an administrator can manage users' };
  }
  if (matchesPrefix(pathname, '/api/backup')) {
    return user.role === 'admin' ? null : { status: 403, error: 'Only an administrator can back up or restore data' };
  }
  if (matchesPrefix(pathname, '/api/audit-log')) {
    return ['admin', 'accountant'].includes(user.role)
      ? null
      : { status: 403, error: 'Only administrators and accountants can view the audit log' };
  }
  if (method === 'GET' || method === 'HEAD') return null;
  if (user.role === 'admin' || user.role === 'accountant') return null;
  if (user.role === 'bookkeeper') {
    if (ACCOUNTANT_ONLY_PREFIXES.some((p) => matchesPrefix(pathname, p))) {
      return { status: 403, error: `Your role (${roleLabel(user.role)}) cannot change accounts, settings or company setup` };
    }
    return null;
  }
  if (user.role === 'viewer') {
    if (method === 'POST' && (pathname === '/api/import/preview' || pathname === '/api/reconciliations/preview')) return null;
    return { status: 403, error: 'Your role (Viewer) is read-only' };
  }
  return { status: 403, error: 'You do not have permission to perform this action' };
}

// Small in-memory brute-force guard for the sign-in endpoint (per client IP).
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 15;
const loginFailures = new Map();

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function readJsonBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new AppError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new AppError(400, 'Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// --- audit trail helpers ----------------------------------------------------
const AUDIT_ENTITY_BY_SEGMENT = {
  accounts: 'account', terms: 'payment_term', 'tax-codes': 'tax_code', customers: 'customer',
  vendors: 'vendor', items: 'item', invoices: 'invoice', 'credit-memos': 'credit_memo',
  bills: 'bill', payments: 'payment', 'bill-payments': 'bill_payment', users: 'user',
  reconciliations: 'reconciliation', journal: 'journal_entry', attachments: 'attachment',
};
const AUDIT_ACTION_BY_METHOD = { POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'delete' };
const AUDIT_LABELS = {
  account: 'account', payment_term: 'payment term', tax_code: 'tax code', customer: 'customer',
  vendor: 'vendor', item: 'item', invoice: 'invoice', credit_memo: 'credit memo', bill: 'bill',
  payment: 'customer payment', bill_payment: 'bill payment', user: 'user',
  journal_entry: 'journal entry', reconciliation: 'reconciliation', attachment: 'attachment',
};
const AUDIT_VERBS = { create: 'Created', update: 'Updated', delete: 'Deleted', apply: 'Applied', void: 'Voided' };

function sanitizeAuditObject(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (/password/i.test(key)) out[key] = '[redacted]';
    else if (key === 'content' && typeof value === 'string') out[key] = `[${value.length} chars]`;
    else if (key === 'dataBase64' && typeof value === 'string') out[key] = `[base64: ${value.length} chars]`;
    else if (key === 'backup') out[key] = '[backup file]';
    else if (Array.isArray(value)) out[key] = `[${value.length} items]`;
    else if (value && typeof value === 'object') out[key] = sanitizeAuditObject(value);
    else out[key] = value;
  }
  return out;
}

function auditDetails(body) {
  if (body === undefined || body === null) return null;
  if (typeof body !== 'object' || Array.isArray(body)) return null;
  const safe = sanitizeAuditObject(body);
  return Object.keys(safe).length ? safe : null;
}

function fmtAuditCents(cents) {
  const n = Number(cents);
  return `$${(Number.isFinite(n) ? n / 100 : 0).toFixed(2)}`;
}

/** Turn a successful mutating API call into an audit log entry (or null to skip). */
function describeAudit({ method, pathname, params, body, result, sessionUser }) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  if (pathname === '/api/import/preview' || pathname === '/api/reconciliations/preview') return null;
  const details = auditDetails(body);
  const actor = result?.user || result?.admin || sessionUser || null;
  const make = (action, entityType, entityId, summary) => ({
    action, entityType, entityId: entityId ?? '', summary, details, actor,
  });

  if (pathname === '/api/auth/login') {
    return make('login', 'session', '', `Signed in as ${result?.user?.email || body?.email || 'user'}`);
  }
  if (pathname === '/api/auth/logout') return make('logout', 'session', '', 'Signed out');
  if (pathname === '/api/auth/bootstrap') {
    return make('create', 'user', result?.user?.id, `Created first administrator ${result?.user?.email || ''}`);
  }
  if (pathname === '/api/auth/change-password') return make('change_password', 'user', sessionUser?.id, 'Changed own password');

  if (pathname === '/api/company/setup' && method === 'POST') {
    return make('setup', 'company', 1, `Created company "${result?.company?.name || body?.name || ''}" with administrator ${result?.admin?.email || ''}`);
  }
  if (pathname === '/api/company' && method === 'PUT') {
    return make('update', 'company', 1, `Updated company settings${result?.name ? ` — ${result.name}` : ''}`);
  }
  if (pathname === '/api/backup/restore') return make('restore', 'backup', '', 'Restored data from a backup file');
  if (pathname === '/api/attachments' && method === 'POST') {
    const a = result || {};
    const entity = String(a.entityType || body?.entityType || '').replace(/_/g, ' ');
    const entityId = a.entityId ?? body?.entityId ?? '';
    return make('create', 'attachment', a.id ?? '', `Attached ${a.filename || body?.filename || 'file'} to ${entity} #${entityId}`.trim());
  }
  const attachmentMatch = pathname.match(/^\/api\/attachments\/(\d+)$/);
  if (attachmentMatch && method === 'DELETE') {
    const entity = String(result?.entityType || '').replace(/_/g, ' ');
    const suffix = entity ? ` from ${entity} #${result?.entityId ?? ''}` : '';
    return make('delete', 'attachment', attachmentMatch[1],
      `Removed attachment ${result?.filename ? `"${result.filename}"` : `#${attachmentMatch[1]}`}${suffix}`);
  }
  if (pathname === '/api/journal' && method === 'POST') {
    const no = result?.entryNo ?? result?.id ?? '';
    return make('create', 'journal_entry', result?.id ?? '', `Posted journal entry #${no}${result?.memo ? ` — ${result.memo}` : ''}`);
  }
  const journalVoid = pathname.match(/^\/api\/journal\/(\d+)\/void$/);
  if (journalVoid && method === 'POST') {
    const v = result?.voidedEntry;
    const rev = result?.reversalEntry;
    return make('void', 'journal_entry', v?.id ?? journalVoid[1],
      `Voided journal entry #${v?.entryNo ?? journalVoid[1]}${rev?.entryNo ? ` with reversal entry #${rev.entryNo}` : ''}`);
  }
  if (pathname === '/api/import/commit') {
    const s = result?.summary || {};
    return make('import', 'import_batch', result?.batchId,
      `Imported ${s.imported ?? 0} of ${s.total ?? 0} rows${body?.filename ? ` from ${body.filename}` : ''}`);
  }
  const reconIdMatch = pathname.match(/^\/api\/reconciliations\/(\d+)$/);
  if (reconIdMatch && method === 'DELETE') {
    return make('delete', 'reconciliation', reconIdMatch[1], `Deleted reconciliation #${reconIdMatch[1]}`);
  }
  if (pathname === '/api/reconciliations' && method === 'POST') {
    const r = result?.reconciliation || {};
    return make('reconcile', 'reconciliation', r.id,
      `Completed reconciliation for ${r.accountNumber || ''} ${r.accountName || ''} through ${r.statementDate || ''} (statement balance ${fmtAuditCents(r.statementBalance)})`.replace(/\s+/g, ' ').trim());
  }

  const parts = pathname.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const segment = parts[1];
    const entityType = AUDIT_ENTITY_BY_SEGMENT[segment];
    if (entityType) {
      const id = params?.id ?? result?.id ?? '';
      let action = AUDIT_ACTION_BY_METHOD[method] || method.toLowerCase();
      let suffix = '';
      if (pathname.endsWith('/apply')) { action = 'apply'; suffix = ' (applied)'; }
      if (segment === 'users') {
        const email = result?.email || body?.email || '';
        if (action === 'create') return make('create', 'user', result?.id ?? '', `Created user ${email}${result?.role ? ` (${result.role})` : ''}`);
        if (action === 'update') return make('update', 'user', id, `Updated user ${result?.email || email || `#${id}`}${result?.role ? ` (${result.role})` : ''}`);
        return make('delete', 'user', id, `Deleted user #${id}`);
      }
      const label = AUDIT_LABELS[entityType] || entityType;
      const name = result?.name || '';
      const verb = AUDIT_VERBS[action] || action;
      const summary = `${verb} ${label}${name ? ` ${name}` : ''}${id && !name ? ` #${id}` : ''}${suffix}`;
      return make(action, entityType, id, summary);
    }
  }
  const segment = parts[1] || 'api';
  return make(AUDIT_ACTION_BY_METHOD[method] || method.toLowerCase(), segment, params?.id ?? result?.id ?? '', `${method} ${pathname}`);
}

export function createServer({ service, publicDir }) {
  const routes = [];
  const route = (method, pattern, handler) => {
    routes.push({ method, parts: pattern.split('/').filter(Boolean), handler });
  };

  // --- auth & users
  route('GET', '/api/auth/me', async ({ user }) => ({
    authenticated: !!user,
    user: user || null,
    hasUsers: await service.hasUsers(),
  }));
  route('POST', '/api/auth/login', async ({ body, req, setCookie }) => {
    const ip = clientIp(req);
    const now = Date.now();
    const rec = loginFailures.get(ip);
    if (rec && rec.until > now) {
      throw new AppError(429, 'Too many failed sign-in attempts. Please try again in a few minutes.');
    }
    if (rec && now - rec.first > LOGIN_WINDOW_MS) loginFailures.delete(ip);
    try {
      const result = await service.authenticate(body?.email, body?.password);
      loginFailures.delete(ip);
      setCookie(sessionCookie(result.token, req));
      return { user: result.user };
    } catch (err) {
      if (err instanceof AppError && err.status === 401) {
        const cur = loginFailures.get(ip) || { count: 0, first: now, until: 0 };
        cur.count += 1;
        if (cur.count >= LOGIN_MAX_FAILURES) cur.until = now + LOGIN_WINDOW_MS;
        loginFailures.set(ip, cur);
      }
      throw err;
    }
  });
  route('POST', '/api/auth/logout', async ({ token, req, setCookie }) => {
    await service.logout(token);
    setCookie(clearSessionCookie(req));
    return { ok: true };
  });
  route('POST', '/api/auth/bootstrap', async ({ body, req, setCookie }) => {
    const result = await service.bootstrapAdmin(body || {});
    setCookie(sessionCookie(result.token, req));
    return { user: result.user };
  });
  route('POST', '/api/auth/change-password', async ({ user, token, body }) => ({
    user: await service.changePassword(user.id, {
      currentPassword: body?.currentPassword,
      newPassword: body?.newPassword,
      keepToken: token,
    }),
  }));

  route('GET', '/api/users', async () => ({ users: await service.listUsers() }));
  route('POST', '/api/users', async ({ body }) => service.createUser(body || {}));
  route('PUT', '/api/users/:id', async ({ params, body }) => service.updateUser(params.id, body || {}));
  route('DELETE', '/api/users/:id', async ({ params, user }) =>
    service.deleteUser(params.id, { actorId: user.id }));

  // --- QuickBooks import (SP5)
  route('GET', '/api/import/meta', () => service.importMeta());
  route('GET', '/api/import/batches', async () => ({ batches: await service.listImportBatches() }));
  route('POST', '/api/import/preview', async ({ body }) => service.previewImport(body));
  route('POST', '/api/import/commit', async ({ body }) => service.commitImport(body));

  // --- company & meta
  route('GET', '/api/meta', () => service.meta());
  route('GET', '/api/company', () => service.getCompany());
  route('PUT', '/api/company', async ({ body }) => service.updateCompany(body));
  route('GET', '/api/company/setup', () => service.companySetupInfo());
  route('POST', '/api/company/setup', async ({ body, req, setCookie }) => {
    const result = await service.setupCompany(body || {});
    const token = await service.createSessionForUser(result.admin.id);
    setCookie(sessionCookie(token, req));
    return result;
  });

  // --- accounts
  route('GET', '/api/accounts', async () => ({ accounts: await service.listAccounts() }));
  route('POST', '/api/accounts', async ({ body }) => service.createAccount(body));
  route('GET', '/api/accounts/:id', async ({ params }) => service.getAccount(params.id));
  route('PUT', '/api/accounts/:id', async ({ params, body }) => service.updateAccount(params.id, body));
  route('DELETE', '/api/accounts/:id', async ({ params }) => service.deleteAccount(params.id));

  // --- journal
  route('GET', '/api/journal', async ({ query }) => ({
    entries: await service.listEntries({ limit: query.get('limit') ?? undefined }),
  }));
  route('POST', '/api/journal', async ({ body }) => service.createEntry(body));
  route('GET', '/api/journal/:id', async ({ params }) => service.getEntry(params.id));
  route('POST', '/api/journal/:id/void', async ({ params, user }) => service.voidEntry(params.id, { userId: user.id }));
  route('DELETE', '/api/journal/:id', async ({ params }) => service.deleteEntry(params.id));

  // --- lists: payment terms, tax codes, customers, vendors, items (SP2)
  route('GET', '/api/terms', async () => ({ terms: await service.listTerms() }));
  route('POST', '/api/terms', async ({ body }) => service.createTerm(body));
  route('PUT', '/api/terms/:id', async ({ params, body }) => service.updateTerm(params.id, body));
  route('DELETE', '/api/terms/:id', async ({ params }) => service.deleteTerm(params.id));

  route('GET', '/api/tax-codes', async () => ({ taxCodes: await service.listTaxCodes() }));
  route('POST', '/api/tax-codes', async ({ body }) => service.createTaxCode(body));
  route('PUT', '/api/tax-codes/:id', async ({ params, body }) => service.updateTaxCode(params.id, body));
  route('DELETE', '/api/tax-codes/:id', async ({ params }) => service.deleteTaxCode(params.id));

  route('GET', '/api/customers', async () => ({ customers: await service.listCustomers() }));
  route('POST', '/api/customers', async ({ body }) => service.createCustomer(body));
  route('GET', '/api/customers/:id', async ({ params }) => service.getCustomer(params.id));
  route('PUT', '/api/customers/:id', async ({ params, body }) => service.updateCustomer(params.id, body));
  route('DELETE', '/api/customers/:id', async ({ params }) => service.deleteCustomer(params.id));

  route('GET', '/api/vendors', async () => ({ vendors: await service.listVendors() }));
  route('POST', '/api/vendors', async ({ body }) => service.createVendor(body));
  route('GET', '/api/vendors/:id', async ({ params }) => service.getVendor(params.id));
  route('PUT', '/api/vendors/:id', async ({ params, body }) => service.updateVendor(params.id, body));
  route('DELETE', '/api/vendors/:id', async ({ params }) => service.deleteVendor(params.id));

  route('GET', '/api/items', async () => ({ items: await service.listItems() }));
  route('POST', '/api/items', async ({ body }) => service.createItem(body));
  route('GET', '/api/items/:id', async ({ params }) => service.getItem(params.id));
  route('PUT', '/api/items/:id', async ({ params, body }) => service.updateItem(params.id, body));
  route('DELETE', '/api/items/:id', async ({ params }) => service.deleteItem(params.id));

  // --- transactions: invoices, credit memos, bills, payments (SP3)
  route('GET', '/api/invoices', async ({ query }) => ({
    invoices: await service.listInvoices({ customerId: query.get('customerId') ?? undefined }),
  }));
  route('POST', '/api/invoices', async ({ body }) => service.createInvoice(body));
  route('GET', '/api/invoices/:id', async ({ params }) => service.getInvoice(params.id));
  route('DELETE', '/api/invoices/:id', async ({ params }) => service.deleteInvoice(params.id));

  route('GET', '/api/credit-memos', async () => ({ creditMemos: await service.listCreditMemos() }));
  route('POST', '/api/credit-memos', async ({ body }) => service.createCreditMemo(body));
  route('GET', '/api/credit-memos/:id', async ({ params }) => service.getCreditMemo(params.id));
  route('POST', '/api/credit-memos/:id/apply', async ({ params, body }) => service.applyCreditMemo(params.id, body));
  route('DELETE', '/api/credit-memos/:id', async ({ params }) => service.deleteCreditMemo(params.id));

  route('GET', '/api/bills', async ({ query }) => ({
    bills: await service.listBills({ vendorId: query.get('vendorId') ?? undefined }),
  }));
  route('POST', '/api/bills', async ({ body }) => service.createBill(body));
  route('GET', '/api/bills/:id', async ({ params }) => service.getBill(params.id));
  route('DELETE', '/api/bills/:id', async ({ params }) => service.deleteBill(params.id));

  route('GET', '/api/payments', async () => ({ payments: await service.listPayments() }));
  route('POST', '/api/payments', async ({ body }) => service.createPayment(body));
  route('GET', '/api/payments/:id', async ({ params }) => service.getPayment(params.id));
  route('POST', '/api/payments/:id/apply', async ({ params, body }) => service.applyPayment(params.id, body));
  route('DELETE', '/api/payments/:id', async ({ params }) => service.deletePayment(params.id));

  route('GET', '/api/bill-payments', async () => ({ billPayments: await service.listBillPayments() }));
  route('POST', '/api/bill-payments', async ({ body }) => service.createBillPayment(body));
  route('GET', '/api/bill-payments/:id', async ({ params }) => service.getBillPayment(params.id));
  route('DELETE', '/api/bill-payments/:id', async ({ params }) => service.deleteBillPayment(params.id));

  // --- reports
  route('GET', '/api/reports/trial-balance', async ({ query }) => {
    const asOf = query.get('asOf') ?? undefined;
    return query.get('format') === 'csv'
      ? service.trialBalanceCsv({ asOf })
      : service.trialBalance(asOf);
  });
  route('GET', '/api/reports/general-ledger', async ({ query }) => {
    const accountId = query.get('accountId');
    const from = query.get('from') ?? undefined;
    const to = query.get('to') ?? undefined;
    return query.get('format') === 'csv'
      ? service.generalLedgerCsv(accountId, from, to)
      : service.generalLedger(accountId, from, to);
  });

  // --- financial reports (SP4) — add ?format=csv to download a CSV
  route('GET', '/api/reports/profit-and-loss', async ({ query }) => {
    const input = { from: query.get('from') ?? undefined, to: query.get('to') ?? undefined };
    return query.get('format') === 'csv' ? service.profitAndLossCsv(input) : service.profitAndLoss(input);
  });
  route('GET', '/api/reports/balance-sheet', async ({ query }) => {
    const input = { asOf: query.get('asOf') ?? undefined };
    return query.get('format') === 'csv' ? service.balanceSheetCsv(input) : service.balanceSheet(input);
  });
  route('GET', '/api/reports/ar-aging', async ({ query }) => {
    const input = { asOf: query.get('asOf') ?? undefined };
    return query.get('format') === 'csv' ? service.arAgingCsv(input) : service.arAging(input);
  });
  route('GET', '/api/reports/ap-aging', async ({ query }) => {
    const input = { asOf: query.get('asOf') ?? undefined };
    return query.get('format') === 'csv' ? service.apAgingCsv(input) : service.apAging(input);
  });
  route('GET', '/api/reports/cash-flow', async ({ query }) => {
    const input = { from: query.get('from') ?? undefined, to: query.get('to') ?? undefined };
    return query.get('format') === 'csv' ? service.cashFlowCsv(input) : service.cashFlow(input);
  });

  // --- dashboard
  route('GET', '/api/dashboard', async () => service.dashboard());

  // --- SP6: bank reconciliation, audit log, backup & restore
  route('POST', '/api/reconciliations/preview', async ({ body }) => service.reconciliationPreview(body || {}));
  route('GET', '/api/reconciliations', async ({ query }) => ({
    reconciliations: await service.listReconciliations({ accountId: query.get('accountId') ?? undefined }),
  }));
  route('POST', '/api/reconciliations', async ({ body, user }) =>
    service.completeReconciliation(body || {}, { userId: user.id }));
  route('DELETE', '/api/reconciliations/:id', async ({ params }) => service.deleteReconciliation(params.id));

  route('GET', '/api/audit-log', async ({ query }) => service.listAuditLog({
    limit: query.get('limit') ?? undefined,
    offset: query.get('offset') ?? undefined,
    action: query.get('action') ?? undefined,
    entityType: query.get('entityType') ?? undefined,
  }));

  route('GET', '/api/backup/export', async () => {
    const backup = await service.exportBackup();
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    return {
      file: {
        filename: `openbooks-backup-${stamp}.json`,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(backup),
      },
    };
  });
  route('POST', '/api/backup/restore', async ({ body, req, setCookie, user }) => {
    const result = await service.restoreBackup({ ...(body || {}), preferredAdminEmail: user?.email });
    const token = await service.createSessionForUser(result.admin.id);
    setCookie(sessionCookie(token, req));
    return { restored: result.restored, user: result.admin };
  });

  // --- SP6: attachments (receipts, bills, contracts — stored on the server)
  route('GET', '/api/attachments', async ({ query }) => ({
    attachments: await service.listAttachments(query.get('entityType'), query.get('entityId')),
  }));
  route('POST', '/api/attachments', async ({ body, user }) =>
    service.uploadAttachment(body || {}, { userId: user.id, userName: user.name }));
  route('GET', '/api/attachments/:id/download', async ({ params }) => {
    const file = await service.getAttachmentFile(params.id);
    return {
      file: {
        filename: file.filename,
        contentType: file.mimeType,
        buffer: file.buffer,
      },
    };
  });
  route('DELETE', '/api/attachments/:id', async ({ params }) => service.deleteAttachment(params.id));

  const publicRoot = path.resolve(publicDir);

  async function serveStatic(req, res, pathname) {
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return sendJson(res, 400, { error: 'Bad path' });
    }
    const rel = decoded.replace(/^[/\\]+/, '');
    let full = path.resolve(publicRoot, rel || 'index.html');
    if (full !== publicRoot && !full.startsWith(publicRoot + path.sep)) {
      return sendJson(res, 404, { error: 'Not found' });
    }
    try {
      const data = await readFile(full);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    } catch {
      // SPA fallback: unknown non-API paths return index.html
      try {
        const data = await readFile(path.join(publicRoot, 'index.html'));
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(data);
      } catch {
        sendJson(res, 404, { error: 'Not found' });
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { error: 'Method not allowed' });
        }
        return await serveStatic(req, res, url.pathname);
      }

      const parts = url.pathname.split('/').filter(Boolean);
      let matchedRoute = null;
      let params = null;
      for (const r of routes) {
        if (r.method !== req.method) continue;
        if (r.parts.length !== parts.length) continue;
        const candidate = {};
        let matched = true;
        for (let i = 0; i < parts.length; i++) {
          if (r.parts[i].startsWith(':')) {
            try {
              candidate[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
            } catch {
              return sendJson(res, 400, { error: 'Bad path parameter encoding' });
            }
          } else if (r.parts[i] !== parts[i]) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        matchedRoute = r;
        params = candidate;
        break;
      }
      if (!matchedRoute) {
        return sendJson(res, 404, { error: `No API route for ${req.method} ${url.pathname}` });
      }

      // --- session + role checks
      const cookies = [];
      const setCookie = (value) => cookies.push(value);
      const token = parseCookies(req)[SESSION_COOKIE] || null;
      const user = token ? await service.getSessionUser(token) : null;
      const isSetupPost = req.method === 'POST' && url.pathname === '/api/company/setup';
      if (!isPublicRoute(req.method, url.pathname)) {
        if (isSetupPost) {
          if (!user) {
            if (await service.hasUsers()) {
              return sendJson(res, 401, { error: 'Please sign in as an administrator to set up a new company' });
            }
          } else if (user.role !== 'admin') {
            return sendJson(res, 403, { error: 'Only an administrator can set up a new company' });
          }
        } else if (!user) {
          return sendJson(res, 401, { error: 'Please sign in to continue' });
        } else {
          const denied = authorize(req.method, url.pathname, user);
          if (denied) return sendJson(res, denied.status, { error: denied.error });
        }
      }

      let bodyLimit = MAX_BODY_BYTES;
      if (url.pathname === '/api/backup/restore') bodyLimit = RESTORE_BODY_LIMIT;
      else if (req.method === 'POST' && url.pathname === '/api/attachments') bodyLimit = ATTACHMENT_BODY_LIMIT;
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJsonBody(req, bodyLimit) : undefined;
      const result = await matchedRoute.handler({
        params, query: url.searchParams, body, req, res, user, token, setCookie,
      });

      // Audit trail: record every successful mutating API call (never breaks the response).
      try {
        const info = describeAudit({ method: req.method, pathname: url.pathname, params, body, result, sessionUser: user });
        if (info) {
          await service.recordAudit({
            userId: info.actor?.id ?? null,
            userName: info.actor?.name || '',
            userEmail: info.actor?.email || '',
            action: info.action,
            entityType: info.entityType,
            entityId: info.entityId,
            summary: info.summary,
            details: info.details,
          });
        }
      } catch (err) {
        console.error('audit log failed:', err.message);
      }

      if (result && typeof result === 'object' && typeof result.csv === 'string') {
        const csv = result.csv;
        const headers = {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': contentDispositionValue(result.filename || 'report.csv'),
          'Content-Length': Buffer.byteLength(csv),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (cookies.length) headers['Set-Cookie'] = cookies;
        res.writeHead(200, headers);
        return res.end(csv);
      }
      if (result && typeof result === 'object' && result.file
          && (typeof result.file.body === 'string' || Buffer.isBuffer(result.file.buffer))) {
        const file = result.file;
        const payload = Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.from(file.body);
        const headers = {
          'Content-Type': file.contentType || 'application/octet-stream',
          'Content-Disposition': contentDispositionValue(file.filename || 'download.bin'),
          'Content-Length': payload.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        };
        if (cookies.length) headers['Set-Cookie'] = cookies;
        res.writeHead(200, headers);
        return res.end(payload);
      }
      return sendJson(res, 200, result ?? { ok: true }, cookies);
    } catch (err) {
      const status = err instanceof AppError ? err.status : 500;
      if (status >= 500) console.error(err);
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || 'Internal server error' });
      } else {
        res.end();
      }
    }
  });

  return server;
}
