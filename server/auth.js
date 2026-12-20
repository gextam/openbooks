// OpenBooks — authentication & user-role helpers (pure, no DB access).

import crypto from 'node:crypto';

export const ROLES = [
  {
    value: 'admin',
    label: 'Admin',
    description: 'Full access: all books, reports, import, settings, user management and company setup',
  },
  {
    value: 'accountant',
    label: 'Accountant',
    description: 'All books, reports, import and accounting settings — no user management',
  },
  {
    value: 'bookkeeper',
    label: 'Bookkeeper',
    description: 'Day-to-day lists, transactions, journal and import — no settings, accounts or user management',
  },
  {
    value: 'viewer',
    label: 'Viewer',
    description: 'Read-only access to the books, reports and import previews',
  },
];
export const ROLE_VALUES = ROLES.map((r) => r.value);

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;
export const SESSION_TTL_DAYS = 7;
export const SESSION_COOKIE = 'ob_session';

export function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function roleLabel(role) {
  return ROLES.find((r) => r.value === role)?.label || role;
}

/** scrypt parameters: N=16384 (2^14), r=8, p=1, 64-byte key, 16-byte salt. */
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/**
 * Verify a password against a stored `scrypt$N$r$p$salt$hash` string.
 * Returns false for anything malformed instead of throwing.
 */
export function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/**
 * Return an error message when the password does not meet policy, or '' when valid.
 * Passwords are used as-is (spaces allowed) and must be 8–200 characters.
 */
export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  }
  return '';
}
