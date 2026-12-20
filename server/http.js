// OpenBooks — tiny zero-dependency HTTP server: JSON API + static UI hosting.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './service.js';
import { SESSION_COOKIE, SESSION_TTL_DAYS, roleLabel } from './auth.js';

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
  if (method === 'GET' || method === 'HEAD') return null;
  if (user.role === 'admin' || user.role === 'accountant') return null;
  if (user.role === 'bookkeeper') {
    if (ACCOUNTANT_ONLY_PREFIXES.some((p) => matchesPrefix(pathname, p))) {
      return { status: 403, error: `Your role (${roleLabel(user.role)}) cannot change accounts, settings or company setup` };
    }
    return null;
  }
  if (user.role === 'viewer') {
    if (method === 'POST' && pathname === '/api/import/preview') return null;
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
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

      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJsonBody(req) : undefined;
      const result = await matchedRoute.handler({
        params, query: url.searchParams, body, req, res, user, token, setCookie,
      });
      if (result && typeof result === 'object' && typeof result.csv === 'string') {
        const csv = result.csv;
        const filename = String(result.filename || 'report.csv').replace(/["\\\r\n]/g, '');
        const headers = {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': Buffer.byteLength(csv),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (cookies.length) headers['Set-Cookie'] = cookies;
        res.writeHead(200, headers);
        return res.end(csv);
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
