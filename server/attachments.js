// OpenBooks — attachment helpers (pure, no DB or filesystem access).

import path from 'node:path';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB per file
export const MAX_ATTACHMENTS_PER_ENTITY = 20;

export const ATTACHMENT_ENTITY_TYPES = [
  'journal_entry', 'invoice', 'credit_memo', 'bill', 'payment', 'bill_payment',
  'customer', 'vendor', 'item',
];

export const ATTACHMENT_ENTITY_TABLE = {
  journal_entry: 'journal_entries',
  invoice: 'invoices',
  credit_memo: 'credit_memos',
  bill: 'bills',
  payment: 'payments',
  bill_payment: 'bill_payments',
  customer: 'customers',
  vendor: 'vendors',
  item: 'items',
};

export function isSupportedEntityType(value) {
  return ATTACHMENT_ENTITY_TYPES.includes(String(value || ''));
}

/**
 * Make a user-supplied file name safe for display and storage. Strips folder
 * components and control characters; keeps the extension; falls back to
 * "attachment" when nothing is left.
 */
export function sanitizeAttachmentName(name) {
  let base = String(name ?? '').replace(/\\/g, '/');
  base = base.split('/').pop() || '';
  base = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (base === '' || base === '.' || base === '..') base = 'attachment';
  if (base.length > 180) {
    const ext = path.extname(base).slice(0, 16);
    base = base.slice(0, 180 - ext.length) + ext;
  }
  return base;
}

/** Normalize a client-supplied MIME type; anything odd becomes octet-stream. */
export function normalizeMimeType(value) {
  // Accept types with parameters (e.g. "text/plain; charset=utf-8") but keep only the essence.
  const mime = String(value ?? '').split(';')[0].trim().toLowerCase().slice(0, 120);
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) ? mime : 'application/octet-stream';
}

/** Extension (lowercase, max 10 chars, alphanumeric) from the sanitized name. */
export function storedExtension(filename) {
  const ext = path.extname(sanitizeAttachmentName(filename)).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

export function isSafeStoredName(name) {
  const value = String(name ?? '');
  return value.length > 0 && value.length <= 120 && /^[A-Za-z0-9._-]+$/.test(value) && !value.includes('..');
}

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
