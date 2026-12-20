import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, loadConfig, seed } from '../server/db.js';
import { createService, AppError } from '../server/service.js';
import { createServer } from '../server/http.js';
import {
  ROLE_VALUES, normalizeEmail, hashPassword, verifyPassword, passwordProblem,
} from '../server/auth.js';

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

async function http(method, p, { body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const sessionSet = setCookies.find((c) => c.startsWith('ob_session='));
  const sessionCookie = sessionSet ? sessionSet.split(';')[0] : null;
  return { status: res.status, data, setCookies, sessionCookie };
}

const ADMIN = {
  adminName: 'Admin User',
  adminEmail: 'admin@example.com',
  adminPassword: 'password123',
};

// ============================================================ pure helpers
test('auth helpers: password hashing, verification, policy and role list', () => {
  assert.equal(normalizeEmail('  Admin@Example.COM '), 'admin@example.com');
  assert.equal(normalizeEmail(null), '');
  const hash = hashPassword('s3cret-pass');
  assert.match(hash, /^scrypt\$16384\$8\$1\$/);
  assert.notEqual(hash, hashPassword('s3cret-pass'), 'each hash uses a fresh salt');
  assert.ok(!hash.includes('s3cret-pass'));
  assert.equal(verifyPassword('s3cret-pass', hash), true);
  assert.equal(verifyPassword('wrong', hash), false);
  assert.equal(verifyPassword('s3cret-pass', 'garbage'), false);
  assert.equal(verifyPassword('s3cret-pass', ''), false);
  assert.match(passwordProblem('short'), /at least 8/);
  assert.match(passwordProblem(undefined), /at least 8/);
  assert.match(passwordProblem('x'.repeat(201)), /at most 200/);
  assert.equal(passwordProblem('longenough'), '');
  assert.deepEqual(ROLE_VALUES, ['admin', 'accountant', 'bookkeeper', 'viewer']);
});

// ======================================================= service: users
test('user management: create/update/delete users with roles, guards and sessions', async () => {
  await reset();
  const setup = await svc.setupCompany({ ...ADMIN, name: 'Auth Test Co' });
  const admin = setup.admin;
  assert.equal(admin.role, 'admin');

  // Create one user per role; emails are normalized and unique case-insensitively.
  const accountant = await svc.createUser({ name: 'Dana Accountant', email: '  Dana@Example.com ', password: 'password123', role: 'accountant' });
  const bookkeeper = await svc.createUser({ name: 'Bob Bookkeeper', email: 'bob@example.com', password: 'password123', role: 'bookkeeper' });
  const viewer = await svc.createUser({ name: 'Vera Viewer', email: 'vera@example.com', password: 'password123', role: 'viewer' });
  assert.equal(accountant.email, 'dana@example.com');
  assert.equal(accountant.role, 'accountant');
  assert.equal(bookkeeper.role, 'bookkeeper');
  assert.equal(viewer.role, 'viewer');
  assert.equal(accountant.passwordHash, undefined);
  assert.equal((await svc.listUsers()).length, 4);

  await assert.rejects(
    svc.createUser({ name: 'Dup', email: 'DANA@example.com', password: 'password123', role: 'viewer' }),
    isAppError(409, /already exists/)
  );
  await assert.rejects(
    svc.createUser({ name: 'Bad Role', email: 'badrole@example.com', password: 'password123', role: 'owner' }),
    isAppError(400, /Role must be one of/)
  );
  await assert.rejects(
    svc.createUser({ name: 'Short Pw', email: 'short@example.com', password: 'short', role: 'viewer' }),
    isAppError(400, /at least 8/)
  );
  await assert.rejects(
    svc.createUser({ name: 'Bad Email', email: 'nope', password: 'password123', role: 'viewer' }),
    isAppError(400, /Email is not valid/)
  );
  await assert.rejects(
    svc.createUser({ name: '  ', email: 'noname@example.com', password: 'password123', role: 'viewer' }),
    isAppError(400, /User name is required/)
  );

  // Update fields, role and active flag.
  const updated = await svc.updateUser(accountant.id, { name: 'Dana Senior', role: 'bookkeeper' });
  assert.equal(updated.name, 'Dana Senior');
  assert.equal(updated.role, 'bookkeeper');
  const deactivated = await svc.updateUser(viewer.id, { isActive: false });
  assert.equal(deactivated.isActive, false);
  await assert.rejects(svc.authenticate('vera@example.com', 'password123'), isAppError(403, /inactive/));
  assert.equal((await svc.updateUser(viewer.id, { isActive: true })).isActive, true);
  await assert.rejects(svc.updateUser(viewer.id, { email: 'bob@example.com' }), isAppError(409, /already exists/));
  await assert.rejects(svc.updateUser(viewer.id, { role: 'root' }), isAppError(400, /Role must be one of/));
  await assert.rejects(svc.updateUser(999999, { name: 'Ghost' }), isAppError(404, /User not found/));

  // Sole-admin protection.
  await assert.rejects(svc.updateUser(admin.id, { role: 'accountant' }), isAppError(400, /At least one active administrator/));
  await assert.rejects(svc.updateUser(admin.id, { isActive: false }), isAppError(400, /At least one active administrator/));
  await assert.rejects(svc.deleteUser(admin.id), isAppError(400, /At least one active administrator/));
  await assert.rejects(svc.deleteUser(admin.id, { actorId: admin.id }), isAppError(400, /cannot delete your own account/));

  // With a second admin, the first can step down and be deleted by the second.
  const admin2 = await svc.createUser({ name: 'Second Admin', email: 'admin2@example.com', password: 'password123', role: 'admin' });
  const demoted = await svc.updateUser(admin.id, { role: 'accountant' });
  assert.equal(demoted.role, 'accountant');
  assert.equal((await svc.getUser(admin2.id)).role, 'admin');
  assert.deepEqual(await svc.deleteUser(admin.id, { actorId: admin2.id }), { ok: true });
  await assert.rejects(svc.getUser(admin.id), isAppError(404, /User not found/));
  await assert.rejects(svc.authenticate('admin@example.com', 'password123'), isAppError(401));
  // admin2 is now the last admin again.
  await assert.rejects(svc.deleteUser(admin2.id), isAppError(400, /At least one active administrator/));

  // Sessions: sign in, validate, sign out.
  const login = await svc.authenticate('DANA@example.com', 'password123');
  assert.equal(login.user.id, accountant.id);
  assert.equal((await svc.getSessionUser(login.token)).id, accountant.id);
  assert.equal(await svc.getSessionUser('not-a-real-token'), null);
  assert.equal(await svc.getSessionUser(''), null);
  await svc.logout(login.token);
  assert.equal(await svc.getSessionUser(login.token), null);
  await assert.rejects(svc.authenticate('dana@example.com', 'nope'), isAppError(401, /Invalid email or password/));
  await assert.rejects(svc.authenticate('ghost@example.com', 'password123'), isAppError(401, /Invalid email or password/));

  // Password change keeps the current session, revokes the others, and swaps the password.
  const s1 = await svc.authenticate('dana@example.com', 'password123');
  const s2 = await svc.authenticate('dana@example.com', 'password123');
  await assert.rejects(
    svc.changePassword(accountant.id, { currentPassword: 'wrong', newPassword: 'newpassword456', keepToken: s1.token }),
    isAppError(400, /Current password is incorrect/)
  );
  await assert.rejects(
    svc.changePassword(accountant.id, { currentPassword: 'password123', newPassword: 'short', keepToken: s1.token }),
    isAppError(400, /at least 8/)
  );
  const changed = await svc.changePassword(accountant.id, {
    currentPassword: 'password123', newPassword: 'newpassword456', keepToken: s1.token,
  });
  assert.equal(changed.id, accountant.id);
  assert.equal((await svc.getSessionUser(s1.token)).id, accountant.id);
  assert.equal(await svc.getSessionUser(s2.token), null);
  await assert.rejects(svc.authenticate('dana@example.com', 'password123'), isAppError(401));
  assert.equal((await svc.authenticate('dana@example.com', 'newpassword456')).user.id, accountant.id);

  // Admin password reset revokes that user's sessions.
  const beforeReset = await svc.authenticate('dana@example.com', 'newpassword456');
  const resetUser = await svc.updateUser(accountant.id, { password: 'resetpassword789' });
  assert.equal(resetUser.id, accountant.id);
  assert.equal(await svc.getSessionUser(beforeReset.token), null);
  await assert.rejects(svc.authenticate('dana@example.com', 'newpassword456'), isAppError(401));
  assert.equal((await svc.authenticate('dana@example.com', 'resetpassword789')).user.id, accountant.id);
});

// ======================================================= service: bootstrap
test('bootstrap admin: only works while no users exist, then sessions behave', async () => {
  await reset();
  assert.equal(await svc.hasUsers(), false);
  await assert.rejects(
    svc.bootstrapAdmin({ name: 'A', email: 'bad-email', password: 'password123' }),
    isAppError(400, /Email is not valid/)
  );
  await assert.rejects(
    svc.bootstrapAdmin({ name: 'A', email: 'a@example.com', password: 'short' }),
    isAppError(400, /at least 8/)
  );
  assert.equal(await svc.hasUsers(), false);

  const first = await svc.bootstrapAdmin({ name: 'First Admin', email: 'first@example.com', password: 'password123' });
  assert.equal(first.user.role, 'admin');
  assert.equal(first.user.email, 'first@example.com');
  assert.ok(first.token);
  assert.equal((await svc.getSessionUser(first.token)).id, first.user.id);
  assert.equal(await svc.hasUsers(), true);

  await assert.rejects(
    svc.bootstrapAdmin({ name: 'Second', email: 'second@example.com', password: 'password123' }),
    isAppError(409, /already exists/)
  );
  assert.equal((await svc.listUsers()).length, 1);
});

// ======================================================== HTTP: auth & RBAC
test('HTTP auth: cookies, login/logout, users API and role permissions', async () => {
  await reset();

  // Without any users, POST /api/company/setup is open and signs the new admin in.
  const setup = await http('POST', '/api/company/setup', {
    body: { ...ADMIN, name: 'HTTP Books LLC' },
  });
  assert.equal(setup.status, 200);
  assert.equal(setup.data.company.name, 'HTTP Books LLC');
  assert.equal(setup.data.admin.role, 'admin');
  assert.ok(setup.sessionCookie?.startsWith('ob_session='));
  const cookieHeader = setup.setCookies.find((c) => c.startsWith('ob_session=')) || '';
  assert.match(cookieHeader, /HttpOnly/i);
  assert.match(cookieHeader, /SameSite=Lax/i);
  assert.match(cookieHeader, /Path=\//i);
  assert.doesNotMatch(cookieHeader, /Secure/i, 'plain HTTP requests get a non-Secure cookie');
  const adminCookie = setup.sessionCookie;

  // Public vs protected endpoints.
  assert.equal((await http('GET', '/api/auth/me')).data.authenticated, false);
  assert.equal((await http('GET', '/api/auth/me')).data.hasUsers, true);
  assert.equal((await http('GET', '/api/auth/me', { cookie: adminCookie })).data.user.email, 'admin@example.com');
  assert.equal((await http('GET', '/api/meta')).status, 200);
  assert.equal((await http('GET', '/api/company')).status, 200);
  assert.equal((await http('GET', '/api/company/setup')).status, 200);
  assert.equal((await http('GET', '/api/accounts')).status, 401);
  assert.equal((await http('POST', '/api/customers', { body: { name: 'Nope' } })).status, 401);
  assert.equal((await http('GET', '/api/accounts', { cookie: adminCookie })).status, 200);

  // Admin creates one user per role via the API.
  const created = {};
  for (const role of ['accountant', 'bookkeeper', 'viewer']) {
    const res = await http('POST', '/api/users', {
      cookie: adminCookie,
      body: { name: `${role} user`, email: `${role}@example.com`, password: 'password123', role },
    });
    assert.equal(res.status, 200, `create ${role}: ${JSON.stringify(res.data)}`);
    assert.equal(res.data.role, role);
    assert.equal(res.data.passwordHash, undefined);
    created[role] = res.data;
  }
  assert.equal((await http('POST', '/api/users', {
    cookie: adminCookie,
    body: { name: 'Dup', email: 'VIEWER@example.com', password: 'password123', role: 'viewer' },
  })).status, 409);
  assert.equal((await http('POST', '/api/users', {
    cookie: adminCookie,
    body: { name: 'Bad', email: 'badrole@example.com', password: 'password123', role: 'boss' },
  })).status, 400);
  assert.equal((await http('GET', '/api/users', { cookie: adminCookie })).data.users.length, 4);

  // Update + delete through the API (using a disposable user).
  const disposable = await http('POST', '/api/users', {
    cookie: adminCookie,
    body: { name: 'Disposable User', email: 'disposable@example.com', password: 'password123', role: 'viewer' },
  });
  assert.equal(disposable.status, 200);
  const promoted = await http('PUT', `/api/users/${disposable.data.id}`, {
    cookie: adminCookie, body: { role: 'bookkeeper', name: 'Disposable Now Bookkeeper' },
  });
  assert.equal(promoted.status, 200);
  assert.equal(promoted.data.role, 'bookkeeper');
  assert.equal(promoted.data.name, 'Disposable Now Bookkeeper');
  assert.equal((await http('DELETE', `/api/users/${disposable.data.id}`, { cookie: adminCookie })).status, 200);
  assert.equal((await http('GET', '/api/users', { cookie: adminCookie })).data.users.length, 4);
  // Deleting yourself is blocked; non-admins cannot manage users.
  const me = (await http('GET', '/api/auth/me', { cookie: adminCookie })).data.user;
  assert.equal((await http('DELETE', `/api/users/${me.id}`, { cookie: adminCookie })).status, 400);

  // Login endpoint: wrong password 401, correct password returns a session cookie.
  const badLogin = await http('POST', '/api/auth/login', { body: { email: 'accountant@example.com', password: 'wrong-password' } });
  assert.equal(badLogin.status, 401);
  assert.equal(badLogin.data.error, 'Invalid email or password');
  const logins = {};
  for (const role of ['accountant', 'bookkeeper']) {
    const res = await http('POST', '/api/auth/login', {
      body: { email: `${role}@example.com`, password: 'password123' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.user.role, role);
    assert.ok(res.sessionCookie);
    logins[role] = res.sessionCookie;
  }
  // Deactivated users cannot sign in.
  const inactive = await http('POST', '/api/users', {
    cookie: adminCookie,
    body: { name: 'Temp User', email: 'temp@example.com', password: 'password123', role: 'viewer' },
  });
  assert.equal((await http('PUT', `/api/users/${inactive.data.id}`, { cookie: adminCookie, body: { isActive: false } })).status, 200);
  const inactiveLogin = await http('POST', '/api/auth/login', { body: { email: 'temp@example.com', password: 'password123' } });
  assert.equal(inactiveLogin.status, 403);
  assert.match(inactiveLogin.data.error, /inactive/i);
  // (login failures above are below the throttling threshold, so later logins still work)
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'temp@example.com', password: 'password123' } })).status, 403);

  // Accountant: all books + accounting settings, no user management, no company setup.
  const acc = logins.accountant;
  assert.equal((await http('POST', '/api/customers', { cookie: acc, body: { name: 'Accountant Customer' } })).status, 200);
  assert.equal((await http('POST', '/api/accounts', {
    cookie: acc, body: { number: '1999', name: 'Test Asset', type: 'asset', subtype: 'other_current_asset' },
  })).status, 200);
  assert.equal((await http('POST', '/api/terms', { cookie: acc, body: { name: 'Net 10', dueDays: 10 } })).status, 200);
  const renamed = await http('PUT', '/api/company', { cookie: acc, body: { name: 'HTTP Books Renamed' } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.name, 'HTTP Books Renamed');
  assert.equal((await http('GET', '/api/users', { cookie: acc })).status, 403);
  assert.equal((await http('POST', '/api/users', { cookie: acc, body: { name: 'X', email: 'x@example.com', password: 'password123', role: 'viewer' } })).status, 403);
  const accSetup = await http('POST', '/api/company/setup', { cookie: acc, body: { ...ADMIN, confirmReplace: true } });
  assert.equal(accSetup.status, 403);
  assert.match(accSetup.data.error, /Only an administrator/);

  // Bookkeeper: day-to-day writes allowed, accounts/settings/company denied.
  const bk = logins.bookkeeper;
  assert.equal((await http('POST', '/api/customers', { cookie: bk, body: { name: 'Bookkeeper Customer' } })).status, 200);
  assert.equal((await http('POST', '/api/accounts', {
    cookie: bk, body: { number: '1998', name: 'Blocked Asset', type: 'asset', subtype: 'other_current_asset' },
  })).status, 403);
  assert.equal((await http('POST', '/api/terms', { cookie: bk, body: { name: 'Net 5', dueDays: 5 } })).status, 403);
  assert.equal((await http('PUT', '/api/company', { cookie: bk, body: { name: 'Bookkeeper Rename' } })).status, 403);
  assert.equal((await http('GET', '/api/accounts', { cookie: bk })).status, 200);
  assert.equal((await http('GET', '/api/users', { cookie: bk })).status, 403);

  // Viewer: read-only everywhere, except dry-run import preview.
  const viewerLogin = await http('POST', '/api/auth/login', { body: { email: 'viewer@example.com', password: 'password123' } });
  assert.equal(viewerLogin.status, 200);
  const viewer = viewerLogin.sessionCookie;
  assert.equal((await http('GET', '/api/accounts', { cookie: viewer })).status, 200);
  assert.equal((await http('GET', '/api/reports/trial-balance', { cookie: viewer })).status, 200);
  assert.equal((await http('GET', '/api/customers', { cookie: viewer })).status, 200);
  const viewerWrite = await http('POST', '/api/customers', { cookie: viewer, body: { name: 'Viewer Customer' } });
  assert.equal(viewerWrite.status, 403);
  assert.match(viewerWrite.data.error, /read-only/i);
  assert.equal((await http('PUT', '/api/company', { cookie: viewer, body: { name: 'Viewer Rename' } })).status, 403);
  assert.equal((await http('GET', '/api/users', { cookie: viewer })).status, 403);
  const viewerPreview = await http('POST', '/api/import/preview', {
    cookie: viewer, body: { format: 'csv', content: 'Name\nAcme\n' },
  });
  assert.ok(![401, 403].includes(viewerPreview.status), `preview should pass auth, got ${viewerPreview.status}`);

  // Change password over HTTP keeps the current session and switches the password.
  const change = await http('POST', '/api/auth/change-password', {
    cookie: viewer,
    body: { currentPassword: 'password123', newPassword: 'newviewerpass1' },
  });
  assert.equal(change.status, 200);
  assert.equal((await http('GET', '/api/auth/me', { cookie: viewer })).data.authenticated, true);
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'viewer@example.com', password: 'password123' } })).status, 401);
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'viewer@example.com', password: 'newviewerpass1' } })).status, 200);
  assert.equal((await http('POST', '/api/auth/change-password', {
    cookie: viewer, body: { currentPassword: 'nope', newPassword: 'anotherpass1' },
  })).status, 400);

  // Logout clears the cookie and invalidates the session.
  const logout = await http('POST', '/api/auth/logout', { cookie: viewer });
  assert.equal(logout.status, 200);
  const clearCookie = logout.setCookies.find((c) => c.startsWith('ob_session='));
  assert.match(clearCookie, /Max-Age=0/);
  assert.equal((await http('GET', '/api/auth/me', { cookie: viewer })).data.authenticated, false);
  assert.equal((await http('GET', '/api/accounts', { cookie: viewer })).status, 401);

  // Secure flag is set when Apache terminates HTTPS and forwards the proto header.
  const viaHttps = await http('POST', '/api/auth/login', {
    body: { email: 'bookkeeper@example.com', password: 'password123' },
  });
  assert.equal(viaHttps.status, 200);
  const httpsLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ email: 'bookkeeper@example.com', password: 'password123' }),
  });
  const httpsCookies = httpsLogin.headers.getSetCookie ? httpsLogin.headers.getSetCookie() : [];
  const httpsCookie = httpsCookies.find((c) => c.startsWith('ob_session=')) || '';
  assert.match(httpsCookie, /Secure/);
  assert.match(httpsCookie, /HttpOnly/);
});

// ================================================== HTTP: bootstrap + setup
test('HTTP first-run admin, bootstrap guard, setup replacement and session swap', async () => {
  const accounts = await reset();
  // Existing books (no users yet) — e.g. a database created before user accounts existed.
  await svc.createCustomer({ name: 'Legacy Customer' });
  await svc.createEntry({
    date: '2026-02-01',
    memo: 'Legacy entry',
    reference: 'LEG-1',
    lines: [
      { accountId: accounts.get('1000').id, debit: 10000, credit: 0 },
      { accountId: accounts.get('4000').id, debit: 0, credit: 10000 },
    ],
  });

  const me0 = await http('GET', '/api/auth/me');
  assert.equal(me0.status, 200);
  assert.equal(me0.data.authenticated, false);
  assert.equal(me0.data.hasUsers, false);

  // First-run administrator for existing books.
  const boot = await http('POST', '/api/auth/bootstrap', {
    body: { name: 'Legacy Admin', email: 'legacy@example.com', password: 'password123' },
  });
  assert.equal(boot.status, 200);
  assert.equal(boot.data.user.role, 'admin');
  assert.ok(boot.sessionCookie);
  const legacyCookie = boot.sessionCookie;
  assert.equal((await http('GET', '/api/customers', { cookie: legacyCookie })).data.customers.length, 1);
  assert.equal((await http('POST', '/api/auth/bootstrap', {
    body: { name: 'Another', email: 'another@example.com', password: 'password123' },
  })).status, 409);

  // Once users exist, creating a company requires an administrator session.
  const anonSetup = await http('POST', '/api/company/setup', {
    body: { ...ADMIN, name: 'Anon Co', confirmReplace: true },
  });
  assert.equal(anonSetup.status, 401);
  assert.equal((await svc.getCompany()).name, 'My Company');

  // Admin signs in via the API and replaces the books; the wizard's admin gets a fresh session.
  const login = await http('POST', '/api/auth/login', { body: { email: 'legacy@example.com', password: 'password123' } });
  assert.equal(login.status, 200);
  const adminCookie = login.sessionCookie;
  const replaced = await http('POST', '/api/company/setup', {
    cookie: adminCookie,
    body: {
      name: 'Fresh Start LLC', legalName: 'Fresh Start Holdings', address: '1 New St',
      fiscalYearStartMonth: 7, currency: 'EUR',
      openingBalance: 50000, openingAccountNumber: '1000', openingDate: '2026-03-01',
      confirmReplace: true,
      adminName: 'New Boss', adminEmail: 'boss@example.com', adminPassword: 'bosspassword1',
    },
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.data));
  assert.equal(replaced.data.company.name, 'Fresh Start LLC');
  assert.equal(replaced.data.company.currency, 'EUR');
  assert.equal(replaced.data.admin.email, 'boss@example.com');
  assert.equal(replaced.data.openingEntry.entryNo, 1);
  assert.ok(replaced.sessionCookie);
  assert.notEqual(replaced.sessionCookie, adminCookie);
  const bossCookie = replaced.sessionCookie;

  // The old session belonged to the old admin user and was wiped with the reset.
  assert.equal((await http('GET', '/api/auth/me', { cookie: adminCookie })).data.authenticated, false);
  const meBoss = await http('GET', '/api/auth/me', { cookie: bossCookie });
  assert.equal(meBoss.data.authenticated, true);
  assert.equal(meBoss.data.user.email, 'boss@example.com');
  assert.equal(meBoss.data.user.role, 'admin');
  assert.equal((await http('GET', '/api/customers', { cookie: bossCookie })).data.customers.length, 0);
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'legacy@example.com', password: 'password123' } })).status, 401);
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'boss@example.com', password: 'bosspassword1' } })).status, 200);

  // Password change over HTTP: other sessions are revoked, this one survives.
  const oldPw = await http('POST', '/api/auth/login', { body: { email: 'boss@example.com', password: 'bosspassword1' } });
  const change = await http('POST', '/api/auth/change-password', {
    cookie: bossCookie,
    body: { currentPassword: 'bosspassword1', newPassword: 'bosspassword2' },
  });
  assert.equal(change.status, 200);
  assert.equal((await http('GET', '/api/auth/me', { cookie: bossCookie })).data.authenticated, true);
  assert.equal((await http('GET', '/api/auth/me', { cookie: oldPw.sessionCookie })).data.authenticated, false);
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'boss@example.com', password: 'bosspassword1' } })).status, 401);
  assert.equal((await http('POST', '/api/auth/login', { body: { email: 'boss@example.com', password: 'bosspassword2' } })).status, 200);
});
