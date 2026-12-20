// OpenBooks — business logic / double-entry accounting engine.
// Backed by MySQL (mysql2/promise pool). All amounts are integer cents.

import {
  IMPORT_FORMATS, IMPORT_KINDS, IMPORT_FIELDS, importFieldsFor,
  parseCsv, parseIif, autoMapFields, detectCsvKind,
  parseImportDate, parseCents, parseBool,
  mapAccountType, itemTypeFromQuickBooks,
} from './import.js';
import { seed, DEFAULT_ACCOUNTS, DEFAULT_TERMS } from './db.js';
import {
  ROLES, ROLE_VALUES, EMAIL_RE, SESSION_TTL_DAYS, normalizeEmail, hashPassword, verifyPassword,
  generateSessionToken, hashSessionToken, passwordProblem,
} from './auth.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ATTACHMENT_ENTITY_TYPES, ATTACHMENT_ENTITY_TABLE, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_ENTITY,
  isSupportedEntityType, sanitizeAttachmentName, normalizeMimeType, storedExtension, isSafeStoredName,
  formatFileSize,
} from './attachments.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const ACCOUNT_TYPES = [
  { value: 'asset', label: 'Assets', normal: 'debit', subtypes: [
    { value: 'bank', label: 'Bank' },
    { value: 'ar', label: 'Accounts Receivable' },
    { value: 'other_current_asset', label: 'Other Current Asset' },
    { value: 'fixed_asset', label: 'Fixed Asset' },
    { value: 'other_asset', label: 'Other Asset' },
  ]},
  { value: 'liability', label: 'Liabilities', normal: 'credit', subtypes: [
    { value: 'ap', label: 'Accounts Payable' },
    { value: 'credit_card', label: 'Credit Card' },
    { value: 'other_current_liability', label: 'Other Current Liability' },
    { value: 'long_term_liability', label: 'Long-Term Liability' },
  ]},
  { value: 'equity', label: 'Equity', normal: 'credit', subtypes: [
    { value: 'equity', label: 'Equity' },
  ]},
  { value: 'income', label: 'Income', normal: 'credit', subtypes: [
    { value: 'income', label: 'Income' },
    { value: 'other_income', label: 'Other Income' },
  ]},
  { value: 'expense', label: 'Expenses', normal: 'debit', subtypes: [
    { value: 'cogs', label: 'Cost of Goods Sold' },
    { value: 'expense', label: 'Expense' },
    { value: 'other_expense', label: 'Other Expense' },
  ]},
];

const TYPE_MAP = new Map(ACCOUNT_TYPES.map((t) => [t.value, t]));

export const ITEM_TYPES = [
  { value: 'service', label: 'Service' },
  { value: 'product', label: 'Product' },
];

export const PAYMENT_METHODS = [
  { value: 'check', label: 'Check' },
  { value: 'cash', label: 'Cash' },
  { value: 'card', label: 'Credit / debit card' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'other', label: 'Other' },
];

const PAYMENT_METHOD_VALUES = new Set(PAYMENT_METHODS.map((m) => m.value));
const METHOD_LABELS = new Map(PAYMENT_METHODS.map((m) => [m.value, m.label]));

// System accounts used by automatic postings (matched by account number).
const SYSTEM_ACCOUNT_NUMBERS = { ar: '1100', ap: '2000', salesTax: '2100' };

const SOURCE_LABELS = {
  invoice: 'an invoice',
  credit_memo: 'a credit memo',
  bill: 'a bill',
  payment: 'a customer payment',
  bill_payment: 'a bill payment',
  reversal: 'a reversal entry',
};

function fmtCents(cents) {
  const n = Number(cents);
  return `$${(Number.isFinite(n) ? n / 100 : 0).toFixed(2)}`;
}

function addDays(dateIso, days) {
  const d = new Date(`${dateIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

function milliToQuantity(milli) {
  return (Number(milli) / 1000).toFixed(3);
}

function parseQuantityMilli(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new AppError(400, `${label}: quantity must be greater than zero`);
  }
  if (n > 10000) {
    throw new AppError(400, `${label}: quantity must be 10,000 or less`);
  }
  const milli = Math.round(n * 1000);
  if (milli <= 0 || Math.abs(n * 1000 - milli) > 1e-6) {
    throw new AppError(400, `${label}: quantity may have at most 3 decimal places`);
  }
  return milli;
}

function parseUnitPrice(value, fallback, label, fieldLabel = 'rate') {
  const cents = value === undefined || value === null || value === '' ? fallback : value;
  if (cents === undefined || cents === null || cents === '') {
    throw new AppError(400, `${label}: enter a ${fieldLabel}`);
  }
  if (!Number.isInteger(cents) || cents < 0) {
    throw new AppError(400, `${label}: ${fieldLabel} must be a non-negative amount (in cents)`);
  }
  if (cents > 500000000) {
    throw new AppError(400, `${label}: ${fieldLabel} is too large (maximum $5,000,000.00)`);
  }
  return cents;
}

function normalizeMethod(value) {
  if (value === undefined || value === null || value === '') return 'check';
  const method = String(value);
  if (!PAYMENT_METHOD_VALUES.has(method)) {
    throw new AppError(400, `Invalid payment method: ${method}`);
  }
  return method;
}

function readAllocations(input, key, label, { required = false } = {}) {
  const raw = input?.allocations;
  if (raw === undefined || raw === null) {
    if (required) throw new AppError(400, `Choose at least one ${label} to apply this amount to`);
    return [];
  }
  if (!Array.isArray(raw)) throw new AppError(400, 'allocations must be an array');
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const docId = Number(entry?.[key] ?? entry?.docId);
    const amount = entry?.amount;
    if (!Number.isInteger(docId) || docId <= 0) {
      throw new AppError(400, `Application ${i + 1}: choose a ${label}`);
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new AppError(400, `Application ${i + 1}: amount must be a positive number of cents`);
    }
    out.push({ docId, amount });
  }
  if (required && out.length === 0) {
    throw new AppError(400, `Choose at least one ${label} to apply this amount to`);
  }
  return out;
}

function toInvoice(r) {
  return {
    id: Number(r.id),
    invoiceNo: Number(r.invoice_no),
    number: `INV-${r.invoice_no}`,
    customerId: Number(r.customer_id),
    customerName: r.customer_name,
    date: r.date,
    dueDate: r.due_date,
    memo: r.memo,
    subtotal: Number(r.subtotal),
    taxTotal: Number(r.tax_total),
    total: Number(r.total),
    paidTotal: Number(r.paid_total),
    creditTotal: Number(r.credit_total),
    balance: Number(r.balance),
    status: r.status,
    journalEntryId: Number(r.journal_entry_id),
    createdAt: r.created_at,
  };
}

function toCreditMemo(r) {
  return {
    id: Number(r.id),
    creditNo: Number(r.credit_no),
    number: `CM-${r.credit_no}`,
    customerId: Number(r.customer_id),
    customerName: r.customer_name,
    date: r.date,
    memo: r.memo,
    subtotal: Number(r.subtotal),
    taxTotal: Number(r.tax_total),
    total: Number(r.total),
    appliedTotal: Number(r.applied_total),
    balance: Number(r.balance),
    status: r.status,
    journalEntryId: Number(r.journal_entry_id),
    createdAt: r.created_at,
  };
}

function toBill(r) {
  return {
    id: Number(r.id),
    billNo: Number(r.bill_no),
    number: `BILL-${r.bill_no}`,
    vendorId: Number(r.vendor_id),
    vendorName: r.vendor_name,
    date: r.date,
    dueDate: r.due_date,
    memo: r.memo,
    total: Number(r.total),
    paidTotal: Number(r.paid_total),
    balance: Number(r.balance),
    status: r.status,
    journalEntryId: Number(r.journal_entry_id),
    createdAt: r.created_at,
  };
}

function toPayment(r) {
  const amount = Number(r.amount);
  const applied = Number(r.applied ?? 0);
  return {
    id: Number(r.id),
    paymentNo: Number(r.payment_no),
    number: `PMT-${r.payment_no}`,
    customerId: Number(r.customer_id),
    customerName: r.customer_name,
    date: r.date,
    method: r.method,
    methodLabel: METHOD_LABELS.get(r.method) || r.method,
    reference: r.reference,
    accountId: Number(r.account_id),
    accountNumber: r.account_number,
    accountName: r.account_name,
    amount,
    applied,
    unapplied: amount - applied,
    journalEntryId: Number(r.journal_entry_id),
    createdAt: r.created_at,
  };
}

function toBillPayment(r) {
  const amount = Number(r.amount);
  const applied = Number(r.applied ?? amount);
  return {
    id: Number(r.id),
    paymentNo: Number(r.payment_no),
    number: `BP-${r.payment_no}`,
    vendorId: Number(r.vendor_id),
    vendorName: r.vendor_name,
    date: r.date,
    method: r.method,
    methodLabel: METHOD_LABELS.get(r.method) || r.method,
    reference: r.reference,
    accountId: Number(r.account_id),
    accountNumber: r.account_number,
    accountName: r.account_name,
    amount,
    applied,
    unapplied: amount - applied,
    journalEntryId: Number(r.journal_entry_id),
    createdAt: r.created_at,
  };
}

function toInvoiceLine(r) {
  return {
    id: Number(r.id),
    lineNo: Number(r.line_no),
    itemId: Number(r.item_id),
    itemName: r.item_name,
    itemSku: r.item_sku,
    description: r.description,
    quantity: Number(r.quantity),
    unitPrice: Number(r.unit_price),
    amount: Number(r.amount),
    taxCodeId: r.tax_code_id === null || r.tax_code_id === undefined ? null : Number(r.tax_code_id),
    taxCodeName: r.tax_name ?? null,
    taxRateBps: Number(r.tax_rate_bps),
    taxAmount: Number(r.tax_amount),
    incomeAccountId: Number(r.income_account_id),
    incomeAccountNumber: r.income_number,
    incomeAccountName: r.income_name,
  };
}

function toBillLine(r) {
  return {
    id: Number(r.id),
    lineNo: Number(r.line_no),
    itemId: r.item_id === null || r.item_id === undefined ? null : Number(r.item_id),
    itemName: r.item_name ?? null,
    accountId: Number(r.account_id),
    accountNumber: r.account_number,
    accountName: r.account_name,
    description: r.description,
    quantity: Number(r.quantity),
    unitCost: Number(r.unit_cost),
    amount: Number(r.amount),
  };
}

function toTerm(r) {
  return {
    id: Number(r.id),
    name: r.name,
    dueDays: Number(r.due_days),
    isActive: !!Number(r.is_active),
  };
}

function toTaxCode(r) {
  return {
    id: Number(r.id),
    name: r.name,
    rateBps: Number(r.rate_bps),
    isActive: !!Number(r.is_active),
  };
}

function toCustomer(r) {
  return {
    id: Number(r.id),
    name: r.name,
    companyName: r.company_name,
    email: r.email,
    phone: r.phone,
    billingAddress: r.billing_address,
    shippingAddress: r.shipping_address,
    termsId: r.terms_id === null || r.terms_id === undefined ? null : Number(r.terms_id),
    termsName: r.terms_name ?? null,
    notes: r.notes,
    isActive: !!Number(r.is_active),
  };
}

function toVendor(r) {
  return {
    id: Number(r.id),
    name: r.name,
    companyName: r.company_name,
    email: r.email,
    phone: r.phone,
    address: r.address,
    termsId: r.terms_id === null || r.terms_id === undefined ? null : Number(r.terms_id),
    termsName: r.terms_name ?? null,
    notes: r.notes,
    isActive: !!Number(r.is_active),
  };
}

function toItem(r) {
  return {
    id: Number(r.id),
    name: r.name,
    sku: r.sku,
    type: r.type,
    description: r.description,
    unitPrice: Number(r.unit_price),
    cost: Number(r.cost),
    incomeAccountId: Number(r.income_account_id),
    incomeAccountNumber: r.income_number,
    incomeAccountName: r.income_name,
    expenseAccountId: r.expense_account_id === null || r.expense_account_id === undefined ? null : Number(r.expense_account_id),
    expenseAccountNumber: r.expense_number ?? null,
    expenseAccountName: r.expense_name ?? null,
    taxCodeId: r.tax_code_id === null || r.tax_code_id === undefined ? null : Number(r.tax_code_id),
    taxCodeName: r.tax_name ?? null,
    taxRateBps: r.tax_rate_bps === null || r.tax_rate_bps === undefined ? null : Number(r.tax_rate_bps),
    isActive: !!Number(r.is_active),
  };
}

export function isDebitNormal(type) {
  return type === 'asset' || type === 'expense';
}

/** Convert a debit/credit pair into a signed "normal balance" amount. */
export function signedBalance(type, debit, credit) {
  return isDebitNormal(type) ? debit - credit : credit - debit;
}

function assertDate(date, field = 'date') {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new AppError(400, `${field} must be in YYYY-MM-DD format`);
  }
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw new AppError(400, `${field} is not a valid calendar date`);
  }
}

function todayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function trimStr(v, max = 500) {
  return v == null ? '' : String(v).trim().slice(0, max);
}

function toAccount(row) {
  return row ? {
    id: Number(row.id),
    number: row.number,
    name: row.name,
    type: row.type,
    subtype: row.subtype,
    description: row.description,
    isActive: !!Number(row.is_active),
    createdAt: row.created_at,
  } : null;
}

function toEntryLine(row) {
  return {
    id: Number(row.id),
    accountId: Number(row.account_id),
    accountNumber: row.account_number,
    accountName: row.account_name,
    accountType: row.account_type,
    description: row.description,
    debit: Number(row.debit),
    credit: Number(row.credit),
  };
}

export function createService(db, { dataDir } = {}) {
  const one = async (sql, params = []) => (await db.query(sql, params))[0][0];
  const all = async (sql, params = []) => (await db.query(sql, params))[0];
  const run = async (sql, params = []) => (await db.query(sql, params))[0];
  const attachmentsDir = path.resolve(
    dataDir || process.env.OPENBOOKS_DATA_DIR || process.env.LEDGERLITE_DATA_DIR || path.join(__dirname, '..', 'data'),
    'attachments'
  );

  // ------------------------------------------------- transaction primitives
  /**
   * Insert a balanced journal entry using an open transaction connection.
   * Lines: [{ accountId, debit, credit, description }]
   */
  async function postTransactionEntry(conn, { date, memo = '', reference = '', source = 'manual', lines }) {
    let totalDebit = 0;
    let totalCredit = 0;
    for (const line of lines) {
      totalDebit += Number(line.debit) || 0;
      totalCredit += Number(line.credit) || 0;
    }
    if (totalDebit !== totalCredit || totalDebit <= 0) {
      throw new AppError(500, 'Internal error: generated journal entry is not balanced');
    }
    const [[maxRow]] = await conn.query(
      'SELECT COALESCE(MAX(entry_no), 0) + 1 AS n FROM journal_entries FOR UPDATE'
    );
    const nextNo = Number(maxRow.n);
    const [info] = await conn.query(
      'INSERT INTO journal_entries (entry_no, date, memo, reference, source) VALUES (?, ?, ?, ?, ?)',
      [nextNo, date, memo, reference, source]
    );
    const entryId = Number(info.insertId);
    const values = lines.map((l) => [
      entryId, l.accountId, Number(l.debit) || 0, Number(l.credit) || 0, l.description ?? '',
    ]);
    await conn.query(
      'INSERT INTO journal_lines (entry_id, account_id, debit, credit, description) VALUES ?',
      [values]
    );
    return { entryId, entryNo: nextNo };
  }

  async function nextDocNo(conn, kind) {
    const [rows] = await conn.query('SELECT next_no FROM doc_counters WHERE kind = ? FOR UPDATE', [kind]);
    if (!rows.length) {
      const nextNo = 1001;
      await conn.query('INSERT INTO doc_counters (kind, next_no) VALUES (?, ?)', [kind, nextNo + 1]);
      return nextNo;
    }
    const nextNo = Number(rows[0].next_no);
    await conn.query('UPDATE doc_counters SET next_no = ? WHERE kind = ?', [nextNo + 1, kind]);
    return nextNo;
  }

  async function requireSystemAccount(conn, number, label, expectedType) {
    const [[account]] = await conn.query('SELECT * FROM accounts WHERE number = ?', [number]);
    if (!account) throw new AppError(400, `${label} account (${number}) was not found`);
    if (expectedType && account.type !== expectedType) {
      throw new AppError(400, `${label} account (${number}) is not a ${expectedType} account`);
    }
    if (!Number(account.is_active)) {
      throw new AppError(400, `${label} account ${account.number} ${account.name} is inactive`);
    }
    return account;
  }

  async function requireCustomer(conn, id) {
    const customerId = Number(id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw new AppError(400, 'Choose a customer');
    const [[customer]] = await conn.query('SELECT * FROM customers WHERE id = ?', [customerId]);
    if (!customer) throw new AppError(400, 'Customer not found');
    if (!Number(customer.is_active)) throw new AppError(400, `Customer "${customer.name}" is inactive`);
    return customer;
  }

  async function requireVendor(conn, id) {
    const vendorId = Number(id);
    if (!Number.isInteger(vendorId) || vendorId <= 0) throw new AppError(400, 'Choose a vendor');
    const [[vendor]] = await conn.query('SELECT * FROM vendors WHERE id = ?', [vendorId]);
    if (!vendor) throw new AppError(400, 'Vendor not found');
    if (!Number(vendor.is_active)) throw new AppError(400, `Vendor "${vendor.name}" is inactive`);
    return vendor;
  }

  async function requirePaymentAccount(conn, id) {
    const accountId = Number(id);
    if (!Number.isInteger(accountId) || accountId <= 0) throw new AppError(400, 'Choose a bank account');
    const [[account]] = await conn.query('SELECT * FROM accounts WHERE id = ?', [accountId]);
    if (!account) throw new AppError(400, 'Bank account not found');
    if (account.type !== 'asset' || !['bank', 'other_current_asset', 'other_asset'].includes(account.subtype)) {
      throw new AppError(400, 'Payments must use a bank or cash account');
    }
    if (!Number(account.is_active)) {
      throw new AppError(400, `Account ${account.number} ${account.name} is inactive`);
    }
    return account;
  }

  async function resolveDueDate(conn, date, dueDateInput, termsId, label = 'Due date') {
    if (dueDateInput !== undefined && dueDateInput !== null && dueDateInput !== '') {
      assertDate(dueDateInput, label);
      if (dueDateInput < date) throw new AppError(400, `${label} cannot be before the document date`);
      return dueDateInput;
    }
    let days = 0;
    if (termsId !== null && termsId !== undefined) {
      const [[term]] = await conn.query('SELECT due_days FROM payment_terms WHERE id = ?', [termsId]);
      if (term) days = Number(term.due_days);
    }
    return addDays(date, days);
  }

  async function refreshInvoice(conn, invoiceId) {
    const [[invoice]] = await conn.query('SELECT id, total FROM invoices WHERE id = ? FOR UPDATE', [Number(invoiceId)]);
    if (!invoice) throw new AppError(404, 'Invoice not found');
    const [[p]] = await conn.query(
      'SELECT COALESCE(SUM(amount), 0) AS paid FROM payment_applications WHERE invoice_id = ?',
      [invoice.id]
    );
    const [[c]] = await conn.query(
      'SELECT COALESCE(SUM(amount), 0) AS credited FROM credit_memo_applications WHERE invoice_id = ?',
      [invoice.id]
    );
    const paid = Number(p.paid);
    const credited = Number(c.credited);
    const balance = Number(invoice.total) - paid - credited;
    if (balance < 0) throw new AppError(500, 'Invoice has been over-applied');
    const status = balance === 0 ? 'paid' : (paid + credited > 0 ? 'partial' : 'open');
    await conn.query(
      'UPDATE invoices SET paid_total = ?, credit_total = ?, balance = ?, status = ? WHERE id = ?',
      [paid, credited, balance, status, invoice.id]
    );
  }

  async function refreshCreditMemo(conn, creditMemoId) {
    const [[memo]] = await conn.query(
      'SELECT id, total FROM credit_memos WHERE id = ? FOR UPDATE',
      [Number(creditMemoId)]
    );
    if (!memo) throw new AppError(404, 'Credit memo not found');
    const [[a]] = await conn.query(
      'SELECT COALESCE(SUM(amount), 0) AS applied FROM credit_memo_applications WHERE credit_memo_id = ?',
      [memo.id]
    );
    const applied = Number(a.applied);
    const balance = Number(memo.total) - applied;
    if (balance < 0) throw new AppError(500, 'Credit memo has been over-applied');
    const status = balance === 0 ? 'applied' : (applied > 0 ? 'partial' : 'open');
    await conn.query(
      'UPDATE credit_memos SET applied_total = ?, balance = ?, status = ? WHERE id = ?',
      [applied, balance, status, memo.id]
    );
  }

  async function refreshBill(conn, billId) {
    const [[bill]] = await conn.query('SELECT id, total FROM bills WHERE id = ? FOR UPDATE', [Number(billId)]);
    if (!bill) throw new AppError(404, 'Bill not found');
    const [[p]] = await conn.query(
      'SELECT COALESCE(SUM(amount), 0) AS paid FROM bill_payment_applications WHERE bill_id = ?',
      [bill.id]
    );
    const paid = Number(p.paid);
    const balance = Number(bill.total) - paid;
    if (balance < 0) throw new AppError(500, 'Bill has been overpaid');
    const status = balance === 0 ? 'paid' : (paid > 0 ? 'partial' : 'open');
    await conn.query(
      'UPDATE bills SET paid_total = ?, balance = ?, status = ? WHERE id = ?',
      [paid, balance, status, bill.id]
    );
  }

  async function lockInvoiceForCustomer(conn, invoiceId, customerId) {
    const [[invoice]] = await conn.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [Number(invoiceId)]);
    if (!invoice) throw new AppError(400, 'Invoice not found');
    if (Number(invoice.customer_id) !== Number(customerId)) {
      throw new AppError(400, `Invoice INV-${invoice.invoice_no} belongs to a different customer`);
    }
    if (Number(invoice.balance) <= 0) throw new AppError(400, `Invoice INV-${invoice.invoice_no} is already paid`);
    return invoice;
  }

  async function lockBillForVendor(conn, billId, vendorId) {
    const [[bill]] = await conn.query('SELECT * FROM bills WHERE id = ? FOR UPDATE', [Number(billId)]);
    if (!bill) throw new AppError(400, 'Bill not found');
    if (Number(bill.vendor_id) !== Number(vendorId)) {
      throw new AppError(400, `Bill BILL-${bill.bill_no} belongs to a different vendor`);
    }
    if (Number(bill.balance) <= 0) throw new AppError(400, `Bill BILL-${bill.bill_no} is already paid`);
    return bill;
  }

  // ---------------------------------------------------------------- company
  async function getCompany() {
    const row = await one('SELECT * FROM company WHERE id = 1');
    return {
      id: row.id,
      name: row.name,
      legalName: row.legal_name,
      address: row.address,
      fiscalYearStartMonth: row.fiscal_year_start_month,
      currency: row.currency,
      updatedAt: row.updated_at,
    };
  }

  async function updateCompany(input = {}) {
    const current = await getCompany();
    const name = input.name !== undefined ? trimStr(input.name, 120) : current.name;
    if (!name) throw new AppError(400, 'Company name is required');
    const legalName = input.legalName !== undefined ? trimStr(input.legalName, 160) : current.legalName;
    const address = input.address !== undefined ? trimStr(input.address, 500) : current.address;
    const month = input.fiscalYearStartMonth !== undefined
      ? Number(input.fiscalYearStartMonth)
      : current.fiscalYearStartMonth;
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new AppError(400, 'Fiscal year start month must be 1-12');
    }
    const currency = input.currency !== undefined
      ? String(input.currency).trim().toUpperCase()
      : current.currency;
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new AppError(400, 'Currency must be a 3-letter ISO code (e.g. USD)');
    }
    await run(
      `UPDATE company SET name = ?, legal_name = ?, address = ?, fiscal_year_start_month = ?, currency = ? WHERE id = 1`,
      [name, legalName, address, month, currency]
    );
    return getCompany();
  }

  // --------------------------------------------------------------- accounts
  async function accountActivity(accountId) {
    const row = await one('SELECT COUNT(*) AS n FROM journal_lines WHERE account_id = ?', [accountId]);
    return Number(row.n);
  }

  async function listAccounts() {
    const rows = await all(
      `SELECT a.*,
        COALESCE((SELECT SUM(l.debit)  FROM journal_lines l WHERE l.account_id = a.id), 0) AS total_debit,
        COALESCE((SELECT SUM(l.credit) FROM journal_lines l WHERE l.account_id = a.id), 0) AS total_credit,
        (SELECT COUNT(*) FROM journal_lines l WHERE l.account_id = a.id) AS activity_count
       FROM accounts a
       ORDER BY CAST(a.number AS UNSIGNED), a.number`
    );
    return rows.map((r) => ({
      ...toAccount(r),
      balance: signedBalance(r.type, Number(r.total_debit), Number(r.total_credit)),
      hasActivity: Number(r.activity_count) > 0,
    }));
  }

  async function getAccount(id) {
    const row = await one('SELECT * FROM accounts WHERE id = ?', [Number(id)]);
    if (!row) throw new AppError(404, 'Account not found');
    return toAccount(row);
  }

  function validateAccountFields(fields, existing = null) {
    const number = fields.number !== undefined ? trimStr(fields.number, 20) : existing?.number;
    const name = fields.name !== undefined ? trimStr(fields.name, 120) : existing?.name;
    const type = fields.type !== undefined ? String(fields.type) : existing?.type;
    const description = fields.description !== undefined
      ? trimStr(fields.description, 500)
      : (existing?.description ?? '');

    if (!number) throw new AppError(400, 'Account number is required');
    if (!name) throw new AppError(400, 'Account name is required');
    const typeInfo = TYPE_MAP.get(type);
    if (!typeInfo) throw new AppError(400, `Invalid account type: ${type}`);

    // If the type changed and no subtype was given, keep the old subtype only
    // when it is still valid; otherwise fall back to the new type's default.
    let subtype;
    if (fields.subtype !== undefined) subtype = trimStr(fields.subtype, 40);
    else if (existing && existing.type === type) subtype = existing.subtype;
    else subtype = typeInfo.subtypes[0].value;
    if (subtype && !typeInfo.subtypes.some((s) => s.value === subtype)) {
      throw new AppError(400, `Invalid detail type "${subtype}" for ${type} accounts`);
    }
    return { number, name, type, subtype, description };
  }

  async function createAccount(input = {}) {
    const f = validateAccountFields(input);
    const dup = await one('SELECT id FROM accounts WHERE number = ?', [f.number]);
    if (dup) throw new AppError(409, `An account with number ${f.number} already exists`);
    const info = await run(
      'INSERT INTO accounts (number, name, type, subtype, description) VALUES (?, ?, ?, ?, ?)',
      [f.number, f.name, f.type, f.subtype, f.description]
    );
    return getAccount(Number(info.insertId));
  }

  async function updateAccount(id, input = {}) {
    const existing = await getAccount(id);
    if (input.type !== undefined && input.type !== existing.type) {
      if ((await accountActivity(existing.id)) > 0) {
        throw new AppError(409, 'Cannot change the type of an account that has journal activity');
      }
    }
    const f = validateAccountFields(input, existing);
    if (f.number !== existing.number) {
      const dup = await one('SELECT id FROM accounts WHERE number = ? AND id <> ?', [f.number, existing.id]);
      if (dup) throw new AppError(409, `An account with number ${f.number} already exists`);
    }
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    await run(
      'UPDATE accounts SET number = ?, name = ?, type = ?, subtype = ?, description = ?, is_active = ? WHERE id = ?',
      [f.number, f.name, f.type, f.subtype, f.description, isActive ? 1 : 0, existing.id]
    );
    return getAccount(existing.id);
  }

  async function deleteAccount(id) {
    const existing = await getAccount(id);
    if ((await accountActivity(existing.id)) > 0) {
      throw new AppError(409, 'Account has journal activity and cannot be deleted. Deactivate it instead.');
    }
    await run('DELETE FROM accounts WHERE id = ?', [existing.id]);
    return { deleted: true };
  }

  // ---------------------------------------------------------------- journal
  async function getEntry(id) {
    const entry = await one('SELECT * FROM journal_entries WHERE id = ?', [Number(id)]);
    if (!entry) throw new AppError(404, 'Journal entry not found');
    const lines = (await all(
      `SELECT l.*, a.number AS account_number, a.name AS account_name, a.type AS account_type
       FROM journal_lines l JOIN accounts a ON a.id = l.account_id
       WHERE l.entry_id = ? ORDER BY l.id`,
      [entry.id]
    )).map(toEntryLine);
    let reversalEntryNo = null;
    let reversesEntryNo = null;
    if (entry.reversal_entry_id) {
      const r = await one('SELECT entry_no FROM journal_entries WHERE id = ?', [entry.reversal_entry_id]);
      reversalEntryNo = r ? Number(r.entry_no) : null;
    }
    if (entry.reverses_entry_id) {
      const r = await one('SELECT entry_no FROM journal_entries WHERE id = ?', [entry.reverses_entry_id]);
      reversesEntryNo = r ? Number(r.entry_no) : null;
    }
    return {
      id: Number(entry.id),
      entryNo: Number(entry.entry_no),
      date: entry.date,
      memo: entry.memo,
      reference: entry.reference,
      source: entry.source,
      voidedAt: entry.voided_at || null,
      voidedBy: entry.voided_by ? Number(entry.voided_by) : null,
      reversalEntryId: entry.reversal_entry_id ? Number(entry.reversal_entry_id) : null,
      reversalEntryNo,
      reversesEntryId: entry.reverses_entry_id ? Number(entry.reverses_entry_id) : null,
      reversesEntryNo,
      createdAt: entry.created_at,
      total: lines.reduce((s, l) => s + l.debit, 0),
      lines,
    };
  }

  async function listEntries({ limit = 200 } = {}) {
    const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const entries = await all(
      'SELECT * FROM journal_entries ORDER BY date DESC, entry_no DESC LIMIT ?',
      [n]
    );
    const out = [];
    for (const e of entries) out.push(await getEntry(e.id));
    return out;
  }

  async function createEntry(input = {}) {
    const date = input.date;
    assertDate(date);
    const memo = trimStr(input.memo, 500);
    const reference = trimStr(input.reference, 120);
    // Manual entries only: document-sourced entries are posted by the SP3 engine.
    const source = 'manual';
    const lines = input.lines;
    if (!Array.isArray(lines) || lines.length < 2) {
      throw new AppError(400, 'A journal entry needs at least two lines (one debit and one credit)');
    }

    let totalDebit = 0;
    let totalCredit = 0;
    const prepared = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const label = `Line ${i + 1}`;
      const accountId = Number(raw?.accountId);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        throw new AppError(400, `${label}: choose an account`);
      }
      const account = await one('SELECT * FROM accounts WHERE id = ?', [accountId]);
      if (!account) throw new AppError(400, `${label}: account does not exist`);
      if (!Number(account.is_active)) {
        throw new AppError(400, `${label}: account ${account.number} ${account.name} is inactive`);
      }

      const debit = raw?.debit ?? 0;
      const credit = raw?.credit ?? 0;
      if (!Number.isInteger(debit) || debit < 0 || !Number.isInteger(credit) || credit < 0) {
        throw new AppError(400, `${label}: debit and credit must be non-negative amounts (in cents)`);
      }
      const hasDebit = debit > 0;
      const hasCredit = credit > 0;
      if (hasDebit === hasCredit) {
        throw new AppError(400, `${label}: enter either a debit or a credit, not both (or neither)`);
      }
      totalDebit += debit;
      totalCredit += credit;
      prepared.push({
        accountId,
        debit,
        credit,
        description: trimStr(raw?.description, 500),
      });
    }

    if (totalDebit !== totalCredit) {
      throw new AppError(
        400,
        `Entry is out of balance: total debits (${totalDebit}) must equal total credits (${totalCredit})`
      );
    }
    if (totalDebit === 0) throw new AppError(400, 'Entry amount must be greater than zero');

    const conn = await db.getConnection();
    let entryId;
    try {
      await conn.beginTransaction();
      const posted = await postTransactionEntry(conn, { date, memo, reference, source, lines: prepared });
      entryId = posted.entryId;
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getEntry(entryId);
  }

  /**
   * Void a manual journal entry by posting a dated reversal (debits <-> credits).
   * Both entries stay in the ledger; the voided original points at its reversal
   * and the reversal points back at the original.
   */
  async function voidEntry(id, { userId } = {}) {
    const entry = await one('SELECT * FROM journal_entries WHERE id = ?', [Number(id)]);
    if (!entry) throw new AppError(404, 'Journal entry not found');
    if (entry.reverses_entry_id) throw new AppError(400, 'Reversal entries cannot be voided');
    if (entry.voided_at) throw new AppError(409, `Journal entry #${entry.entry_no} is already voided`);
    if (entry.source !== 'manual') {
      const sourceLabel = SOURCE_LABELS[entry.source] || entry.source;
      throw new AppError(
        400,
        `Only manual journal entries can be voided. Journal entry #${entry.entry_no} was posted automatically by ` +
        `${sourceLabel}${entry.reference ? ` ${entry.reference}` : ''} — delete or reverse that transaction instead.`
      );
    }
    const lines = await all('SELECT * FROM journal_lines WHERE entry_id = ? ORDER BY id', [entry.id]);
    const conn = await db.getConnection();
    let reversalId;
    try {
      await conn.beginTransaction();
      const posted = await postTransactionEntry(conn, {
        date: todayIso(),
        memo: `Void of entry #${entry.entry_no}${entry.memo ? ` — ${entry.memo}` : ''}`.slice(0, 500),
        reference: `VOID #${entry.entry_no}`.slice(0, 120),
        source: 'reversal',
        lines: lines.map((l) => ({
          accountId: l.account_id,
          debit: Number(l.credit),
          credit: Number(l.debit),
          description: `Reversal — ${l.description || `entry #${entry.entry_no}`}`.slice(0, 500),
        })),
      });
      reversalId = posted.entryId;
      await conn.query(
        'UPDATE journal_entries SET voided_at = NOW(), voided_by = ?, reversal_entry_id = ? WHERE id = ?',
        [userId ? Number(userId) : null, reversalId, entry.id]
      );
      await conn.query('UPDATE journal_entries SET reverses_entry_id = ? WHERE id = ?', [entry.id, reversalId]);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return { voidedEntry: await getEntry(entry.id), reversalEntry: await getEntry(reversalId) };
  }

  async function deleteEntry(id) {
    const entry = await one(
      'SELECT id, entry_no, source, reference, voided_at, reverses_entry_id FROM journal_entries WHERE id = ?',
      [Number(id)]
    );
    if (!entry) throw new AppError(404, 'Journal entry not found');
    if (entry.reverses_entry_id) throw new AppError(400, 'Reversal entries cannot be deleted');
    if (entry.voided_at) throw new AppError(400, 'Voided entries cannot be deleted');
    if (entry.source !== 'manual') {
      const sourceLabel = SOURCE_LABELS[entry.source] || entry.source;
      throw new AppError(
        409,
        `Journal entry #${entry.entry_no} was posted automatically by ${sourceLabel}` +
        `${entry.reference ? ` ${entry.reference}` : ''}. Delete that transaction instead.`
      );
    }
    await run('DELETE FROM journal_entries WHERE id = ?', [entry.id]);
    await deleteAttachmentsFor('journal_entry', entry.id);
    return { deleted: true };
  }

  // ---------------------------------------------------------------- reports
  async function trialBalance(asOf) {
    if (asOf === undefined || asOf === null || asOf === '') asOf = todayIso();
    assertDate(asOf, 'asOf');
    const rows = await all(
      `SELECT a.id, a.number, a.name, a.type, a.is_active,
         COALESCE((SELECT SUM(l.debit)  FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
                   WHERE l.account_id = a.id AND e.date <= ?), 0) AS debits,
         COALESCE((SELECT SUM(l.credit) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
                   WHERE l.account_id = a.id AND e.date <= ?), 0) AS credits
       FROM accounts a
       ORDER BY CAST(a.number AS UNSIGNED), a.number`,
      [asOf, asOf]
    );

    let totalDebit = 0;
    let totalCredit = 0;
    const out = [];
    for (const r of rows) {
      const net = Number(r.debits) - Number(r.credits);
      if (!Number(r.is_active) && net === 0) continue;
      const debit = net > 0 ? net : 0;
      const credit = net < 0 ? -net : 0;
      totalDebit += debit;
      totalCredit += credit;
      out.push({
        accountId: Number(r.id),
        number: r.number,
        name: r.name,
        type: r.type,
        isActive: !!Number(r.is_active),
        debit,
        credit,
      });
    }
    return {
      asOf,
      rows: out,
      totals: { debit: totalDebit, credit: totalCredit },
      balanced: totalDebit === totalCredit,
    };
  }

  async function generalLedger(accountId, from, to) {
    const account = await getAccount(accountId);
    const fromProvided = !(from === undefined || from === null || from === '');
    const toProvided = !(to === undefined || to === null || to === '');
    if (fromProvided) assertDate(from, 'from');
    if (toProvided) assertDate(to, 'to');
    if (fromProvided && toProvided && from > to) {
      throw new AppError(400, '"from" date must not be after "to" date');
    }
    const fromCond = fromProvided ? 'AND e.date >= ?' : '';
    const toCond = toProvided ? 'AND e.date <= ?' : '';

    let opening = 0;
    if (fromProvided) {
      const openingRows = await all(
        `SELECT l.debit, l.credit FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
         WHERE l.account_id = ? AND e.date < ?`,
        [account.id, from]
      );
      for (const r of openingRows) opening += signedBalance(account.type, Number(r.debit), Number(r.credit));
    }

    const lineParams = [account.id];
    if (fromProvided) lineParams.push(from);
    if (toProvided) lineParams.push(to);
    const rows = await all(
      `SELECT e.id AS entry_id, e.entry_no, e.date, e.memo, e.reference, l.description, l.debit, l.credit
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.account_id = ? ${fromCond} ${toCond}
       ORDER BY e.date, e.entry_no, l.id`,
      lineParams
    );

    let running = opening;
    const lines = rows.map((r) => {
      const debit = Number(r.debit);
      const credit = Number(r.credit);
      running += signedBalance(account.type, debit, credit);
      return {
        entryId: Number(r.entry_id),
        entryNo: Number(r.entry_no),
        date: r.date,
        memo: r.memo,
        reference: r.reference,
        description: r.description,
        debit,
        credit,
        balance: running,
      };
    });

    return {
      account,
      from: fromProvided ? from : null,
      to: toProvided ? to : null,
      opening,
      lines,
      closing: running,
    };
  }

  // ------------------------------------------------ payment terms (SP2 list)
  async function listTerms() {
    const rows = await all('SELECT * FROM payment_terms ORDER BY due_days, name');
    return rows.map(toTerm);
  }

  async function getTerm(id) {
    const row = await one('SELECT * FROM payment_terms WHERE id = ?', [Number(id)]);
    if (!row) throw new AppError(404, 'Payment term not found');
    return toTerm(row);
  }

  function validateTermFields(fields, existing = null) {
    const name = fields.name !== undefined ? trimStr(fields.name, 80) : existing?.name;
    const dueDays = fields.dueDays !== undefined ? Number(fields.dueDays) : (existing?.dueDays ?? 0);
    if (!name) throw new AppError(400, 'Term name is required');
    if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) {
      throw new AppError(400, 'Due days must be a whole number between 0 and 365');
    }
    return { name, dueDays };
  }

  async function createTerm(input = {}) {
    const f = validateTermFields(input);
    const dup = await one('SELECT id FROM payment_terms WHERE name = ?', [f.name]);
    if (dup) throw new AppError(409, `A payment term named "${f.name}" already exists`);
    const info = await run('INSERT INTO payment_terms (name, due_days) VALUES (?, ?)', [f.name, f.dueDays]);
    return getTerm(Number(info.insertId));
  }

  async function updateTerm(id, input = {}) {
    const existing = await getTerm(id);
    const f = validateTermFields(input, existing);
    if (f.name !== existing.name) {
      const dup = await one('SELECT id FROM payment_terms WHERE name = ? AND id <> ?', [f.name, existing.id]);
      if (dup) throw new AppError(409, `A payment term named "${f.name}" already exists`);
    }
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    await run('UPDATE payment_terms SET name = ?, due_days = ?, is_active = ? WHERE id = ?', [
      f.name, f.dueDays, isActive ? 1 : 0, existing.id,
    ]);
    return getTerm(existing.id);
  }

  async function deleteTerm(id) {
    const existing = await getTerm(id);
    const used = await one(
      `SELECT (SELECT COUNT(*) FROM customers WHERE terms_id = ?) + (SELECT COUNT(*) FROM vendors WHERE terms_id = ?) AS n`,
      [existing.id, existing.id]
    );
    if (Number(used.n) > 0) throw new AppError(409, 'Payment term is in use by customers or vendors');
    await run('DELETE FROM payment_terms WHERE id = ?', [existing.id]);
    return { deleted: true };
  }

  // ------------------------------------------------------ tax codes (SP2 list)
  async function listTaxCodes() {
    const rows = await all('SELECT * FROM tax_codes ORDER BY name');
    return rows.map(toTaxCode);
  }

  async function getTaxCode(id) {
    const row = await one('SELECT * FROM tax_codes WHERE id = ?', [Number(id)]);
    if (!row) throw new AppError(404, 'Tax code not found');
    return toTaxCode(row);
  }

  function validateTaxFields(fields, existing = null) {
    const name = fields.name !== undefined ? trimStr(fields.name, 80) : existing?.name;
    const rateBps = fields.rateBps !== undefined ? Number(fields.rateBps) : (existing?.rateBps ?? 0);
    if (!name) throw new AppError(400, 'Tax code name is required');
    if (!Number.isInteger(rateBps) || rateBps < 0 || rateBps > 10000) {
      throw new AppError(400, 'Tax rate must be between 0% and 100% (in basis points, 0-10000)');
    }
    return { name, rateBps };
  }

  async function createTaxCode(input = {}) {
    const f = validateTaxFields(input);
    const dup = await one('SELECT id FROM tax_codes WHERE name = ?', [f.name]);
    if (dup) throw new AppError(409, `A tax code named "${f.name}" already exists`);
    const info = await run('INSERT INTO tax_codes (name, rate_bps) VALUES (?, ?)', [f.name, f.rateBps]);
    return getTaxCode(Number(info.insertId));
  }

  async function updateTaxCode(id, input = {}) {
    const existing = await getTaxCode(id);
    const f = validateTaxFields(input, existing);
    if (f.name !== existing.name) {
      const dup = await one('SELECT id FROM tax_codes WHERE name = ? AND id <> ?', [f.name, existing.id]);
      if (dup) throw new AppError(409, `A tax code named "${f.name}" already exists`);
    }
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    await run('UPDATE tax_codes SET name = ?, rate_bps = ?, is_active = ? WHERE id = ?', [
      f.name, f.rateBps, isActive ? 1 : 0, existing.id,
    ]);
    return getTaxCode(existing.id);
  }

  async function deleteTaxCode(id) {
    const existing = await getTaxCode(id);
    const used = await one(
      `SELECT (SELECT COUNT(*) FROM items WHERE tax_code_id = ?) +
              (SELECT COUNT(*) FROM invoice_lines WHERE tax_code_id = ?) +
              (SELECT COUNT(*) FROM credit_memo_lines WHERE tax_code_id = ?) AS n`,
      [existing.id, existing.id, existing.id]
    );
    if (Number(used.n) > 0) throw new AppError(409, 'Tax code is in use by items or transactions');
    await run('DELETE FROM tax_codes WHERE id = ?', [existing.id]);
    return { deleted: true };
  }

  // ---------------------------------------------------------- customers (SP2)
  const CUSTOMER_SELECT = `
    SELECT c.*, t.name AS terms_name
    FROM customers c LEFT JOIN payment_terms t ON t.id = c.terms_id`;

  async function listCustomers() {
    const rows = await all(`${CUSTOMER_SELECT} ORDER BY c.name`);
    return rows.map(toCustomer);
  }

  async function getCustomer(id) {
    const row = await one(`${CUSTOMER_SELECT} WHERE c.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Customer not found');
    return toCustomer(row);
  }

  async function resolveTermsId(value) {
    if (value === null || value === undefined || value === '') return null;
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'Invalid payment terms');
    const row = await one('SELECT id FROM payment_terms WHERE id = ?', [id]);
    if (!row) throw new AppError(400, 'Payment terms not found');
    return id;
  }

  function validateEmailField(email) {
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new AppError(400, 'Email address looks invalid');
    }
  }

  async function validateCustomerFields(fields, existing = null) {
    const name = fields.name !== undefined ? trimStr(fields.name, 160) : existing?.name;
    if (!name) throw new AppError(400, 'Customer name is required');
    const companyName = fields.companyName !== undefined ? trimStr(fields.companyName, 160) : (existing?.companyName ?? '');
    const email = fields.email !== undefined ? trimStr(fields.email, 160) : (existing?.email ?? '');
    validateEmailField(email);
    const phone = fields.phone !== undefined ? trimStr(fields.phone, 60) : (existing?.phone ?? '');
    const billingAddress = fields.billingAddress !== undefined
      ? trimStr(fields.billingAddress, 500) : (existing?.billingAddress ?? '');
    const shippingAddress = fields.shippingAddress !== undefined
      ? trimStr(fields.shippingAddress, 500) : (existing?.shippingAddress ?? '');
    const notes = fields.notes !== undefined ? trimStr(fields.notes, 1000) : (existing?.notes ?? '');
    const termsId = fields.termsId !== undefined
      ? await resolveTermsId(fields.termsId) : (existing?.termsId ?? null);
    return { name, companyName, email, phone, billingAddress, shippingAddress, termsId, notes };
  }

  async function createCustomer(input = {}) {
    const f = await validateCustomerFields(input);
    const info = await run(
      `INSERT INTO customers (name, company_name, email, phone, billing_address, shipping_address, terms_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [f.name, f.companyName, f.email, f.phone, f.billingAddress, f.shippingAddress, f.termsId, f.notes]
    );
    return getCustomer(Number(info.insertId));
  }

  async function updateCustomer(id, input = {}) {
    const existing = await getCustomer(id);
    const f = await validateCustomerFields(input, existing);
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    await run(
      `UPDATE customers SET name = ?, company_name = ?, email = ?, phone = ?, billing_address = ?,
       shipping_address = ?, terms_id = ?, notes = ?, is_active = ? WHERE id = ?`,
      [f.name, f.companyName, f.email, f.phone, f.billingAddress, f.shippingAddress, f.termsId, f.notes,
        isActive ? 1 : 0, existing.id]
    );
    return getCustomer(existing.id);
  }

  async function deleteCustomer(id) {
    const existing = await getCustomer(id);
    const used = await one(
      `SELECT (SELECT COUNT(*) FROM invoices WHERE customer_id = ?) +
              (SELECT COUNT(*) FROM credit_memos WHERE customer_id = ?) +
              (SELECT COUNT(*) FROM payments WHERE customer_id = ?) AS n`,
      [existing.id, existing.id, existing.id]
    );
    if (Number(used.n) > 0) {
      throw new AppError(409, 'Customer has transactions and cannot be deleted. Deactivate the customer instead.');
    }
    await run('DELETE FROM customers WHERE id = ?', [existing.id]);
    await deleteAttachmentsFor('customer', existing.id);
    return { deleted: true };
  }

  // ------------------------------------------------------------ vendors (SP2)
  const VENDOR_SELECT = `
    SELECT v.*, t.name AS terms_name
    FROM vendors v LEFT JOIN payment_terms t ON t.id = v.terms_id`;

  async function listVendors() {
    const rows = await all(`${VENDOR_SELECT} ORDER BY v.name`);
    return rows.map(toVendor);
  }

  async function getVendor(id) {
    const row = await one(`${VENDOR_SELECT} WHERE v.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Vendor not found');
    return toVendor(row);
  }

  async function validateVendorFields(fields, existing = null) {
    const name = fields.name !== undefined ? trimStr(fields.name, 160) : existing?.name;
    if (!name) throw new AppError(400, 'Vendor name is required');
    const companyName = fields.companyName !== undefined ? trimStr(fields.companyName, 160) : (existing?.companyName ?? '');
    const email = fields.email !== undefined ? trimStr(fields.email, 160) : (existing?.email ?? '');
    validateEmailField(email);
    const phone = fields.phone !== undefined ? trimStr(fields.phone, 60) : (existing?.phone ?? '');
    const address = fields.address !== undefined ? trimStr(fields.address, 500) : (existing?.address ?? '');
    const notes = fields.notes !== undefined ? trimStr(fields.notes, 1000) : (existing?.notes ?? '');
    const termsId = fields.termsId !== undefined
      ? await resolveTermsId(fields.termsId) : (existing?.termsId ?? null);
    return { name, companyName, email, phone, address, termsId, notes };
  }

  async function createVendor(input = {}) {
    const f = await validateVendorFields(input);
    const info = await run(
      `INSERT INTO vendors (name, company_name, email, phone, address, terms_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [f.name, f.companyName, f.email, f.phone, f.address, f.termsId, f.notes]
    );
    return getVendor(Number(info.insertId));
  }

  async function updateVendor(id, input = {}) {
    const existing = await getVendor(id);
    const f = await validateVendorFields(input, existing);
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    await run(
      `UPDATE vendors SET name = ?, company_name = ?, email = ?, phone = ?, address = ?, terms_id = ?,
       notes = ?, is_active = ? WHERE id = ?`,
      [f.name, f.companyName, f.email, f.phone, f.address, f.termsId, f.notes, isActive ? 1 : 0, existing.id]
    );
    return getVendor(existing.id);
  }

  async function deleteVendor(id) {
    const existing = await getVendor(id);
    const used = await one(
      `SELECT (SELECT COUNT(*) FROM bills WHERE vendor_id = ?) +
              (SELECT COUNT(*) FROM bill_payments WHERE vendor_id = ?) AS n`,
      [existing.id, existing.id]
    );
    if (Number(used.n) > 0) {
      throw new AppError(409, 'Vendor has transactions and cannot be deleted. Deactivate the vendor instead.');
    }
    await run('DELETE FROM vendors WHERE id = ?', [existing.id]);
    await deleteAttachmentsFor('vendor', existing.id);
    return { deleted: true };
  }

  // -------------------------------------------------------------- items (SP2)
  const ITEM_SELECT = `
    SELECT i.*,
      ia.number AS income_number, ia.name AS income_name,
      ea.number AS expense_number, ea.name AS expense_name,
      t.name AS tax_name, t.rate_bps AS tax_rate_bps
    FROM items i
    JOIN accounts ia ON ia.id = i.income_account_id
    LEFT JOIN accounts ea ON ea.id = i.expense_account_id
    LEFT JOIN tax_codes t ON t.id = i.tax_code_id`;

  async function listItems() {
    const rows = await all(`${ITEM_SELECT} ORDER BY i.name`);
    return rows.map(toItem);
  }

  async function getItem(id) {
    const row = await one(`${ITEM_SELECT} WHERE i.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Item not found');
    return toItem(row);
  }

  async function validateItemFields(fields, existing = null) {
    const name = fields.name !== undefined ? trimStr(fields.name, 160) : existing?.name;
    if (!name) throw new AppError(400, 'Item name is required');
    const sku = fields.sku !== undefined ? trimStr(fields.sku, 60) : (existing?.sku ?? '');
    const type = fields.type !== undefined ? String(fields.type) : (existing?.type ?? 'service');
    if (!ITEM_TYPES.some((t) => t.value === type)) {
      throw new AppError(400, `Invalid item type: ${type}`);
    }
    const description = fields.description !== undefined
      ? trimStr(fields.description, 500) : (existing?.description ?? '');
    const unitPrice = fields.unitPrice !== undefined ? fields.unitPrice : (existing?.unitPrice ?? 0);
    const cost = fields.cost !== undefined ? fields.cost : (existing?.cost ?? 0);
    if (!Number.isInteger(unitPrice) || unitPrice < 0) {
      throw new AppError(400, 'Sales price must be a non-negative amount (in cents)');
    }
    if (!Number.isInteger(cost) || cost < 0) {
      throw new AppError(400, 'Purchase cost must be a non-negative amount (in cents)');
    }

    let incomeAccountId;
    if (fields.incomeAccountId !== undefined) incomeAccountId = Number(fields.incomeAccountId);
    else incomeAccountId = existing?.incomeAccountId ?? null;
    if (!incomeAccountId || !Number.isInteger(incomeAccountId)) {
      throw new AppError(400, 'Income account is required');
    }
    const incomeAccount = await one('SELECT * FROM accounts WHERE id = ?', [incomeAccountId]);
    if (!incomeAccount) throw new AppError(400, 'Income account not found');
    if (incomeAccount.type !== 'income') {
      throw new AppError(400, 'Income account must be an income account (e.g. 4000 Sales Income)');
    }
    if (!Number(incomeAccount.is_active)) {
      throw new AppError(400, `Income account ${incomeAccount.number} ${incomeAccount.name} is inactive`);
    }

    let expenseAccountId;
    if (fields.expenseAccountId !== undefined) {
      expenseAccountId = fields.expenseAccountId === null || fields.expenseAccountId === ''
        ? null : Number(fields.expenseAccountId);
    } else {
      expenseAccountId = existing?.expenseAccountId ?? null;
    }
    if (expenseAccountId !== null) {
      if (!Number.isInteger(expenseAccountId)) throw new AppError(400, 'Invalid expense account');
      const exp = await one('SELECT * FROM accounts WHERE id = ?', [expenseAccountId]);
      if (!exp) throw new AppError(400, 'Expense account not found');
      if (exp.type !== 'expense' && exp.type !== 'asset') {
        throw new AppError(400, 'Expense / COGS account must be an expense or asset account');
      }
    }

    let taxCodeId;
    if (fields.taxCodeId !== undefined) {
      taxCodeId = fields.taxCodeId === null || fields.taxCodeId === '' ? null : Number(fields.taxCodeId);
    } else {
      taxCodeId = existing?.taxCodeId ?? null;
    }
    if (taxCodeId !== null) {
      if (!Number.isInteger(taxCodeId)) throw new AppError(400, 'Invalid tax code');
      const tax = await one('SELECT id FROM tax_codes WHERE id = ?', [taxCodeId]);
      if (!tax) throw new AppError(400, 'Tax code not found');
    }

    return { name, sku, type, description, unitPrice, cost, incomeAccountId, expenseAccountId, taxCodeId };
  }

  async function createItem(input = {}) {
    const f = await validateItemFields(input);
    const info = await run(
      `INSERT INTO items (name, sku, type, description, unit_price, cost, income_account_id, expense_account_id, tax_code_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [f.name, f.sku, f.type, f.description, f.unitPrice, f.cost, f.incomeAccountId, f.expenseAccountId, f.taxCodeId]
    );
    return getItem(Number(info.insertId));
  }

  async function updateItem(id, input = {}) {
    const existing = await getItem(id);
    const f = await validateItemFields(input, existing);
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    await run(
      `UPDATE items SET name = ?, sku = ?, type = ?, description = ?, unit_price = ?, cost = ?,
       income_account_id = ?, expense_account_id = ?, tax_code_id = ?, is_active = ? WHERE id = ?`,
      [f.name, f.sku, f.type, f.description, f.unitPrice, f.cost, f.incomeAccountId, f.expenseAccountId,
        f.taxCodeId, isActive ? 1 : 0, existing.id]
    );
    return getItem(existing.id);
  }

  async function deleteItem(id) {
    const existing = await getItem(id);
    const used = await one(
      `SELECT (SELECT COUNT(*) FROM invoice_lines WHERE item_id = ?) +
              (SELECT COUNT(*) FROM credit_memo_lines WHERE item_id = ?) +
              (SELECT COUNT(*) FROM bill_lines WHERE item_id = ?) AS n`,
      [existing.id, existing.id, existing.id]
    );
    if (Number(used.n) > 0) {
      throw new AppError(409, 'Item is used by transactions and cannot be deleted. Deactivate the item instead.');
    }
    await run('DELETE FROM items WHERE id = ?', [existing.id]);
    await deleteAttachmentsFor('item', existing.id);
    return { deleted: true };
  }

  // ---------------------------------------------------------- invoices (SP3)
  const INVOICE_SELECT = `
    SELECT i.*, c.name AS customer_name
    FROM invoices i JOIN customers c ON c.id = i.customer_id`;

  async function listInvoices({ customerId } = {}) {
    const params = [];
    let where = '';
    if (customerId !== undefined && customerId !== null && customerId !== '') {
      const cid = Number(customerId);
      if (!Number.isInteger(cid) || cid <= 0) throw new AppError(400, 'Invalid customer id');
      where = 'WHERE i.customer_id = ?';
      params.push(cid);
    }
    const rows = await all(
      `${INVOICE_SELECT} ${where} ORDER BY i.date DESC, i.invoice_no DESC`,
      params
    );
    return rows.map(toInvoice);
  }

  async function getInvoice(id) {
    const row = await one(`${INVOICE_SELECT} WHERE i.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Invoice not found');
    const lines = (await all(
      `SELECT l.*, it.name AS item_name, it.sku AS item_sku,
              a.number AS income_number, a.name AS income_name, t.name AS tax_name
       FROM invoice_lines l
       JOIN items it ON it.id = l.item_id
       JOIN accounts a ON a.id = l.income_account_id
       LEFT JOIN tax_codes t ON t.id = l.tax_code_id
       WHERE l.invoice_id = ? ORDER BY l.line_no, l.id`,
      [row.id]
    )).map(toInvoiceLine);
    const payments = (await all(
      `SELECT pa.id AS application_id, pa.amount,
              p.id AS payment_id, p.payment_no, p.date, p.method, p.reference
       FROM payment_applications pa JOIN payments p ON p.id = pa.payment_id
       WHERE pa.invoice_id = ? ORDER BY p.date, p.payment_no`,
      [row.id]
    )).map((r) => ({
      applicationId: Number(r.application_id),
      paymentId: Number(r.payment_id),
      paymentNo: Number(r.payment_no),
      number: `PMT-${r.payment_no}`,
      date: r.date,
      method: r.method,
      methodLabel: METHOD_LABELS.get(r.method) || r.method,
      reference: r.reference,
      amount: Number(r.amount),
    }));
    const credits = (await all(
      `SELECT ca.id AS application_id, ca.amount,
              m.id AS credit_memo_id, m.credit_no, m.date
       FROM credit_memo_applications ca JOIN credit_memos m ON m.id = ca.credit_memo_id
       WHERE ca.invoice_id = ? ORDER BY m.date, m.credit_no`,
      [row.id]
    )).map((r) => ({
      applicationId: Number(r.application_id),
      creditMemoId: Number(r.credit_memo_id),
      creditNo: Number(r.credit_no),
      number: `CM-${r.credit_no}`,
      date: r.date,
      amount: Number(r.amount),
    }));
    const journalEntry = row.journal_entry_id ? await getEntry(row.journal_entry_id) : null;
    return { ...toInvoice(row), lines, payments, credits, journalEntry };
  }

  async function prepareSalesLines(conn, rawLines) {
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw new AppError(400, 'Add at least one line');
    }
    if (rawLines.length > 200) throw new AppError(400, 'A document can have at most 200 lines');

    const itemIds = [...new Set(
      rawLines.map((l) => Number(l?.itemId)).filter((n) => Number.isInteger(n) && n > 0)
    )];
    if (itemIds.length === 0) throw new AppError(400, 'Line 1: choose an item');
    const [itemRows] = await conn.query(
      `SELECT i.*, a.is_active AS income_is_active, a.number AS income_number, a.name AS income_name
       FROM items i JOIN accounts a ON a.id = i.income_account_id
       WHERE i.id IN (?)`,
      [itemIds]
    );
    const itemMap = new Map(itemRows.map((r) => [Number(r.id), r]));
    const [taxRows] = await conn.query('SELECT * FROM tax_codes');
    const taxMap = new Map(taxRows.map((r) => [Number(r.id), r]));

    const prepared = [];
    let subtotal = 0;
    let taxTotal = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i] || {};
      const label = `Line ${i + 1}`;
      const itemId = Number(raw.itemId);
      if (!Number.isInteger(itemId) || itemId <= 0) throw new AppError(400, `${label}: choose an item`);
      const item = itemMap.get(itemId);
      if (!item) throw new AppError(400, `${label}: item not found`);
      if (!Number(item.is_active)) throw new AppError(400, `${label}: item "${item.name}" is inactive`);
      if (!Number(item.income_is_active)) {
        throw new AppError(400, `${label}: income account ${item.income_number} for "${item.name}" is inactive`);
      }

      const quantityMilli = parseQuantityMilli(raw.quantity ?? 1, label);
      const unitPrice = parseUnitPrice(raw.unitPrice, Number(item.unit_price), label);
      const amount = Math.round((quantityMilli * unitPrice) / 1000);
      if (!Number.isSafeInteger(amount)) throw new AppError(400, `${label}: amount is too large`);

      let taxCodeId = null;
      if (raw.taxCodeId === undefined) {
        // Item default: only applied while the tax code is active.
        const def = item.tax_code_id === null || item.tax_code_id === undefined
          ? null : taxMap.get(Number(item.tax_code_id));
        taxCodeId = def && Number(def.is_active) ? Number(def.id) : null;
      } else if (raw.taxCodeId !== null && raw.taxCodeId !== '') {
        taxCodeId = Number(raw.taxCodeId);
      }
      let taxRateBps = 0;
      if (taxCodeId !== null) {
        if (!Number.isInteger(taxCodeId) || taxCodeId <= 0) {
          throw new AppError(400, `${label}: invalid tax code`);
        }
        const tax = taxMap.get(taxCodeId);
        if (!tax) throw new AppError(400, `${label}: tax code not found`);
        if (!Number(tax.is_active)) {
          throw new AppError(400, `${label}: tax code "${tax.name}" is inactive`);
        }
        taxRateBps = Number(tax.rate_bps);
      }
      const taxAmount = Math.round((amount * taxRateBps) / 10000);

      const description = trimStr(raw.description, 500)
        || trimStr(item.description, 500) || item.name;
      prepared.push({
        itemId,
        description,
        quantityMilli,
        unitPrice,
        amount,
        taxCodeId,
        taxRateBps,
        taxAmount,
        incomeAccountId: Number(item.income_account_id),
      });
      subtotal += amount;
      taxTotal += taxAmount;
    }
    const total = subtotal + taxTotal;
    if (total <= 0) throw new AppError(400, 'Document total must be greater than zero');
    return { lines: prepared, subtotal, taxTotal, total };
  }

  async function insertInvoiceLines(conn, invoiceId, lines) {
    const values = lines.map((l, idx) => [
      invoiceId, idx + 1, l.itemId, l.description, milliToQuantity(l.quantityMilli),
      l.unitPrice, l.amount, l.taxCodeId, l.taxRateBps, l.taxAmount, l.incomeAccountId,
    ]);
    await conn.query(
      `INSERT INTO invoice_lines
       (invoice_id, line_no, item_id, description, quantity, unit_price, amount,
        tax_code_id, tax_rate_bps, tax_amount, income_account_id)
       VALUES ?`,
      [values]
    );
  }

  async function createInvoice(input = {}) {
    assertDate(input.date, 'date');
    const conn = await db.getConnection();
    let invoiceId;
    try {
      await conn.beginTransaction();
      const customer = await requireCustomer(conn, input.customerId);
      const dueDate = await resolveDueDate(conn, input.date, input.dueDate, customer.terms_id);
      const { lines, subtotal, taxTotal, total } = await prepareSalesLines(conn, input.lines);
      const ar = await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.ar, 'Accounts Receivable', 'asset');
      const salesTax = taxTotal > 0
        ? await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.salesTax, 'Sales Tax Payable', 'liability')
        : null;

      const invoiceNo = await nextDocNo(conn, 'invoice');
      const number = `INV-${invoiceNo}`;
      const memo = trimStr(input.memo, 500);
      const jeLines = [
        { accountId: ar.id, debit: total, credit: 0, description: `Invoice ${number} — ${customer.name}` },
        ...lines.map((l) => ({
          accountId: l.incomeAccountId, debit: 0, credit: l.amount, description: l.description,
        })),
      ];
      if (salesTax) {
        jeLines.push({
          accountId: salesTax.id, debit: 0, credit: taxTotal, description: `Sales tax — ${number}`,
        });
      }
      const { entryId } = await postTransactionEntry(conn, {
        date: input.date,
        memo: memo || `Invoice ${number} — ${customer.name}`,
        reference: number,
        source: 'invoice',
        lines: jeLines,
      });
      const [info] = await conn.query(
        `INSERT INTO invoices
         (invoice_no, customer_id, date, due_date, memo, subtotal, tax_total, total, balance, status, journal_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        [invoiceNo, customer.id, input.date, dueDate, memo, subtotal, taxTotal, total, total, entryId]
      );
      invoiceId = Number(info.insertId);
      await insertInvoiceLines(conn, invoiceId, lines);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getInvoice(invoiceId);
  }

  async function deleteInvoice(id) {
    const conn = await db.getConnection();
    let removed = null;
    try {
      await conn.beginTransaction();
      const [[invoice]] = await conn.query('SELECT * FROM invoices WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!invoice) throw new AppError(404, 'Invoice not found');
      const [[used]] = await conn.query(
        `SELECT (SELECT COUNT(*) FROM payment_applications WHERE invoice_id = ?) +
                (SELECT COUNT(*) FROM credit_memo_applications WHERE invoice_id = ?) AS n`,
        [invoice.id, invoice.id]
      );
      if (Number(used.n) > 0 || Number(invoice.paid_total) > 0 || Number(invoice.credit_total) > 0) {
        throw new AppError(409, 'Invoice has payments or credits applied. Remove those first.');
      }
      await conn.query('DELETE FROM invoices WHERE id = ?', [invoice.id]);
      await conn.query('DELETE FROM journal_entries WHERE id = ?', [invoice.journal_entry_id]);
      await conn.commit();
      removed = { entityId: invoice.id, journalEntryId: invoice.journal_entry_id };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    if (removed) {
      await deleteAttachmentsFor('invoice', removed.entityId);
      await deleteAttachmentsFor('journal_entry', removed.journalEntryId);
    }
    return { deleted: true };
  }

  // ------------------------------------------------------ credit memos (SP3)
  const CREDIT_MEMO_SELECT = `
    SELECT m.*, c.name AS customer_name
    FROM credit_memos m JOIN customers c ON c.id = m.customer_id`;

  async function listCreditMemos() {
    const rows = await all(`${CREDIT_MEMO_SELECT} ORDER BY m.date DESC, m.credit_no DESC`);
    return rows.map(toCreditMemo);
  }

  async function getCreditMemo(id) {
    const row = await one(`${CREDIT_MEMO_SELECT} WHERE m.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Credit memo not found');
    const lines = (await all(
      `SELECT l.*, it.name AS item_name, it.sku AS item_sku,
              a.number AS income_number, a.name AS income_name, t.name AS tax_name
       FROM credit_memo_lines l
       JOIN items it ON it.id = l.item_id
       JOIN accounts a ON a.id = l.income_account_id
       LEFT JOIN tax_codes t ON t.id = l.tax_code_id
       WHERE l.credit_memo_id = ? ORDER BY l.line_no, l.id`,
      [row.id]
    )).map(toInvoiceLine);
    const applications = (await all(
      `SELECT ca.id AS application_id, ca.amount, i.id AS invoice_id, i.invoice_no, i.date, i.due_date
       FROM credit_memo_applications ca JOIN invoices i ON i.id = ca.invoice_id
       WHERE ca.credit_memo_id = ? ORDER BY i.date, i.invoice_no`,
      [row.id]
    )).map((r) => ({
      applicationId: Number(r.application_id),
      invoiceId: Number(r.invoice_id),
      invoiceNo: Number(r.invoice_no),
      number: `INV-${r.invoice_no}`,
      date: r.date,
      dueDate: r.due_date,
      amount: Number(r.amount),
    }));
    const journalEntry = row.journal_entry_id ? await getEntry(row.journal_entry_id) : null;
    return { ...toCreditMemo(row), lines, applications, journalEntry };
  }

  async function insertCreditMemoLines(conn, creditMemoId, lines) {
    const values = lines.map((l, idx) => [
      creditMemoId, idx + 1, l.itemId, l.description, milliToQuantity(l.quantityMilli),
      l.unitPrice, l.amount, l.taxCodeId, l.taxRateBps, l.taxAmount, l.incomeAccountId,
    ]);
    await conn.query(
      `INSERT INTO credit_memo_lines
       (credit_memo_id, line_no, item_id, description, quantity, unit_price, amount,
        tax_code_id, tax_rate_bps, tax_amount, income_account_id)
       VALUES ?`,
      [values]
    );
  }

  async function createCreditMemo(input = {}) {
    assertDate(input.date, 'date');
    const conn = await db.getConnection();
    let creditMemoId;
    try {
      await conn.beginTransaction();
      const customer = await requireCustomer(conn, input.customerId);
      const { lines, subtotal, taxTotal, total } = await prepareSalesLines(conn, input.lines);
      const ar = await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.ar, 'Accounts Receivable', 'asset');
      const salesTax = taxTotal > 0
        ? await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.salesTax, 'Sales Tax Payable', 'liability')
        : null;

      const creditNo = await nextDocNo(conn, 'credit_memo');
      const number = `CM-${creditNo}`;
      const memo = trimStr(input.memo, 500);
      const jeLines = lines.map((l) => ({
        accountId: l.incomeAccountId, debit: l.amount, credit: 0, description: l.description,
      }));
      if (salesTax) {
        jeLines.push({
          accountId: salesTax.id, debit: taxTotal, credit: 0, description: `Sales tax reversal — ${number}`,
        });
      }
      jeLines.push({
        accountId: ar.id, debit: 0, credit: total, description: `Credit memo ${number} — ${customer.name}`,
      });
      const { entryId } = await postTransactionEntry(conn, {
        date: input.date,
        memo: memo || `Credit memo ${number} — ${customer.name}`,
        reference: number,
        source: 'credit_memo',
        lines: jeLines,
      });
      const [info] = await conn.query(
        `INSERT INTO credit_memos
         (credit_no, customer_id, date, memo, subtotal, tax_total, total, balance, status, journal_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        [creditNo, customer.id, input.date, memo, subtotal, taxTotal, total, total, entryId]
      );
      creditMemoId = Number(info.insertId);
      await insertCreditMemoLines(conn, creditMemoId, lines);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getCreditMemo(creditMemoId);
  }

  async function applyCreditMemo(id, input = {}) {
    const conn = await db.getConnection();
    let creditMemoId;
    try {
      await conn.beginTransaction();
      const [[memo]] = await conn.query('SELECT * FROM credit_memos WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!memo) throw new AppError(404, 'Credit memo not found');
      const available = Number(memo.balance);
      if (available <= 0) throw new AppError(409, 'Credit memo has no remaining balance to apply');
      const allocations = readAllocations(input, 'invoiceId', 'invoice', { required: true });

      let total = 0;
      const pending = new Map();
      for (const a of allocations) {
        const invoice = await lockInvoiceForCustomer(conn, a.docId, memo.customer_id);
        const already = pending.get(a.docId) || 0;
        const remaining = Number(invoice.balance) - already;
        if (remaining < a.amount) {
          throw new AppError(400, `Invoice INV-${invoice.invoice_no} only has ${fmtCents(remaining)} remaining`);
        }
        pending.set(a.docId, already + a.amount);
        total += a.amount;
      }
      if (total > available) {
        throw new AppError(400, `Applications exceed the credit memo balance (${fmtCents(available)})`);
      }
      for (const a of allocations) {
        await conn.query(
          'INSERT INTO credit_memo_applications (credit_memo_id, invoice_id, amount) VALUES (?, ?, ?)',
          [memo.id, a.docId, a.amount]
        );
        await refreshInvoice(conn, a.docId);
      }
      await refreshCreditMemo(conn, memo.id);
      creditMemoId = Number(memo.id);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getCreditMemo(creditMemoId);
  }

  async function deleteCreditMemo(id) {
    const conn = await db.getConnection();
    let removed = null;
    try {
      await conn.beginTransaction();
      const [[memo]] = await conn.query('SELECT * FROM credit_memos WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!memo) throw new AppError(404, 'Credit memo not found');
      const [apps] = await conn.query(
        'SELECT DISTINCT invoice_id FROM credit_memo_applications WHERE credit_memo_id = ?',
        [memo.id]
      );
      await conn.query('DELETE FROM credit_memos WHERE id = ?', [memo.id]);
      for (const row of apps) await refreshInvoice(conn, Number(row.invoice_id));
      await conn.query('DELETE FROM journal_entries WHERE id = ?', [memo.journal_entry_id]);
      await conn.commit();
      removed = { entityId: memo.id, journalEntryId: memo.journal_entry_id };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    if (removed) {
      await deleteAttachmentsFor('credit_memo', removed.entityId);
      await deleteAttachmentsFor('journal_entry', removed.journalEntryId);
    }
    return { deleted: true };
  }

  // ------------------------------------------------------------- bills (SP3)
  const BILL_SELECT = `
    SELECT b.*, v.name AS vendor_name
    FROM bills b JOIN vendors v ON v.id = b.vendor_id`;

  async function listBills({ vendorId } = {}) {
    const params = [];
    let where = '';
    if (vendorId !== undefined && vendorId !== null && vendorId !== '') {
      const vid = Number(vendorId);
      if (!Number.isInteger(vid) || vid <= 0) throw new AppError(400, 'Invalid vendor id');
      where = 'WHERE b.vendor_id = ?';
      params.push(vid);
    }
    const rows = await all(
      `${BILL_SELECT} ${where} ORDER BY b.date DESC, b.bill_no DESC`,
      params
    );
    return rows.map(toBill);
  }

  async function getBill(id) {
    const row = await one(`${BILL_SELECT} WHERE b.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Bill not found');
    const lines = (await all(
      `SELECT l.*, a.number AS account_number, a.name AS account_name, i.name AS item_name
       FROM bill_lines l
       JOIN accounts a ON a.id = l.account_id
       LEFT JOIN items i ON i.id = l.item_id
       WHERE l.bill_id = ? ORDER BY l.line_no, l.id`,
      [row.id]
    )).map(toBillLine);
    const payments = (await all(
      `SELECT ba.id AS application_id, ba.amount,
              p.id AS payment_id, p.payment_no, p.date, p.method, p.reference
       FROM bill_payment_applications ba JOIN bill_payments p ON p.id = ba.bill_payment_id
       WHERE ba.bill_id = ? ORDER BY p.date, p.payment_no`,
      [row.id]
    )).map((r) => ({
      applicationId: Number(r.application_id),
      paymentId: Number(r.payment_id),
      paymentNo: Number(r.payment_no),
      number: `BP-${r.payment_no}`,
      date: r.date,
      method: r.method,
      methodLabel: METHOD_LABELS.get(r.method) || r.method,
      reference: r.reference,
      amount: Number(r.amount),
    }));
    const journalEntry = row.journal_entry_id ? await getEntry(row.journal_entry_id) : null;
    return { ...toBill(row), lines, payments, journalEntry };
  }

  async function prepareBillLines(conn, rawLines) {
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
      throw new AppError(400, 'Add at least one line');
    }
    if (rawLines.length > 200) throw new AppError(400, 'A document can have at most 200 lines');

    const itemIds = [...new Set(
      rawLines.map((l) => Number(l?.itemId)).filter((n) => Number.isInteger(n) && n > 0)
    )];
    let itemMap = new Map();
    if (itemIds.length > 0) {
      const [itemRows] = await conn.query('SELECT * FROM items WHERE id IN (?)', [itemIds]);
      itemMap = new Map(itemRows.map((r) => [Number(r.id), r]));
    }
    const accountIds = [...new Set(
      rawLines.map((l) => Number(l?.accountId)).filter((n) => Number.isInteger(n) && n > 0)
    )];
    let accountMap = new Map();
    if (accountIds.length > 0) {
      const [accRows] = await conn.query('SELECT * FROM accounts WHERE id IN (?)', [accountIds]);
      accountMap = new Map(accRows.map((r) => [Number(r.id), r]));
    }

    const prepared = [];
    let total = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i] || {};
      const label = `Line ${i + 1}`;
      let item = null;
      if (raw.itemId !== undefined && raw.itemId !== null && raw.itemId !== '') {
        const itemId = Number(raw.itemId);
        if (!Number.isInteger(itemId) || itemId <= 0) throw new AppError(400, `${label}: invalid item`);
        item = itemMap.get(itemId);
        if (!item) throw new AppError(400, `${label}: item not found`);
        if (!Number(item.is_active)) throw new AppError(400, `${label}: item "${item.name}" is inactive`);
      }

      let accountId = null;
      if (raw.accountId !== undefined && raw.accountId !== null && raw.accountId !== '') {
        accountId = Number(raw.accountId);
      } else if (item && item.expense_account_id) {
        accountId = Number(item.expense_account_id);
      }
      if (!accountId || !Number.isInteger(accountId) || accountId <= 0) {
        throw new AppError(400, `${label}: choose an expense account`);
      }
      let account = accountMap.get(accountId);
      if (!account) {
        const [[row]] = await conn.query('SELECT * FROM accounts WHERE id = ?', [accountId]);
        account = row;
        if (account) accountMap.set(accountId, account);
      }
      if (!account) throw new AppError(400, `${label}: account not found`);
      if (!Number(account.is_active)) {
        throw new AppError(400, `${label}: account ${account.number} ${account.name} is inactive`);
      }
      const allowed = account.type === 'expense'
        || (account.type === 'asset' && account.subtype !== 'ar');
      if (!allowed) throw new AppError(400, `${label}: choose an expense or asset account`);

      const quantityMilli = parseQuantityMilli(raw.quantity ?? 1, label);
      const unitCost = parseUnitPrice(raw.unitCost, item ? Number(item.cost) : undefined, label, 'unit cost');
      const amount = Math.round((quantityMilli * unitCost) / 1000);
      if (!Number.isSafeInteger(amount)) throw new AppError(400, `${label}: amount is too large`);
      const description = trimStr(raw.description, 500)
        || trimStr(item?.description, 500) || item?.name || account.name;
      prepared.push({
        itemId: item ? Number(item.id) : null,
        accountId,
        description,
        quantityMilli,
        unitCost,
        amount,
      });
      total += amount;
    }
    if (total <= 0) throw new AppError(400, 'Bill total must be greater than zero');
    return { lines: prepared, total };
  }

  async function createBill(input = {}) {
    assertDate(input.date, 'date');
    const conn = await db.getConnection();
    let billId;
    try {
      await conn.beginTransaction();
      const vendor = await requireVendor(conn, input.vendorId);
      const dueDate = await resolveDueDate(conn, input.date, input.dueDate, vendor.terms_id);
      const { lines, total } = await prepareBillLines(conn, input.lines);
      const ap = await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.ap, 'Accounts Payable', 'liability');

      const billNo = await nextDocNo(conn, 'bill');
      const number = `BILL-${billNo}`;
      const memo = trimStr(input.memo, 500);
      const jeLines = lines.map((l) => ({
        accountId: l.accountId, debit: l.amount, credit: 0, description: l.description,
      }));
      jeLines.push({
        accountId: ap.id, debit: 0, credit: total, description: `Bill ${number} — ${vendor.name}`,
      });
      const { entryId } = await postTransactionEntry(conn, {
        date: input.date,
        memo: memo || `Bill ${number} — ${vendor.name}`,
        reference: number,
        source: 'bill',
        lines: jeLines,
      });
      const [info] = await conn.query(
        `INSERT INTO bills (bill_no, vendor_id, date, due_date, memo, total, balance, status, journal_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
        [billNo, vendor.id, input.date, dueDate, memo, total, total, entryId]
      );
      billId = Number(info.insertId);
      const values = lines.map((l, idx) => [
        billId, idx + 1, l.itemId, l.accountId, l.description,
        milliToQuantity(l.quantityMilli), l.unitCost, l.amount,
      ]);
      await conn.query(
        `INSERT INTO bill_lines (bill_id, line_no, item_id, account_id, description, quantity, unit_cost, amount)
         VALUES ?`,
        [values]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getBill(billId);
  }

  async function deleteBill(id) {
    const conn = await db.getConnection();
    let removed = null;
    try {
      await conn.beginTransaction();
      const [[bill]] = await conn.query('SELECT * FROM bills WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!bill) throw new AppError(404, 'Bill not found');
      const [[used]] = await conn.query(
        'SELECT COUNT(*) AS n FROM bill_payment_applications WHERE bill_id = ?',
        [bill.id]
      );
      if (Number(used.n) > 0 || Number(bill.paid_total) > 0) {
        throw new AppError(409, 'Bill has payments applied. Remove those first.');
      }
      await conn.query('DELETE FROM bills WHERE id = ?', [bill.id]);
      await conn.query('DELETE FROM journal_entries WHERE id = ?', [bill.journal_entry_id]);
      await conn.commit();
      removed = { entityId: bill.id, journalEntryId: bill.journal_entry_id };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    if (removed) {
      await deleteAttachmentsFor('bill', removed.entityId);
      await deleteAttachmentsFor('journal_entry', removed.journalEntryId);
    }
    return { deleted: true };
  }

  // ------------------------------------------------ customer payments (SP3)
  const PAYMENT_SELECT = `
    SELECT p.*, c.name AS customer_name, a.number AS account_number, a.name AS account_name,
      COALESCE((SELECT SUM(pa.amount) FROM payment_applications pa WHERE pa.payment_id = p.id), 0) AS applied
    FROM payments p
    JOIN customers c ON c.id = p.customer_id
    JOIN accounts a ON a.id = p.account_id`;

  async function listPayments() {
    const rows = await all(`${PAYMENT_SELECT} ORDER BY p.date DESC, p.payment_no DESC`);
    return rows.map(toPayment);
  }

  async function getPayment(id) {
    const row = await one(`${PAYMENT_SELECT} WHERE p.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Payment not found');
    const applications = (await all(
      `SELECT pa.id AS application_id, pa.amount,
              i.id AS invoice_id, i.invoice_no, i.date, i.due_date, i.total, i.balance
       FROM payment_applications pa JOIN invoices i ON i.id = pa.invoice_id
       WHERE pa.payment_id = ? ORDER BY i.date, i.invoice_no`,
      [row.id]
    )).map((r) => ({
      applicationId: Number(r.application_id),
      invoiceId: Number(r.invoice_id),
      invoiceNo: Number(r.invoice_no),
      number: `INV-${r.invoice_no}`,
      date: r.date,
      dueDate: r.due_date,
      total: Number(r.total),
      balance: Number(r.balance),
      amount: Number(r.amount),
    }));
    const journalEntry = row.journal_entry_id ? await getEntry(row.journal_entry_id) : null;
    return { ...toPayment(row), applications, journalEntry };
  }

  async function createPayment(input = {}) {
    assertDate(input.date, 'date');
    const conn = await db.getConnection();
    let paymentId;
    try {
      await conn.beginTransaction();
      const customer = await requireCustomer(conn, input.customerId);
      const method = normalizeMethod(input.method);
      const account = await requirePaymentAccount(conn, input.accountId);
      const amount = input.amount;
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new AppError(400, 'Payment amount must be greater than zero (in cents)');
      }
      const allocations = readAllocations(input, 'invoiceId', 'invoice');

      let allocated = 0;
      const pending = new Map();
      for (const a of allocations) {
        const invoice = await lockInvoiceForCustomer(conn, a.docId, customer.id);
        const already = pending.get(a.docId) || 0;
        const remaining = Number(invoice.balance) - already;
        if (remaining < a.amount) {
          throw new AppError(400, `Invoice INV-${invoice.invoice_no} only has ${fmtCents(remaining)} remaining`);
        }
        pending.set(a.docId, already + a.amount);
        allocated += a.amount;
      }
      if (allocated > amount) {
        throw new AppError(400, `Applied amount ${fmtCents(allocated)} exceeds the payment amount ${fmtCents(amount)}`);
      }

      const ar = await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.ar, 'Accounts Receivable', 'asset');
      const paymentNo = await nextDocNo(conn, 'payment');
      const number = `PMT-${paymentNo}`;
      const reference = trimStr(input.reference, 120);
      const methodLabel = METHOD_LABELS.get(method) || method;
      const memo = `Payment from ${customer.name} — ${methodLabel}${reference ? ` · ${reference}` : ''}`;
      const { entryId } = await postTransactionEntry(conn, {
        date: input.date,
        memo: trimStr(memo, 500),
        reference: number,
        source: 'payment',
        lines: [
          { accountId: account.id, debit: amount, credit: 0, description: `Payment ${number} — ${customer.name}` },
          { accountId: ar.id, debit: 0, credit: amount, description: `Payment ${number} — ${customer.name}` },
        ],
      });
      const [info] = await conn.query(
        `INSERT INTO payments (payment_no, customer_id, date, method, reference, account_id, amount, journal_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [paymentNo, customer.id, input.date, method, reference, account.id, amount, entryId]
      );
      paymentId = Number(info.insertId);
      for (const a of allocations) {
        await conn.query(
          'INSERT INTO payment_applications (payment_id, invoice_id, amount) VALUES (?, ?, ?)',
          [paymentId, a.docId, a.amount]
        );
        await refreshInvoice(conn, a.docId);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getPayment(paymentId);
  }

  async function applyPayment(id, input = {}) {
    const conn = await db.getConnection();
    let paymentId;
    try {
      await conn.beginTransaction();
      const [[payment]] = await conn.query('SELECT * FROM payments WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!payment) throw new AppError(404, 'Payment not found');
      const [[appliedRow]] = await conn.query(
        'SELECT COALESCE(SUM(amount), 0) AS applied FROM payment_applications WHERE payment_id = ?',
        [payment.id]
      );
      const unapplied = Number(payment.amount) - Number(appliedRow.applied);
      if (unapplied <= 0) throw new AppError(409, 'This payment is fully applied');
      const allocations = readAllocations(input, 'invoiceId', 'invoice', { required: true });

      let total = 0;
      const pending = new Map();
      for (const a of allocations) {
        const invoice = await lockInvoiceForCustomer(conn, a.docId, payment.customer_id);
        const already = pending.get(a.docId) || 0;
        const remaining = Number(invoice.balance) - already;
        if (remaining < a.amount) {
          throw new AppError(400, `Invoice INV-${invoice.invoice_no} only has ${fmtCents(remaining)} remaining`);
        }
        pending.set(a.docId, already + a.amount);
        total += a.amount;
      }
      if (total > unapplied) {
        throw new AppError(400, `Applications exceed the unapplied payment amount (${fmtCents(unapplied)})`);
      }
      for (const a of allocations) {
        await conn.query(
          'INSERT INTO payment_applications (payment_id, invoice_id, amount) VALUES (?, ?, ?)',
          [payment.id, a.docId, a.amount]
        );
        await refreshInvoice(conn, a.docId);
      }
      paymentId = Number(payment.id);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getPayment(paymentId);
  }

  async function deletePayment(id) {
    const conn = await db.getConnection();
    let removed = null;
    try {
      await conn.beginTransaction();
      const [[payment]] = await conn.query('SELECT * FROM payments WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!payment) throw new AppError(404, 'Payment not found');
      const [apps] = await conn.query(
        'SELECT DISTINCT invoice_id FROM payment_applications WHERE payment_id = ?',
        [payment.id]
      );
      await conn.query('DELETE FROM payments WHERE id = ?', [payment.id]);
      for (const row of apps) await refreshInvoice(conn, Number(row.invoice_id));
      await conn.query('DELETE FROM journal_entries WHERE id = ?', [payment.journal_entry_id]);
      await conn.commit();
      removed = { entityId: payment.id, journalEntryId: payment.journal_entry_id };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    if (removed) {
      await deleteAttachmentsFor('payment', removed.entityId);
      await deleteAttachmentsFor('journal_entry', removed.journalEntryId);
    }
    return { deleted: true };
  }

  // ----------------------------------------------------- bill payments (SP3)
  const BILL_PAYMENT_SELECT = `
    SELECT p.*, v.name AS vendor_name, a.number AS account_number, a.name AS account_name,
      COALESCE((SELECT SUM(ba.amount) FROM bill_payment_applications ba WHERE ba.bill_payment_id = p.id), 0) AS applied
    FROM bill_payments p
    JOIN vendors v ON v.id = p.vendor_id
    JOIN accounts a ON a.id = p.account_id`;

  async function listBillPayments() {
    const rows = await all(`${BILL_PAYMENT_SELECT} ORDER BY p.date DESC, p.payment_no DESC`);
    return rows.map(toBillPayment);
  }

  async function getBillPayment(id) {
    const row = await one(`${BILL_PAYMENT_SELECT} WHERE p.id = ?`, [Number(id)]);
    if (!row) throw new AppError(404, 'Bill payment not found');
    const applications = (await all(
      `SELECT ba.id AS application_id, ba.amount,
              b.id AS bill_id, b.bill_no, b.date, b.due_date, b.total, b.balance
       FROM bill_payment_applications ba JOIN bills b ON b.id = ba.bill_id
       WHERE ba.bill_payment_id = ? ORDER BY b.date, b.bill_no`,
      [row.id]
    )).map((r) => ({
      applicationId: Number(r.application_id),
      billId: Number(r.bill_id),
      billNo: Number(r.bill_no),
      number: `BILL-${r.bill_no}`,
      date: r.date,
      dueDate: r.due_date,
      total: Number(r.total),
      balance: Number(r.balance),
      amount: Number(r.amount),
    }));
    const journalEntry = row.journal_entry_id ? await getEntry(row.journal_entry_id) : null;
    return { ...toBillPayment(row), applications, journalEntry };
  }

  async function createBillPayment(input = {}) {
    assertDate(input.date, 'date');
    const conn = await db.getConnection();
    let billPaymentId;
    try {
      await conn.beginTransaction();
      const vendor = await requireVendor(conn, input.vendorId);
      const method = normalizeMethod(input.method);
      const account = await requirePaymentAccount(conn, input.accountId);
      const allocations = readAllocations(input, 'billId', 'bill', { required: true });

      let amount = 0;
      const pending = new Map();
      for (const a of allocations) {
        const bill = await lockBillForVendor(conn, a.docId, vendor.id);
        const already = pending.get(a.docId) || 0;
        const remaining = Number(bill.balance) - already;
        if (remaining < a.amount) {
          throw new AppError(400, `Bill BILL-${bill.bill_no} only has ${fmtCents(remaining)} remaining`);
        }
        pending.set(a.docId, already + a.amount);
        amount += a.amount;
      }
      if (amount <= 0) throw new AppError(400, 'Payment amount must be greater than zero');

      const ap = await requireSystemAccount(conn, SYSTEM_ACCOUNT_NUMBERS.ap, 'Accounts Payable', 'liability');
      const paymentNo = await nextDocNo(conn, 'bill_payment');
      const number = `BP-${paymentNo}`;
      const reference = trimStr(input.reference, 120);
      const methodLabel = METHOD_LABELS.get(method) || method;
      const memo = `Payment to ${vendor.name} — ${methodLabel}${reference ? ` · ${reference}` : ''}`;
      const { entryId } = await postTransactionEntry(conn, {
        date: input.date,
        memo: trimStr(memo, 500),
        reference: number,
        source: 'bill_payment',
        lines: [
          { accountId: ap.id, debit: amount, credit: 0, description: `Bill payment ${number} — ${vendor.name}` },
          { accountId: account.id, debit: 0, credit: amount, description: `Bill payment ${number} — ${vendor.name}` },
        ],
      });
      const [info] = await conn.query(
        `INSERT INTO bill_payments (payment_no, vendor_id, date, method, reference, account_id, amount, journal_entry_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [paymentNo, vendor.id, input.date, method, reference, account.id, amount, entryId]
      );
      billPaymentId = Number(info.insertId);
      for (const a of allocations) {
        await conn.query(
          'INSERT INTO bill_payment_applications (bill_payment_id, bill_id, amount) VALUES (?, ?, ?)',
          [billPaymentId, a.docId, a.amount]
        );
        await refreshBill(conn, a.docId);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    return getBillPayment(billPaymentId);
  }

  async function deleteBillPayment(id) {
    const conn = await db.getConnection();
    let removed = null;
    try {
      await conn.beginTransaction();
      const [[payment]] = await conn.query('SELECT * FROM bill_payments WHERE id = ? FOR UPDATE', [Number(id)]);
      if (!payment) throw new AppError(404, 'Bill payment not found');
      const [apps] = await conn.query(
        'SELECT DISTINCT bill_id FROM bill_payment_applications WHERE bill_payment_id = ?',
        [payment.id]
      );
      await conn.query('DELETE FROM bill_payments WHERE id = ?', [payment.id]);
      for (const row of apps) await refreshBill(conn, Number(row.bill_id));
      await conn.query('DELETE FROM journal_entries WHERE id = ?', [payment.journal_entry_id]);
      await conn.commit();
      removed = { entityId: payment.id, journalEntryId: payment.journal_entry_id };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    if (removed) {
      await deleteAttachmentsFor('bill_payment', removed.entityId);
      await deleteAttachmentsFor('journal_entry', removed.journalEntryId);
    }
    return { deleted: true };
  }

  // ----------------------------------------------------------- reports (SP4)
  const AGING_BUCKETS = [
    { key: 'current', label: 'Current' },
    { key: 'd1_30', label: '1–30 days' },
    { key: 'd31_60', label: '31–60 days' },
    { key: 'd61_90', label: '61–90 days' },
    { key: 'd90_plus', label: '90+ days' },
  ];

  function reportAsOf(value) {
    if (value === undefined || value === null || value === '') return todayIso();
    assertDate(value, 'asOf');
    return value;
  }

  async function reportRange(from, to) {
    const hasFrom = !(from === undefined || from === null || from === '');
    const hasTo = !(to === undefined || to === null || to === '');
    if (hasFrom) assertDate(from, 'from');
    if (hasTo) assertDate(to, 'to');
    if (hasFrom && hasTo && from > to) {
      throw new AppError(400, '"from" date must not be after "to" date');
    }
    let start = hasFrom ? from : null;
    let end = hasTo ? to : null;
    if (!start) {
      const company = await getCompany();
      const ref = end || todayIso();
      const year = Number(ref.slice(0, 4));
      const month = Number(ref.slice(5, 7));
      const startYear = month >= company.fiscalYearStartMonth ? year : year - 1;
      start = `${startYear}-${String(company.fiscalYearStartMonth).padStart(2, '0')}-01`;
    }
    if (!end) end = todayIso();
    if (start > end) throw new AppError(400, '"from" date must not be after "to" date');
    return { from: start, to: end };
  }

  function agingDaysPastDue(dueDate, asOf) {
    return Math.round(
      (Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${dueDate}T00:00:00Z`)) / 86400000
    );
  }

  function agingBucketFor(days) {
    if (days <= 0) return 'current';
    if (days <= 30) return 'd1_30';
    if (days <= 60) return 'd31_60';
    if (days <= 90) return 'd61_90';
    return 'd90_plus';
  }

  function agingReport(asOf, rows, opts) {
    const groups = new Map();
    const totals = { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0 };
    for (const r of rows) {
      const groupId = Number(r[opts.idField]);
      let group = groups.get(groupId);
      if (!group) {
        group = {
          id: groupId,
          name: r[opts.nameField],
          current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0,
          [opts.docsKey]: [],
        };
        groups.set(groupId, group);
      }
      const amount = Number(r.balance);
      const days = agingDaysPastDue(r.due_date, asOf);
      const bucket = agingBucketFor(days);
      group[bucket] += amount;
      group.total += amount;
      totals[bucket] += amount;
      totals.total += amount;
      group[opts.docsKey].push({
        id: Number(r.id),
        number: `${opts.docPrefix}${r[opts.docNoField]}`,
        date: r.date,
        dueDate: r.due_date,
        balance: amount,
        daysPastDue: Math.max(0, days),
        bucket,
      });
    }
    return { asOf, [opts.key]: [...groups.values()], totals, buckets: AGING_BUCKETS };
  }

  async function profitAndLoss(input = {}) {
    const { from, to } = await reportRange(input.from, input.to);
    const rows = await all(
      `SELECT a.id, a.number, a.name, a.type, a.subtype, a.is_active,
              COALESCE(SUM(l.debit), 0) AS debits, COALESCE(SUM(l.credit), 0) AS credits
       FROM accounts a
       JOIN journal_lines l ON l.account_id = a.id
       JOIN journal_entries e ON e.id = l.entry_id
       WHERE a.type IN ('income', 'expense') AND e.date >= ? AND e.date <= ?
       GROUP BY a.id, a.number, a.name, a.type, a.subtype, a.is_active
       ORDER BY CAST(a.number AS UNSIGNED), a.number`,
      [from, to]
    );

    const income = [];
    const cogs = [];
    const expenses = [];
    let totalIncome = 0;
    let totalCogs = 0;
    let totalExpenses = 0;
    for (const r of rows) {
      const amount = signedBalance(r.type, Number(r.debits), Number(r.credits));
      if (amount === 0) continue;
      const row = {
        accountId: Number(r.id),
        number: r.number,
        name: r.name,
        amount,
        isActive: !!r.is_active,
      };
      if (r.type === 'income') {
        income.push(row);
        totalIncome += amount;
      } else if (r.subtype === 'cogs') {
        cogs.push(row);
        totalCogs += amount;
      } else {
        expenses.push(row);
        totalExpenses += amount;
      }
    }
    const grossProfit = totalIncome - totalCogs;
    const netIncome = grossProfit - totalExpenses;
    return {
      from,
      to,
      income,
      cogs,
      expenses,
      totals: {
        income: totalIncome,
        cogs: totalCogs,
        grossProfit,
        expenses: totalExpenses,
        netIncome,
      },
    };
  }

  async function balanceSheet(input = {}) {
    const asOf = reportAsOf(input.asOf);
    const rows = await all(
      `SELECT a.id, a.number, a.name, a.type, a.subtype, a.is_active,
              COALESCE(SUM(l.debit), 0) AS debits, COALESCE(SUM(l.credit), 0) AS credits
       FROM accounts a
       JOIN journal_lines l ON l.account_id = a.id
       JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.date <= ?
       GROUP BY a.id, a.number, a.name, a.type, a.subtype, a.is_active
       ORDER BY CAST(a.number AS UNSIGNED), a.number`,
      [asOf]
    );

    const assets = [];
    const liabilities = [];
    const equity = [];
    let totalAssets = 0;
    let totalLiabilities = 0;
    let totalEquity = 0;
    let income = 0;
    let expenses = 0;
    for (const r of rows) {
      const debit = Number(r.debits);
      const credit = Number(r.credits);
      if (r.type === 'income') { income += credit - debit; continue; }
      if (r.type === 'expense') { expenses += debit - credit; continue; }
      const amount = signedBalance(r.type, debit, credit);
      if (amount === 0) continue;
      const row = {
        accountId: Number(r.id),
        number: r.number,
        name: r.name,
        amount,
        isActive: !!r.is_active,
      };
      if (r.type === 'asset') { assets.push(row); totalAssets += amount; }
      else if (r.type === 'liability') { liabilities.push(row); totalLiabilities += amount; }
      else if (r.type === 'equity') { equity.push(row); totalEquity += amount; }
    }
    const netIncome = income - expenses;
    const equityWithEarnings = totalEquity + netIncome;
    const liabilitiesAndEquity = totalLiabilities + equityWithEarnings;
    return {
      asOf,
      assets,
      liabilities,
      equity,
      netIncome,
      totals: {
        assets: totalAssets,
        liabilities: totalLiabilities,
        equity: totalEquity,
        netIncome,
        equityWithEarnings,
        liabilitiesAndEquity,
      },
      balanced: totalAssets === liabilitiesAndEquity,
    };
  }

  async function arAging(input = {}) {
    const asOf = reportAsOf(input.asOf);
    const rows = await all(
      `SELECT i.id, i.invoice_no, i.date, i.due_date, i.balance, i.customer_id,
              c.name AS customer_name
       FROM invoices i JOIN customers c ON c.id = i.customer_id
       WHERE i.balance > 0 AND i.date <= ?
       ORDER BY c.name, i.due_date, i.invoice_no`,
      [asOf]
    );
    return agingReport(asOf, rows, {
      key: 'customers',
      docsKey: 'invoices',
      idField: 'customer_id',
      nameField: 'customer_name',
      docNoField: 'invoice_no',
      docPrefix: 'INV-',
    });
  }

  async function apAging(input = {}) {
    const asOf = reportAsOf(input.asOf);
    const rows = await all(
      `SELECT b.id, b.bill_no, b.date, b.due_date, b.balance, b.vendor_id,
              v.name AS vendor_name
       FROM bills b JOIN vendors v ON v.id = b.vendor_id
       WHERE b.balance > 0 AND b.date <= ?
       ORDER BY v.name, b.due_date, b.bill_no`,
      [asOf]
    );
    return agingReport(asOf, rows, {
      key: 'vendors',
      docsKey: 'bills',
      idField: 'vendor_id',
      nameField: 'vendor_name',
      docNoField: 'bill_no',
      docPrefix: 'BILL-',
    });
  }

  async function cashFlow(input = {}) {
    const { from, to } = await reportRange(input.from, input.to);
    const cashCondition = "a.type = 'asset' AND a.subtype = 'bank'";

    const opening = await one(
      `SELECT COALESCE(SUM(l.debit), 0) AS debits, COALESCE(SUM(l.credit), 0) AS credits
       FROM journal_lines l
       JOIN journal_entries e ON e.id = l.entry_id
       JOIN accounts a ON a.id = l.account_id
       WHERE ${cashCondition} AND e.date < ?`,
      [from]
    );
    const closing = await one(
      `SELECT COALESCE(SUM(l.debit), 0) AS debits, COALESCE(SUM(l.credit), 0) AS credits
       FROM journal_lines l
       JOIN journal_entries e ON e.id = l.entry_id
       JOIN accounts a ON a.id = l.account_id
       WHERE ${cashCondition} AND e.date <= ?`,
      [to]
    );
    const beginningCash = Number(opening.debits) - Number(opening.credits);
    const endingCash = Number(closing.debits) - Number(closing.credits);

    const rows = await all(
      `SELECT e.source,
              COALESCE(SUM(l.debit), 0) AS inflow,
              COALESCE(SUM(l.credit), 0) AS outflow
       FROM journal_lines l
       JOIN journal_entries e ON e.id = l.entry_id
       JOIN accounts a ON a.id = l.account_id
       WHERE ${cashCondition} AND e.date >= ? AND e.date <= ?
       GROUP BY e.source
       ORDER BY FIELD(e.source, 'payment', 'invoice', 'credit_memo', 'bill_payment', 'bill', 'manual')`,
      [from, to]
    );
    const labels = {
      payment: 'Customer receipts',
      invoice: 'Invoices & cash sales',
      credit_memo: 'Credit memo refunds',
      bill_payment: 'Vendor bill payments',
      bill: 'Bills paid directly',
      manual: 'Manual journal entries',
    };
    let inflow = 0;
    let outflow = 0;
    const categories = rows.map((r) => {
      const inCents = Number(r.inflow);
      const outCents = Number(r.outflow);
      inflow += inCents;
      outflow += outCents;
      return {
        source: r.source,
        label: labels[r.source] || r.source,
        inflow: inCents,
        outflow: outCents,
        net: inCents - outCents,
      };
    });
    return {
      from,
      to,
      beginningCash,
      endingCash,
      netChange: endingCash - beginningCash,
      categories,
      totals: { inflow, outflow, net: inflow - outflow },
    };
  }

  // CSV export helpers
  function csvLine(cells) {
    return cells.map((v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(',');
  }

  function csvText(rows) {
    return rows.map(csvLine).join('\r\n') + '\r\n';
  }

  const csvMoney = (cents) => (Number(cents) / 100).toFixed(2);

  async function profitAndLossCsv(input = {}) {
    const r = await profitAndLoss(input);
    const rows = [
      ['Section', 'Number', 'Account', 'Amount'],
      ['Period', '', 'From', r.from],
      ['Period', '', 'To', r.to],
      ['Income', '', '', ''],
      ...r.income.map((x) => ['Income', x.number, x.name, csvMoney(x.amount)]),
      ['Total income', '', '', csvMoney(r.totals.income)],
      ['Cost of goods sold', '', '', ''],
      ...r.cogs.map((x) => ['Cost of goods sold', x.number, x.name, csvMoney(x.amount)]),
      ['Total cost of goods sold', '', '', csvMoney(r.totals.cogs)],
      ['Gross profit', '', '', csvMoney(r.totals.grossProfit)],
      ['Expenses', '', '', ''],
      ...r.expenses.map((x) => ['Expense', x.number, x.name, csvMoney(x.amount)]),
      ['Total expenses', '', '', csvMoney(r.totals.expenses)],
      ['Net income', '', '', csvMoney(r.totals.netIncome)],
    ];
    return { csv: csvText(rows), filename: `profit-and-loss_${r.from}_${r.to}.csv` };
  }

  async function balanceSheetCsv(input = {}) {
    const r = await balanceSheet(input);
    const rows = [
      ['Section', 'Number', 'Account', 'Amount'],
      ['As of', '', r.asOf, ''],
      ['Assets', '', '', ''],
      ...r.assets.map((x) => ['Asset', x.number, x.name, csvMoney(x.amount)]),
      ['Total assets', '', '', csvMoney(r.totals.assets)],
      ['Liabilities', '', '', ''],
      ...r.liabilities.map((x) => ['Liability', x.number, x.name, csvMoney(x.amount)]),
      ['Total liabilities', '', '', csvMoney(r.totals.liabilities)],
      ['Equity', '', '', ''],
      ...r.equity.map((x) => ['Equity', x.number, x.name, csvMoney(x.amount)]),
      ['Total equity', '', '', csvMoney(r.totals.equity)],
      ['Current earnings', '', '', csvMoney(r.totals.netIncome)],
      ['Total equity incl. current earnings', '', '', csvMoney(r.totals.equityWithEarnings)],
      ['Total liabilities & equity', '', '', csvMoney(r.totals.liabilitiesAndEquity)],
      ['Balanced', '', '', r.balanced ? 'Yes' : 'No'],
    ];
    return { csv: csvText(rows), filename: `balance-sheet_${r.asOf}.csv` };
  }

  function agingCsv(r, opts) {
    const header = [opts.nameLabel, ...AGING_BUCKETS.map((b) => b.label), 'Total'];
    const rows = [
      ['As of', r.asOf, '', '', '', '', ''],
      header,
      ...r[opts.key].map((g) => [
        g.name,
        csvMoney(g.current),
        csvMoney(g.d1_30),
        csvMoney(g.d31_60),
        csvMoney(g.d61_90),
        csvMoney(g.d90_plus),
        csvMoney(g.total),
      ]),
      ['Total', csvMoney(r.totals.current), csvMoney(r.totals.d1_30), csvMoney(r.totals.d31_60),
        csvMoney(r.totals.d61_90), csvMoney(r.totals.d90_plus), csvMoney(r.totals.total)],
    ];
    return { csv: csvText(rows), filename: `${opts.filename}_${r.asOf}.csv` };
  }

  async function arAgingCsv(input = {}) {
    return agingCsv(await arAging(input), { key: 'customers', nameLabel: 'Customer', filename: 'ar-aging' });
  }

  async function apAgingCsv(input = {}) {
    return agingCsv(await apAging(input), { key: 'vendors', nameLabel: 'Vendor', filename: 'ap-aging' });
  }

  async function cashFlowCsv(input = {}) {
    const r = await cashFlow(input);
    const rows = [
      ['Category', 'Inflow', 'Outflow', 'Net'],
      ...r.categories.map((c) => [c.label, csvMoney(c.inflow), csvMoney(c.outflow), csvMoney(c.net)]),
      ['Total', csvMoney(r.totals.inflow), csvMoney(r.totals.outflow), csvMoney(r.totals.net)],
      ['Beginning cash', '', '', csvMoney(r.beginningCash)],
      ['Net change', '', '', csvMoney(r.netChange)],
      ['Ending cash', '', '', csvMoney(r.endingCash)],
    ];
    return { csv: csvText(rows), filename: `cash-flow_${r.from}_${r.to}.csv` };
  }

  async function trialBalanceCsv(input = {}) {
    const r = await trialBalance(reportAsOf(input.asOf));
    const rows = [
      ['Number', 'Account', 'Type', 'Debit', 'Credit'],
      ...r.rows
        .filter((x) => x.debit !== 0 || x.credit !== 0)
        .map((x) => [x.number, x.name, x.type, x.debit ? csvMoney(x.debit) : '', x.credit ? csvMoney(x.credit) : '']),
      ['Total', '', '', csvMoney(r.totals.debit), csvMoney(r.totals.credit)],
    ];
    return { csv: csvText(rows), filename: `trial-balance_${r.asOf}.csv` };
  }

  async function generalLedgerCsv(accountId, from, to) {
    const r = await generalLedger(accountId, from, to);
    const rows = [['Date', 'Entry', 'Memo', 'Reference', 'Description', 'Debit', 'Credit', 'Balance']];
    if (r.opening !== 0) {
      rows.push(['', '', 'Opening balance', '', '', '', '', csvMoney(r.opening)]);
    }
    for (const l of r.lines) {
      rows.push([
        l.date, `#${l.entryNo}`, l.memo, l.reference, l.description,
        l.debit ? csvMoney(l.debit) : '', l.credit ? csvMoney(l.credit) : '', csvMoney(l.balance),
      ]);
    }
    rows.push(['', '', 'Closing balance', '', '', '', '', csvMoney(r.closing)]);
    const period = `${r.from || 'all'}_${r.to || 'all'}`;
    return { csv: csvText(rows), filename: `general-ledger_${r.account.number}_${period}.csv` };
  }

  // -------------------------------------------------------------- dashboard
  async function dashboard() {
    const rows = await all(
      `SELECT a.type, a.subtype, SUM(l.debit) AS debits, SUM(l.credit) AS credits
       FROM journal_lines l JOIN accounts a ON a.id = l.account_id
       GROUP BY a.type, a.subtype`
    );

    let assets = 0, liabilities = 0, equity = 0, income = 0, expenses = 0, cash = 0;
    for (const r of rows) {
      const signed = signedBalance(r.type, Number(r.debits), Number(r.credits));
      if (r.type === 'asset') {
        assets += signed;
        if (r.subtype === 'bank') cash += signed;
      } else if (r.type === 'liability') liabilities += signed;
      else if (r.type === 'equity') equity += signed;
      else if (r.type === 'income') income += signed;
      else if (r.type === 'expense') expenses += signed;
    }
    const netIncome = income - expenses;
    const right = liabilities + equity + netIncome;

    const counts = {
      accounts: Number((await one('SELECT COUNT(*) AS n FROM accounts')).n),
      activeAccounts: Number((await one('SELECT COUNT(*) AS n FROM accounts WHERE is_active = 1')).n),
      entries: Number((await one('SELECT COUNT(*) AS n FROM journal_entries')).n),
    };

    return {
      totals: { assets, liabilities, equity, income, expenses, netIncome, cash },
      equation: { left: assets, right, balanced: assets === right },
      counts,
      recent: await listEntries({ limit: 5 }),
    };
  }

  // ------------------------------------------------------ QuickBooks import (SP5)
  const IMPORT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const MAX_IMPORT_FILE_CHARS = 5_000_000;
  const MAX_IMPORT_PRICE_CENTS = 500_000_000; // $5,000,000.00 (matches list validation)
  const MAX_IMPORT_AMOUNT_CENTS = 1_000_000_000_000; // $10,000,000,000.00 for journal lines
  const IMPORT_SECTION_LABELS = {
    terms: 'Payment terms',
    accounts: 'Chart of accounts',
    customers: 'Customers',
    vendors: 'Vendors',
    items: 'Products & services',
    journal: 'Journal entries',
  };
  const IMPORT_KIND_ORDER = ['terms', 'accounts', 'customers', 'vendors', 'items', 'journal'];
  const PREVIEW_ROW_LIMIT = 200;

  function lowerKey(value) {
    return String(value ?? '').trim().toLowerCase();
  }

  function journalDedupeKey({ reference, date, memo, total }) {
    const ref = lowerKey(reference);
    if (ref) return `ref|${ref}|${date}`;
    return `auto|${date}|${lowerKey(memo)}|${Number(total) || 0}`;
  }

  async function loadImportContext() {
    const [accountRows, termRows, taxRows, customerRows, vendorRows, itemRows, entryRows] = await Promise.all([
      all('SELECT * FROM accounts ORDER BY id'),
      all('SELECT * FROM payment_terms ORDER BY id'),
      all('SELECT * FROM tax_codes ORDER BY id'),
      all('SELECT name FROM customers'),
      all('SELECT name FROM vendors'),
      all('SELECT name FROM items'),
      all(`SELECT e.id, e.date, e.memo, e.reference,
             COALESCE((SELECT SUM(l.debit) FROM journal_lines l WHERE l.entry_id = e.id), 0) AS total
           FROM journal_entries e`),
    ]);
    return {
      accounts: accountRows.map((a) => ({
        id: Number(a.id),
        number: a.number,
        name: a.name,
        type: a.type,
        subtype: a.subtype,
        description: a.description,
        isActive: !!Number(a.is_active),
        planned: false,
      })),
      terms: termRows.map((t) => ({
        id: Number(t.id), name: t.name, dueDays: Number(t.due_days), isActive: !!Number(t.is_active),
      })),
      taxCodes: taxRows.map((t) => ({
        id: Number(t.id), name: t.name, rateBps: Number(t.rate_bps), isActive: !!Number(t.is_active),
      })),
      customerNames: new Set(customerRows.map((r) => lowerKey(r.name))),
      vendorNames: new Set(vendorRows.map((r) => lowerKey(r.name))),
      itemNames: new Set(itemRows.map((r) => lowerKey(r.name))),
      journalKeys: new Set(entryRows.map((e) => journalDedupeKey({
        reference: e.reference, date: e.date, memo: e.memo, total: Number(e.total),
      }))),
    };
  }

  function importCreate(line, label, messages, data) {
    return { line, status: 'create', label: label || '', messages: messages || [], data };
  }

  function importSkip(line, label, messages) {
    return { line, status: 'skip', label: label || '', messages: messages || [], data: null };
  }

  function importError(line, label, messages) {
    return { line, status: 'error', label: label || '', messages: messages || [], data: null };
  }

  function pickCsv(row, mapping, key) {
    const header = mapping?.[key];
    if (!header) return '';
    const value = row.values?.[header];
    return value === null || value === undefined ? '' : String(value).trim();
  }

  function pickIif(values, ...keys) {
    if (!values) return '';
    for (const key of keys) {
      const value = values[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
    }
    return '';
  }

  function joinIifAddress(values, prefix) {
    const parts = [];
    for (let i = 1; i <= 5; i++) {
      const value = values?.[`${prefix}${i}`];
      if (value !== undefined && String(value).trim() !== '') parts.push(String(value).trim());
    }
    return parts.join(', ');
  }

  function resolveImportDefaults(raw, ctx) {
    const out = { terms: null, incomeAccount: null, expenseAccount: null, taxCode: null };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    if (raw.terms !== undefined && raw.terms !== null && String(raw.terms).trim() !== '') {
      const s = String(raw.terms).trim();
      const term = ctx.terms.find((t) => lowerKey(t.name) === lowerKey(s))
        || ctx.terms.find((t) => t.id === Number(s));
      if (!term) throw new AppError(400, `Default payment terms "${s}" were not found`);
      out.terms = term;
    }
    if (raw.incomeAccount !== undefined && raw.incomeAccount !== null && String(raw.incomeAccount).trim() !== '') {
      const s = String(raw.incomeAccount).trim();
      const acc = ctx.accounts.find((a) => a.number === s)
        || ctx.accounts.find((a) => lowerKey(a.name) === lowerKey(s))
        || ctx.accounts.find((a) => a.id === Number(s));
      if (!acc) throw new AppError(400, `Default income account "${s}" was not found`);
      if (acc.type !== 'income') {
        throw new AppError(400, `Default income account ${acc.number} ${acc.name} is not an income account`);
      }
      out.incomeAccount = acc;
    }
    if (raw.expenseAccount !== undefined && raw.expenseAccount !== null && String(raw.expenseAccount).trim() !== '') {
      const s = String(raw.expenseAccount).trim();
      const acc = ctx.accounts.find((a) => a.number === s)
        || ctx.accounts.find((a) => lowerKey(a.name) === lowerKey(s))
        || ctx.accounts.find((a) => a.id === Number(s));
      if (!acc) throw new AppError(400, `Default expense account "${s}" was not found`);
      if (acc.type !== 'expense' && acc.type !== 'asset') {
        throw new AppError(400, `Default expense account ${acc.number} ${acc.name} must be an expense or asset account`);
      }
      out.expenseAccount = acc;
    }
    if (raw.taxCode !== undefined && raw.taxCode !== null && String(raw.taxCode).trim() !== '') {
      const s = String(raw.taxCode).trim();
      const tax = ctx.taxCodes.find((t) => lowerKey(t.name) === lowerKey(s))
        || ctx.taxCodes.find((t) => t.id === Number(s));
      if (!tax) throw new AppError(400, `Default tax code "${s}" was not found`);
      out.taxCode = tax;
    }
    return out;
  }

  function findAccountInIndex(index, ref) {
    const s = String(ref ?? '').trim();
    if (!s) return null;
    return index.byNumber.get(s) || index.byName.get(lowerKey(s)) || null;
  }

  function suggestAccountNumber(type, subtype, usedNumbers) {
    const base = type === 'asset' ? 1000
      : type === 'liability' ? 2000
        : type === 'equity' ? 3000
          : type === 'income' ? 4000
            : (subtype === 'cogs' ? 5000 : 6000);
    for (let n = base + 10; n <= base + 990; n += 10) {
      if (!usedNumbers.has(String(n))) return String(n);
    }
    for (let n = base + 1; n <= base + 999; n++) {
      if (!usedNumbers.has(String(n))) return String(n);
    }
    return String(base + 991);
  }

  function mergeCsvMapping(kind, headers, inputMapping) {
    const mapping = autoMapFields(kind, headers);
    if (!inputMapping || typeof inputMapping !== 'object' || Array.isArray(inputMapping)) return mapping;
    const fields = importFieldsFor(kind);
    for (const field of fields) {
      if (!(field.key in inputMapping)) continue;
      const chosen = inputMapping[field.key];
      if (chosen === null || chosen === undefined || chosen === '') {
        delete mapping[field.key];
        continue;
      }
      const header = String(chosen);
      if (!headers.includes(header)) {
        throw new AppError(400, `Mapped column "${header}" for ${field.label} was not found in the CSV header`);
      }
      mapping[field.key] = header;
    }
    return mapping;
  }

  async function buildImportPlan(input = {}) {
    const format = lowerKey(input.format);
    if (format !== 'iif' && format !== 'csv') throw new AppError(400, 'format must be "iif" or "csv"');
    const content = typeof input.content === 'string' ? input.content : '';
    if (!content.trim()) throw new AppError(400, 'Choose a file or paste its contents to import');
    if (content.length > MAX_IMPORT_FILE_CHARS) throw new AppError(400, 'Import file is too large (5 MB maximum)');

    const filename = trimStr(input.filename, 255);
    const ctx = await loadImportContext();
    const defaults = resolveImportDefaults(input.defaults, ctx);

    let rawSections;
    let warnings = [];
    let headers = [];
    let mapping = null;
    let detected = null;

    if (format === 'iif') {
      const parsed = parseIif(content);
      rawSections = parsed.sections;
      warnings = parsed.warnings;
      if (!rawSections.length) {
        throw new AppError(400, 'No importable QuickBooks sections were found. Supported IIF records: TERMS, ACCNT, CUST, VEND, ITEM and TRNS/SPL journal transactions.');
      }
    } else {
      const parsed = parseCsv(content);
      headers = parsed.headers;
      warnings = parsed.warnings;
      if (!headers.length) throw new AppError(400, 'The CSV file is empty');
      let kind = lowerKey(input.kind);
      if (!kind || kind === 'auto') kind = detectCsvKind(headers) || '';
      if (!IMPORT_FIELDS[kind]) {
        throw new AppError(400, `Could not tell what this CSV contains. Choose a data type and preview again. Detected columns: ${headers.join(', ')}`);
      }
      mapping = mergeCsvMapping(kind, headers, input.mapping);
      detected = { kind, mapping };
      rawSections = [{ kind, headers, format: 'csv', mapping, rows: parsed.rows }];
    }

    rawSections.sort((a, b) => IMPORT_KIND_ORDER.indexOf(a.kind) - IMPORT_KIND_ORDER.indexOf(b.kind));

    const env = {
      accountIndex: {
        byNumber: new Map(ctx.accounts.map((a) => [a.number, a])),
        byName: new Map(ctx.accounts.map((a) => [lowerKey(a.name), a])),
      },
      termIndex: new Map(ctx.terms.map((t) => [lowerKey(t.name), t])),
      taxIndex: new Map(ctx.taxCodes.map((t) => [lowerKey(t.name), t])),
      defaults,
      seen: {
        terms: new Set(ctx.terms.map((t) => lowerKey(t.name))),
        accountNumbers: new Set(ctx.accounts.map((a) => a.number)),
        accountNames: new Set(ctx.accounts.map((a) => lowerKey(a.name))),
        customers: new Set(ctx.customerNames),
        vendors: new Set(ctx.vendorNames),
        items: new Set(ctx.itemNames),
        journals: new Set(ctx.journalKeys),
      },
    };

    const sections = [];
    for (const raw of rawSections) {
      const rows = planImportSection(raw, env, defaults);
      const counts = { create: 0, skip: 0, error: 0 };
      for (const r of rows) counts[r.status]++;
      sections.push({
        kind: raw.kind,
        label: IMPORT_SECTION_LABELS[raw.kind] || raw.kind,
        headers: raw.headers || [],
        counts,
        rows,
      });
    }

    const summary = { create: 0, skip: 0, error: 0, total: 0 };
    for (const s of sections) {
      summary.create += s.counts.create;
      summary.skip += s.counts.skip;
      summary.error += s.counts.error;
      summary.total += s.rows.length;
    }
    return { format, filename, headers, mapping, detected, sections, summary, warnings };
  }

  function planImportSection(raw, env, defaults) {
    switch (raw.kind) {
      case 'terms': return planTermRows(raw, env);
      case 'accounts': return planAccountRows(raw, env);
      case 'customers': return planCustomerRows(raw, env, defaults);
      case 'vendors': return planVendorRows(raw, env, defaults);
      case 'items': return planItemRows(raw, env, defaults);
      case 'journal': return raw.format === 'csv' ? planCsvJournalRows(raw, env) : planIifJournalRows(raw, env);
      default: return [];
    }
  }

  function planTermRows(raw, env) {
    return raw.rows.map((row) => {
      const line = row.line;
      const name = trimStr(pickIif(row.values, 'NAME'), 80);
      if (!name) return importError(line, '', ['Term name is required']);
      const key = lowerKey(name);
      const daysRaw = pickIif(row.values, 'DUEDAYS');
      const dueDays = daysRaw === '' ? 0 : Number(daysRaw);
      if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) {
        return importError(line, name, ['Due days must be a whole number between 0 and 365']);
      }
      if (env.seen.terms.has(key)) {
        return importSkip(line, name, ['A payment term with this name already exists']);
      }
      env.seen.terms.add(key);
      const term = { id: null, name, dueDays, isActive: true, planned: true };
      env.termIndex.set(key, term);
      return importCreate(line, name, [], { name, dueDays });
    });
  }

  function planAccountRows(raw, env) {
    const isCsv = raw.format === 'csv';
    return raw.rows.map((row) => {
      const line = row.line;
      const get = (key, ...iifKeys) => (isCsv ? pickCsv(row, raw.mapping, key) : pickIif(row.values, ...iifKeys));
      const name = trimStr(get('name', 'NAME'), 120);
      if (!name) return importError(line, '', ['Account name is required']);
      const typeRaw = get('type', 'ACCNTTYPE');
      const subtypeRaw = get('subtype', 'ACCTSUBTYPE', 'DETAILTYPE');
      if (!typeRaw && !subtypeRaw) return importError(line, name, ['Account type is required']);
      const parsed = mapAccountType(typeRaw, subtypeRaw);
      if (!parsed) return importError(line, name, [`Unknown account type: ${typeRaw || subtypeRaw}`]);
      const typeInfo = TYPE_MAP.get(parsed.type);
      if (!parsed.subtype || !typeInfo?.subtypes.some((s) => s.value === parsed.subtype)) {
        return importError(line, name, [`Invalid detail type "${parsed.subtype}" for ${parsed.type} accounts`]);
      }
      const rawNumber = trimStr(get('number', 'ACCNUM', 'ACCTNUM'), 20);
      const number = rawNumber || suggestAccountNumber(parsed.type, parsed.subtype, env.seen.accountNumbers);
      if (env.seen.accountNumbers.has(number)) {
        return importSkip(line, `${number} · ${name}`, [`Account number ${number} already exists`]);
      }
      if (env.seen.accountNames.has(lowerKey(name))) {
        return importSkip(line, name, ['An account with this name already exists']);
      }
      env.seen.accountNumbers.add(number);
      env.seen.accountNames.add(lowerKey(name));
      const active = parseBool(get('isActive', 'ACTIVE'));
      const account = {
        id: null,
        number,
        name,
        type: parsed.type,
        subtype: parsed.subtype,
        description: trimStr(get('description', 'DESC'), 500),
        isActive: active === null ? true : active,
        planned: true,
      };
      env.accountIndex.byNumber.set(number, account);
      env.accountIndex.byName.set(lowerKey(name), account);
      const messages = [];
      if (!rawNumber) messages.push(`Account number ${number} was assigned automatically`);
      if (parsed.warning) messages.push(parsed.warning);
      return importCreate(line, `${number} · ${name}`, messages, account);
    });
  }

  function planCustomerRows(raw, env, defaults) {
    const isCsv = raw.format === 'csv';
    return raw.rows.map((row) => {
      const line = row.line;
      const get = (key, ...iifKeys) => (isCsv ? pickCsv(row, raw.mapping, key) : pickIif(row.values, ...iifKeys));
      const name = trimStr(get('name', 'NAME'), 160);
      if (!name) return importError(line, '', ['Customer name is required']);
      if (env.seen.customers.has(lowerKey(name))) {
        return importSkip(line, name, ['A customer with this name already exists']);
      }
      const email = trimStr(get('email', 'EMAIL'), 160);
      if (email && !IMPORT_EMAIL_RE.test(email)) return importError(line, name, ['Email address looks invalid']);
      const termsRaw = trimStr(get('terms', 'TERMS'), 80);
      const messages = [];
      let terms = null;
      if (termsRaw) {
        terms = env.termIndex.get(lowerKey(termsRaw)) || null;
        if (!terms) messages.push(`Payment terms "${termsRaw}" were not found; imported without terms`);
      } else if (defaults.terms) {
        terms = env.termIndex.get(lowerKey(defaults.terms.name)) || defaults.terms;
      }
      const billingAddress = isCsv
        ? trimStr(get('billingAddress'), 500)
        : trimStr(joinIifAddress(row.values, 'BILLADDR'), 500);
      const shippingAddress = isCsv
        ? trimStr(get('shippingAddress'), 500)
        : trimStr(joinIifAddress(row.values, 'SHIPADDR'), 500);
      const active = parseBool(get('isActive', 'ACTIVE'));
      const data = {
        name,
        companyName: trimStr(get('companyName', 'COMPANYNAME'), 160),
        email,
        phone: trimStr(get('phone', 'PHONE1', 'PHONE'), 60),
        billingAddress,
        shippingAddress,
        termsName: terms ? terms.name : null,
        notes: trimStr(get('notes', 'NOTE'), 1000),
        isActive: active === null ? true : active,
      };
      env.seen.customers.add(lowerKey(name));
      return importCreate(line, name, messages, data);
    });
  }

  function planVendorRows(raw, env, defaults) {
    const isCsv = raw.format === 'csv';
    return raw.rows.map((row) => {
      const line = row.line;
      const get = (key, ...iifKeys) => (isCsv ? pickCsv(row, raw.mapping, key) : pickIif(row.values, ...iifKeys));
      const name = trimStr(get('name', 'NAME'), 160);
      if (!name) return importError(line, '', ['Vendor name is required']);
      if (env.seen.vendors.has(lowerKey(name))) {
        return importSkip(line, name, ['A vendor with this name already exists']);
      }
      const email = trimStr(get('email', 'EMAIL'), 160);
      if (email && !IMPORT_EMAIL_RE.test(email)) return importError(line, name, ['Email address looks invalid']);
      const termsRaw = trimStr(get('terms', 'TERMS'), 80);
      const messages = [];
      let terms = null;
      if (termsRaw) {
        terms = env.termIndex.get(lowerKey(termsRaw)) || null;
        if (!terms) messages.push(`Payment terms "${termsRaw}" were not found; imported without terms`);
      } else if (defaults.terms) {
        terms = env.termIndex.get(lowerKey(defaults.terms.name)) || defaults.terms;
      }
      const address = isCsv
        ? trimStr(get('address'), 500)
        : trimStr([get('address', 'ADDR'), joinIifAddress(row.values, 'ADDR')].filter(Boolean).join(', '), 500);
      const active = parseBool(get('isActive', 'ACTIVE'));
      const data = {
        name,
        companyName: trimStr(get('companyName', 'COMPANYNAME'), 160),
        email,
        phone: trimStr(get('phone', 'PHONE1', 'PHONE'), 60),
        address,
        termsName: terms ? terms.name : null,
        notes: trimStr(get('notes', 'NOTE'), 1000),
        isActive: active === null ? true : active,
      };
      env.seen.vendors.add(lowerKey(name));
      return importCreate(line, name, messages, data);
    });
  }

  function planItemRows(raw, env, defaults) {
    const isCsv = raw.format === 'csv';
    return raw.rows.map((row) => {
      const line = row.line;
      const get = (key, ...iifKeys) => (isCsv ? pickCsv(row, raw.mapping, key) : pickIif(row.values, ...iifKeys));
      const name = trimStr(get('name', 'NAME'), 160);
      if (!name) return importError(line, '', ['Item name is required']);
      if (env.seen.items.has(lowerKey(name))) {
        return importSkip(line, name, ['An item with this name already exists']);
      }
      const messages = [];
      const typeRaw = get('type', 'NAMETYPE', 'INVITEMTYPE');
      let type = itemTypeFromQuickBooks(typeRaw);
      if (!type) {
        type = 'service';
        if (typeRaw) messages.push(`Item type "${typeRaw}" was not recognized; imported as a service`);
      }
      const priceRaw = get('unitPrice', 'PRICE');
      const price = priceRaw === '' ? 0 : parseCents(priceRaw);
      if (Number.isNaN(price) || price < 0 || price > MAX_IMPORT_PRICE_CENTS) {
        return importError(line, name, ['Sales price must be a non-negative amount up to $5,000,000.00']);
      }
      const costRaw = get('cost', 'COST');
      const cost = costRaw === '' ? 0 : parseCents(costRaw);
      if (Number.isNaN(cost) || cost < 0 || cost > MAX_IMPORT_PRICE_CENTS) {
        return importError(line, name, ['Purchase cost must be a non-negative amount up to $5,000,000.00']);
      }
      const incomeRef = get('incomeAccount', 'ACCNT')
        || (defaults.incomeAccount ? defaults.incomeAccount.number : '');
      if (!incomeRef) {
        return importError(line, name, ['Income account is required (add an Income Account column or choose a default income account)']);
      }
      const income = findAccountInIndex(env.accountIndex, incomeRef);
      if (!income) return importError(line, name, [`Income account "${incomeRef}" was not found`]);
      if (income.type !== 'income') {
        return importError(line, name, [`Income account ${income.number} ${income.name} is not an income account`]);
      }
      if (!income.isActive) {
        return importError(line, name, [`Income account ${income.number} ${income.name} is inactive`]);
      }
      const expenseRef = get('expenseAccount', 'COGSACCNT', 'EXPENSEACCNT')
        || (defaults.expenseAccount ? defaults.expenseAccount.number : '');
      let expense = null;
      if (expenseRef) {
        expense = findAccountInIndex(env.accountIndex, expenseRef);
        if (!expense) return importError(line, name, [`Expense account "${expenseRef}" was not found`]);
        if (expense.type !== 'expense' && expense.type !== 'asset') {
          return importError(line, name, [`Expense account ${expense.number} ${expense.name} must be an expense or asset account`]);
        }
      }
      const taxRaw = get('taxCode', 'TAXCODE');
      let tax = null;
      if (taxRaw) {
        tax = env.taxIndex.get(lowerKey(taxRaw)) || null;
        if (!tax) messages.push(`Tax code "${taxRaw}" was not found; imported without tax`);
      } else if (defaults.taxCode) {
        tax = defaults.taxCode;
      }
      const active = parseBool(get('isActive', 'ACTIVE'));
      const data = {
        name,
        sku: trimStr(get('sku', 'SKU'), 60),
        type,
        description: trimStr(get('description', 'DESC'), 500),
        unitPrice: price,
        cost,
        incomeAccountRef: income.number,
        expenseAccountRef: expense ? expense.number : null,
        taxCodeId: tax ? tax.id ?? null : null,
        isActive: active === null ? true : active,
      };
      env.seen.items.add(lowerKey(name));
      return importCreate(line, name, messages, data);
    });
  }

  function planIifJournalRows(raw, env) {
    return raw.rows.map((row) => planIifJournalEntry(row, env));
  }

  function planIifJournalEntry(row, env) {
    const line = row.line;
    const values = row.values || {};
    const trnsType = pickIif(values, 'TRNSTYPE');
    const docnum = trimStr(pickIif(values, 'DOCNUM'), 120);
    const memo = trimStr(pickIif(values, 'MEMO'), 500);
    const spRows = row.lines || [];
    const dateRaw = pickIif(values, 'DATE') || pickIif(spRows[0]?.values, 'DATE');
    const display = docnum || memo || trnsType || `Line ${line}`;
    if (!dateRaw) return importError(line, display, ['Transaction date is required']);
    const date = parseImportDate(dateRaw);
    if (!date) return importError(line, display, [`Date "${dateRaw}" is not recognized (use YYYY-MM-DD or MM/DD/YYYY)`]);

    const messages = [];
    const lines = [];
    const allRows = [{ line, values }, ...spRows];
    for (let i = 0; i < allRows.length; i++) {
      const r = allRows[i];
      const acctRef = pickIif(r.values, 'ACCNT');
      const amtRaw = pickIif(r.values, 'AMOUNT');
      if (!acctRef && !amtRaw) continue;
      if (!acctRef) { messages.push(`Line ${r.line}: account is missing`); continue; }
      const cents = amtRaw === '' ? 0 : parseCents(amtRaw);
      if (Number.isNaN(cents)) { messages.push(`Line ${r.line}: amount "${amtRaw}" is not a valid number`); continue; }
      if (cents === 0) continue;
      if (Math.abs(cents) > MAX_IMPORT_AMOUNT_CENTS) { messages.push(`Line ${r.line}: amount is too large`); continue; }
      const account = findAccountInIndex(env.accountIndex, acctRef);
      if (!account) { messages.push(`Line ${r.line}: account "${acctRef}" was not found`); continue; }
      if (!account.isActive) { messages.push(`Line ${r.line}: account ${account.number} ${account.name} is inactive`); continue; }
      const lineDesc = trimStr(pickIif(r.values, 'MEMO'), 500) || (i === 0 ? memo : '');
      lines.push({
        accountRef: account.number,
        debit: cents > 0 ? cents : 0,
        credit: cents < 0 ? -cents : 0,
        description: lineDesc,
      });
    }
    if (messages.length) return importError(line, display, messages);
    if (lines.length < 2) {
      return importError(line, display, ['A journal entry needs at least two lines with a non-zero amount']);
    }
    const totalDebit = lines.reduce((s, l) => s + l.debit, 0);
    const totalCredit = lines.reduce((s, l) => s + l.credit, 0);
    if (totalDebit !== totalCredit) {
      return importError(line, display, [`Entry is out of balance: debits ${fmtCents(totalDebit)} vs credits ${fmtCents(totalCredit)}`]);
    }
    if (totalDebit === 0) return importError(line, display, ['Entry amount must be greater than zero']);
    const finalMemo = memo || `${trnsType || 'Imported'} entry`;
    const dedupeKey = journalDedupeKey({ reference: docnum, date, memo: finalMemo, total: totalDebit });
    if (env.seen.journals.has(dedupeKey)) {
      return importSkip(line, display, ['This journal entry has already been imported or posted']);
    }
    env.seen.journals.add(dedupeKey);
    return importCreate(line, `${display} · ${fmtCents(totalDebit)}`, [`${lines.length} lines`], {
      date, memo: finalMemo, reference: docnum, total: totalDebit, lines,
    });
  }

  function planCsvJournalRows(raw, env) {
    const groups = new Map();
    const out = [];
    for (const row of raw.rows) {
      const group = trimStr(pickCsv(row, raw.mapping, 'group'), 120);
      const dateRaw = pickCsv(row, raw.mapping, 'date');
      const memo = trimStr(pickCsv(row, raw.mapping, 'memo'), 500);
      const key = group ? `g|${lowerKey(group)}` : (memo ? `d|${dateRaw}|${lowerKey(memo)}` : '');
      if (!key) {
        out.push(importError(row.line, '', ['Journal no. (or date and memo) is required to group CSV lines into an entry']));
        continue;
      }
      let g = groups.get(key);
      if (!g) {
        g = { group, rows: [] };
        groups.set(key, g);
      }
      g.rows.push(row);
    }
    for (const g of groups.values()) out.push(planCsvJournalGroup(g, raw, env));
    out.sort((a, b) => a.line - b.line);
    return out;
  }

  function planCsvJournalGroup(group, raw, env) {
    const first = group.rows[0];
    const line = first.line;
    const reference = trimStr(group.group, 120);
    const display = reference
      || trimStr(pickCsv(first, raw.mapping, 'memo'), 500)
      || trimStr(pickCsv(first, raw.mapping, 'date'), 40)
      || `Line ${line}`;
    const messages = [];
    const lines = [];
    let date = null;
    let memo = '';
    let totalDebit = 0;
    let totalCredit = 0;

    for (const row of group.rows) {
      const dateRaw = trimStr(pickCsv(row, raw.mapping, 'date'), 40);
      const parsedDate = dateRaw ? parseImportDate(dateRaw) : null;
      if (!dateRaw) messages.push(`Line ${row.line}: date is required`);
      else if (!parsedDate) messages.push(`Line ${row.line}: date "${dateRaw}" is not recognized (use YYYY-MM-DD or MM/DD/YYYY)`);
      else if (!date) date = parsedDate;
      else if (parsedDate !== date) {
        messages.push(`Line ${row.line}: all lines in a journal entry must share the same date (${date} vs ${parsedDate})`);
      }
      if (!memo) memo = trimStr(pickCsv(row, raw.mapping, 'memo'), 500);

      const acctRef = trimStr(pickCsv(row, raw.mapping, 'account'), 60);
      let account = null;
      if (!acctRef) messages.push(`Line ${row.line}: account is required`);
      else {
        account = findAccountInIndex(env.accountIndex, acctRef);
        if (!account) messages.push(`Line ${row.line}: account "${acctRef}" was not found`);
        else if (!account.isActive) messages.push(`Line ${row.line}: account ${account.number} ${account.name} is inactive`);
      }

      const debitRaw = pickCsv(row, raw.mapping, 'debit');
      const creditRaw = pickCsv(row, raw.mapping, 'credit');
      const debit = debitRaw === '' ? 0 : parseCents(debitRaw);
      const credit = creditRaw === '' ? 0 : parseCents(creditRaw);
      const debitBad = Number.isNaN(debit) || debit < 0;
      const creditBad = Number.isNaN(credit) || credit < 0;
      if (Number.isNaN(debit)) messages.push(`Line ${row.line}: debit "${debitRaw}" is not a valid amount`);
      else if (debit < 0) messages.push(`Line ${row.line}: debit must not be negative`);
      if (Number.isNaN(credit)) messages.push(`Line ${row.line}: credit "${creditRaw}" is not a valid amount`);
      else if (credit < 0) messages.push(`Line ${row.line}: credit must not be negative`);
      if (debitBad || creditBad) continue;
      if (debit > 0 && credit > 0) {
        messages.push(`Line ${row.line}: enter either a debit or a credit, not both`);
        continue;
      }
      if (debit === 0 && credit === 0) {
        messages.push(`Line ${row.line}: enter a debit or a credit`);
        continue;
      }
      if (debit > MAX_IMPORT_AMOUNT_CENTS || credit > MAX_IMPORT_AMOUNT_CENTS) {
        messages.push(`Line ${row.line}: amount is too large`);
        continue;
      }
      if (!account) continue;
      const description = trimStr(pickCsv(row, raw.mapping, 'description'), 500)
        || trimStr(pickCsv(row, raw.mapping, 'name'), 500);
      lines.push({ accountRef: account.number, debit, credit, description });
      totalDebit += debit;
      totalCredit += credit;
    }

    if (messages.length) return importError(line, display, messages);
    if (date === null) return importError(line, display, ['Date is required']);
    if (lines.length < 2) return importError(line, display, ['A journal entry needs at least two lines']);
    if (totalDebit !== totalCredit) {
      return importError(line, display, [`Entry is out of balance: debits ${fmtCents(totalDebit)} vs credits ${fmtCents(totalCredit)}`]);
    }
    if (totalDebit === 0) return importError(line, display, ['Entry amount must be greater than zero']);
    const dedupeKey = journalDedupeKey({ reference, date, memo, total: totalDebit });
    if (env.seen.journals.has(dedupeKey)) {
      return importSkip(line, `${display} · ${fmtCents(totalDebit)}`, ['This journal entry has already been imported or posted']);
    }
    env.seen.journals.add(dedupeKey);
    return importCreate(line, `${display} · ${fmtCents(totalDebit)}`, [], {
      date, memo, reference, total: totalDebit, lines,
    });
  }

  function publicImportPlan(plan) {
    return {
      format: plan.format,
      filename: plan.filename,
      headers: plan.headers,
      mapping: plan.mapping,
      detected: plan.detected,
      sections: plan.sections.map((s) => ({
        kind: s.kind,
        label: s.label,
        headers: s.headers,
        counts: s.counts,
        totalRows: s.rows.length,
        rowsTruncated: s.rows.length > PREVIEW_ROW_LIMIT,
        rows: s.rows.slice(0, PREVIEW_ROW_LIMIT).map((r) => ({
          line: r.line, status: r.status, label: r.label, messages: r.messages,
        })),
      })),
      summary: plan.summary,
      warnings: plan.warnings,
    };
  }

  async function previewImport(input = {}) {
    return publicImportPlan(await buildImportPlan(input));
  }

  async function commitImport(input = {}) {
    const plan = await buildImportPlan(input);
    const created = { terms: 0, accounts: 0, customers: 0, vendors: 0, items: 0, journal: 0 };
    const failures = [];
    const rowsOf = (kind) => (plan.sections.find((s) => s.kind === kind)?.rows || []).filter((r) => r.status === 'create');

    try {
      const termRows = rowsOf('terms');
      if (termRows.length) {
        await run('INSERT INTO payment_terms (name, due_days, is_active) VALUES ?', [
          termRows.map((r) => [r.data.name, r.data.dueDays, 1]),
        ]);
        created.terms = termRows.length;
      }
      const accountRows = rowsOf('accounts');
      if (accountRows.length) {
        await run(
          'INSERT INTO accounts (number, name, type, subtype, description, is_active) VALUES ?',
          [accountRows.map((r) => [
            r.data.number, r.data.name, r.data.type, r.data.subtype, r.data.description, r.data.isActive ? 1 : 0,
          ])]
        );
        created.accounts = accountRows.length;
      }

      // Reload resolved ids for terms/accounts (they may have just been created).
      const fresh = await loadImportContext();
      const accountIdByNumber = new Map(fresh.accounts.map((a) => [a.number, a.id]));
      const termIdByName = new Map(fresh.terms.map((t) => [lowerKey(t.name), t.id]));

      const customerRows = rowsOf('customers');
      if (customerRows.length) {
        await run(
          `INSERT INTO customers (name, company_name, email, phone, billing_address, shipping_address, terms_id, notes, is_active)
           VALUES ?`,
          [customerRows.map((r) => {
            const d = r.data;
            return [
              d.name, d.companyName, d.email, d.phone, d.billingAddress, d.shippingAddress,
              d.termsName ? (termIdByName.get(lowerKey(d.termsName)) ?? null) : null,
              d.notes, d.isActive ? 1 : 0,
            ];
          })]
        );
        created.customers = customerRows.length;
      }
      const vendorRows = rowsOf('vendors');
      if (vendorRows.length) {
        await run(
          `INSERT INTO vendors (name, company_name, email, phone, address, terms_id, notes, is_active)
           VALUES ?`,
          [vendorRows.map((r) => {
            const d = r.data;
            return [
              d.name, d.companyName, d.email, d.phone, d.address,
              d.termsName ? (termIdByName.get(lowerKey(d.termsName)) ?? null) : null,
              d.notes, d.isActive ? 1 : 0,
            ];
          })]
        );
        created.vendors = vendorRows.length;
      }
      const itemRows = rowsOf('items');
      if (itemRows.length) {
        const values = [];
        for (const r of itemRows) {
          const d = r.data;
          const incomeId = accountIdByNumber.get(d.incomeAccountRef);
          const expenseId = d.expenseAccountRef ? accountIdByNumber.get(d.expenseAccountRef) : null;
          if (!incomeId || (d.expenseAccountRef && !expenseId)) {
            failures.push({ kind: 'items', line: r.line, label: r.label, error: 'A referenced account was not found after import' });
            continue;
          }
          values.push([
            d.name, d.sku, d.type, d.description, d.unitPrice, d.cost,
            incomeId, expenseId ?? null, d.taxCodeId ?? null, d.isActive ? 1 : 0,
          ]);
        }
        if (values.length) {
          await run(
            `INSERT INTO items (name, sku, type, description, unit_price, cost, income_account_id, expense_account_id, tax_code_id, is_active)
             VALUES ?`,
            [values]
          );
          created.items = values.length;
        }
      }
      const journalRows = rowsOf('journal');
      if (journalRows.length) {
        const conn = await db.getConnection();
        try {
          for (const r of journalRows) {
            const lines = [];
            let missing = null;
            for (const l of r.data.lines) {
              const accountId = accountIdByNumber.get(l.accountRef);
              if (!accountId) { missing = l.accountRef; break; }
              lines.push({ accountId, debit: l.debit, credit: l.credit, description: l.description });
            }
            if (missing) {
              failures.push({ kind: 'journal', line: r.line, label: r.label, error: `Account ${missing} was not found after import` });
              continue;
            }
            try {
              await conn.beginTransaction();
              await postTransactionEntry(conn, {
                date: r.data.date,
                memo: r.data.memo,
                reference: r.data.reference,
                source: 'manual',
                lines,
              });
              await conn.commit();
              created.journal++;
            } catch (err) {
              await conn.rollback().catch(() => {});
              failures.push({ kind: 'journal', line: r.line, label: r.label, error: err.message });
            }
          }
        } finally {
          conn.release();
        }
      }
    } catch (err) {
      const written = Object.values(created).reduce((s, n) => s + n, 0);
      throw new AppError(500, `Import failed after writing ${written} records: ${err.message}. Re-run the import to continue; already imported rows are skipped.`);
    }

    const summary = {
      create: plan.summary.create,
      skip: plan.summary.skip,
      error: plan.summary.error,
      total: plan.summary.total,
      imported: created.terms + created.accounts + created.customers + created.vendors + created.items + created.journal,
      failed: failures.length,
      created,
    };
    const batch = await run(
      'INSERT INTO import_batches (format, filename, summary) VALUES (?, ?, ?)',
      [plan.format, plan.filename, JSON.stringify(summary)]
    );
    return {
      batchId: Number(batch.insertId),
      format: plan.format,
      filename: plan.filename,
      created,
      failures,
      summary,
      sections: plan.sections.map((s) => ({ kind: s.kind, label: s.label, counts: s.counts })),
      warnings: plan.warnings,
    };
  }

  async function listImportBatches() {
    const rows = await all('SELECT * FROM import_batches ORDER BY id DESC LIMIT 20');
    return rows.map((r) => {
      let summary = r.summary;
      if (typeof summary === 'string') {
        try { summary = JSON.parse(summary); } catch { summary = null; }
      }
      return {
        id: Number(r.id),
        format: r.format,
        filename: r.filename,
        summary,
        createdAt: r.created_at,
      };
    });
  }

  function importMeta() {
    return {
      formats: IMPORT_FORMATS,
      kinds: IMPORT_KINDS,
      fields: IMPORT_FIELDS,
      previewRowLimit: PREVIEW_ROW_LIMIT,
      maxFileBytes: MAX_IMPORT_FILE_CHARS,
    };
  }

  // ------------------------------------------- start page: new-company setup
  // Children are listed before the tables they reference so the reset inside
  // the setup transaction never violates a foreign key.
  const COMPANY_RESET_TABLES = [
    'sessions', 'users', 'audit_log', 'attachments', 'bank_reconciliation_items', 'bank_reconciliations',
    'bill_payment_applications', 'bill_payments',
    'payment_applications', 'payments',
    'credit_memo_applications', 'credit_memos',
    'bill_lines', 'bills',
    'invoice_lines', 'invoices',
    'items', 'customers', 'vendors', 'tax_codes', 'payment_terms',
    'journal_lines', 'journal_entries',
    'accounts', 'doc_counters', 'import_batches', 'company',
  ];
  const SETUP_OPENING_ACCOUNTS = ['1000', '1010']; // Checking / Savings
  const SETUP_OPENING_EQUITY_NUMBER = '3000'; // Owner's Equity

  async function companySetupInfo() {
    const [[row]] = await db.query(
      `SELECT
        (SELECT COUNT(*) FROM journal_entries) AS entries,
        (SELECT COUNT(*) FROM customers) AS customers,
        (SELECT COUNT(*) FROM vendors) AS vendors,
        (SELECT COUNT(*) FROM items) AS items,
        (SELECT COUNT(*) FROM invoices) AS invoices,
        (SELECT COUNT(*) FROM credit_memos) AS creditMemos,
        (SELECT COUNT(*) FROM bills) AS bills,
        (SELECT COUNT(*) FROM payments) AS payments,
        (SELECT COUNT(*) FROM bill_payments) AS billPayments,
        (SELECT COUNT(*) FROM import_batches) AS importBatches,
        (SELECT COUNT(*) FROM attachments) AS attachments,
        (SELECT COUNT(*) FROM tax_codes) AS taxCodes,
        (SELECT COUNT(*) FROM accounts) AS accounts,
        (SELECT COUNT(*) FROM payment_terms) AS terms,
        (SELECT COUNT(*) FROM users) AS users`
    );
    const counts = {
      entries: Number(row.entries),
      customers: Number(row.customers),
      vendors: Number(row.vendors),
      items: Number(row.items),
      invoices: Number(row.invoices),
      creditMemos: Number(row.creditMemos),
      bills: Number(row.bills),
      payments: Number(row.payments),
      billPayments: Number(row.billPayments),
      importBatches: Number(row.importBatches),
      attachments: Number(row.attachments),
      taxCodes: Number(row.taxCodes),
      changedAccounts: Math.abs(Number(row.accounts) - DEFAULT_ACCOUNTS.length),
      changedTerms: Math.abs(Number(row.terms) - DEFAULT_TERMS.length),
      // The single admin that every company starts with is not "existing data";
      // additional users are.
      extraUsers: Math.max(0, Number(row.users) - 1),
    };
    return {
      hasExistingData: Object.values(counts).some((n) => n > 0),
      counts,
      defaultAccountCount: DEFAULT_ACCOUNTS.length,
      defaultTermCount: DEFAULT_TERMS.length,
    };
  }

  /**
   * Create a fresh company in one transaction: clear every book (including
   * users and sessions), re-seed the default chart of accounts / terms /
   * document counters, apply the wizard's company profile, create the admin
   * user and (optionally) post an opening-balance entry.
   */
  async function setupCompany(input = {}) {
    const name = trimStr(input.name, 120);
    if (!name) throw new AppError(400, 'Company name is required');
    const legalName = trimStr(input.legalName, 160);
    const address = trimStr(input.address, 500);

    const adminName = trimStr(input.adminName, 120);
    if (!adminName) throw new AppError(400, 'Administrator name is required');
    const adminEmail = normalizeEmail(input.adminEmail);
    if (!adminEmail) throw new AppError(400, 'Administrator email is required');
    if (adminEmail.length > 190) throw new AppError(400, 'Administrator email must be 190 characters or fewer');
    if (!EMAIL_RE.test(adminEmail)) throw new AppError(400, 'Administrator email is not valid');
    const adminPasswordProblem = passwordProblem(input.adminPassword);
    if (adminPasswordProblem) throw new AppError(400, `Administrator ${adminPasswordProblem.charAt(0).toLowerCase()}${adminPasswordProblem.slice(1)}`);

    const rawMonth = input.fiscalYearStartMonth;
    const month = rawMonth === undefined || rawMonth === null || rawMonth === '' ? 1 : Number(rawMonth);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new AppError(400, 'Fiscal year start month must be 1-12');
    }
    const currency = String(input.currency ?? 'USD').trim().toUpperCase() || 'USD';
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new AppError(400, 'Currency must be a 3-letter ISO code (e.g. USD)');
    }

    const rawOpening = input.openingBalance;
    const openingBalance = rawOpening === undefined || rawOpening === null || rawOpening === ''
      ? 0 : Number(rawOpening);
    if (!Number.isInteger(openingBalance) || openingBalance < 0) {
      throw new AppError(400, 'Opening balance must be a non-negative amount (in cents)');
    }
    if (openingBalance > MAX_IMPORT_AMOUNT_CENTS) {
      throw new AppError(400, 'Opening balance is too large');
    }
    const openingDate = input.openingDate === undefined || input.openingDate === null || input.openingDate === ''
      ? todayIso() : String(input.openingDate).trim();
    assertDate(openingDate, 'Books start date');
    const openingAccountNumber = input.openingAccountNumber === undefined || input.openingAccountNumber === null || input.openingAccountNumber === ''
      ? '1000' : String(input.openingAccountNumber).trim();
    if (!SETUP_OPENING_ACCOUNTS.includes(openingAccountNumber)) {
      throw new AppError(400, 'Opening balance must be deposited into Checking (1000) or Savings (1010)');
    }

    const info = await companySetupInfo();
    if (info.hasExistingData && input.confirmReplace !== true) {
      throw new AppError(
        409,
        'Existing books contain data that will be replaced by the new company. Confirm to continue.'
      );
    }

    const oldAttachmentFiles = (await all('SELECT stored_name FROM attachments')).map((r) => r.stored_name);
    const conn = await db.getConnection();
    let openingEntryId = null;
    let adminId = null;
    try {
      await conn.beginTransaction();
      for (const table of COMPANY_RESET_TABLES) await conn.query(`DELETE FROM ${table}`);
      await seed(conn);
      await conn.query(
        `UPDATE company SET name = ?, legal_name = ?, address = ?, fiscal_year_start_month = ?, currency = ? WHERE id = 1`,
        [name, legalName, address, month, currency]
      );
      adminId = await insertUser(conn, {
        name: adminName,
        email: adminEmail,
        password: input.adminPassword,
        role: 'admin',
      });
      if (openingBalance > 0) {
        const [[bank]] = await conn.query('SELECT id, number, name FROM accounts WHERE number = ?', [openingAccountNumber]);
        const [[equity]] = await conn.query('SELECT id, number, name FROM accounts WHERE number = ?', [SETUP_OPENING_EQUITY_NUMBER]);
        if (!bank || !equity) {
          throw new AppError(500, 'Internal error: default opening-balance accounts were not seeded');
        }
        const posted = await postTransactionEntry(conn, {
          date: openingDate,
          memo: 'Opening balances',
          reference: 'OPENING',
          source: 'manual',
          lines: [
            { accountId: bank.id, debit: openingBalance, credit: 0, description: `Opening balance — ${bank.name}` },
            { accountId: equity.id, debit: 0, credit: openingBalance, description: "Opening balance — Owner's Equity" },
          ],
        });
        openingEntryId = posted.entryId;
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    await unlinkStoredNames(oldAttachmentFiles);

    return {
      company: await getCompany(),
      openingEntry: openingEntryId ? await getEntry(openingEntryId) : null,
      admin: await getUser(adminId),
    };
  }

  // ------------------------------------------------- users, roles & sessions
  const USER_PUBLIC_COLUMNS = 'id, company_id, name, email, role, is_active, last_login_at, created_at, updated_at';

  function toUser(row) {
    return row ? {
      id: Number(row.id),
      name: row.name,
      email: row.email,
      role: row.role,
      isActive: !!Number(row.is_active),
      lastLoginAt: row.last_login_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    } : null;
  }

  function validateUserName(value) {
    const name = trimStr(value, 120);
    if (!name) throw new AppError(400, 'User name is required');
    return name;
  }

  function validateUserEmail(value) {
    const email = normalizeEmail(value);
    if (!email) throw new AppError(400, 'Email is required');
    if (email.length > 190) throw new AppError(400, 'Email must be 190 characters or fewer');
    if (!EMAIL_RE.test(email)) throw new AppError(400, 'Email is not valid');
    return email;
  }

  function validateUserRole(value, { required = true } = {}) {
    if (value === undefined || value === null || value === '') {
      if (!required) return undefined;
      throw new AppError(400, `Role must be one of: ${ROLE_VALUES.join(', ')}`);
    }
    const role = String(value);
    if (!ROLE_VALUES.includes(role)) throw new AppError(400, `Role must be one of: ${ROLE_VALUES.join(', ')}`);
    return role;
  }

  function validateNewPassword(password) {
    const problem = passwordProblem(password);
    if (problem) throw new AppError(400, problem);
    return password;
  }

  function isDuplicateKey(err) {
    return !!err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062);
  }

  /** Insert a user using an existing connection (used inside transactions too). */
  async function insertUser(conn, input = {}) {
    const name = validateUserName(input.name);
    const email = validateUserEmail(input.email);
    const role = validateUserRole(input.role ?? 'viewer');
    const password = validateNewPassword(input.password);
    const passwordHash = hashPassword(password);
    try {
      const [info] = await conn.query(
        'INSERT INTO users (company_id, name, email, password_hash, role) VALUES (1, ?, ?, ?, ?)',
        [name, email, passwordHash, role]
      );
      return Number(info.insertId);
    } catch (err) {
      if (isDuplicateKey(err)) throw new AppError(409, `A user with email ${email} already exists`);
      throw err;
    }
  }

  async function hasUsers() {
    const row = await one('SELECT COUNT(*) AS n FROM users');
    return Number(row.n) > 0;
  }

  async function listUsers() {
    const rows = await all(`SELECT ${USER_PUBLIC_COLUMNS} FROM users ORDER BY created_at, id`);
    return rows.map(toUser);
  }

  async function getUser(id) {
    const userId = Number(id);
    if (!Number.isInteger(userId) || userId <= 0) throw new AppError(404, 'User not found');
    const row = await one(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`, [userId]);
    if (!row) throw new AppError(404, 'User not found');
    return toUser(row);
  }

  async function createUser(input = {}) {
    const conn = await db.getConnection();
    try {
      const id = await insertUser(conn, input);
      return getUser(id);
    } finally {
      conn.release();
    }
  }

  async function updateUser(id, input = {}) {
    const existing = await getUser(id);
    const name = input.name !== undefined ? validateUserName(input.name) : existing.name;
    const email = input.email !== undefined ? validateUserEmail(input.email) : existing.email;
    const role = input.role !== undefined ? validateUserRole(input.role) : existing.role;
    const isActive = input.isActive !== undefined ? !!input.isActive : existing.isActive;
    let newPasswordHash = null;
    if (input.password !== undefined && input.password !== null && input.password !== '') {
      newPasswordHash = hashPassword(validateNewPassword(input.password));
    }
    if (existing.role === 'admin' && existing.isActive && (role !== 'admin' || !isActive)) {
      const row = await one(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1 AND id <> ?",
        [existing.id]
      );
      if (Number(row.n) === 0) throw new AppError(400, 'At least one active administrator is required');
    }
    try {
      await run(
        `UPDATE users SET name = ?, email = ?, role = ?, is_active = ?${newPasswordHash ? ', password_hash = ?' : ''} WHERE id = ?`,
        newPasswordHash
          ? [name, email, role, isActive ? 1 : 0, newPasswordHash, existing.id]
          : [name, email, role, isActive ? 1 : 0, existing.id]
      );
    } catch (err) {
      if (isDuplicateKey(err)) throw new AppError(409, `A user with email ${email} already exists`);
      throw err;
    }
    if (newPasswordHash) await run('DELETE FROM sessions WHERE user_id = ?', [existing.id]);
    return getUser(existing.id);
  }

  async function deleteUser(id, { actorId } = {}) {
    const existing = await getUser(id);
    if (actorId !== undefined && Number(actorId) === existing.id) {
      throw new AppError(400, 'You cannot delete your own account');
    }
    if (existing.role === 'admin' && existing.isActive) {
      const row = await one(
        "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1 AND id <> ?",
        [existing.id]
      );
      if (Number(row.n) === 0) throw new AppError(400, 'At least one active administrator is required');
    }
    await run('DELETE FROM users WHERE id = ?', [existing.id]);
    return { ok: true };
  }

  async function createSessionForUser(userId) {
    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    await run('DELETE FROM sessions WHERE expires_at <= NOW()');
    await run(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))',
      [tokenHash, Number(userId), SESSION_TTL_DAYS]
    );
    return token;
  }

  async function authenticate(emailInput, password) {
    const email = normalizeEmail(emailInput);
    if (!email || typeof password !== 'string' || !password) {
      throw new AppError(400, 'Email and password are required');
    }
    const row = await one('SELECT * FROM users WHERE email = ?', [email]);
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new AppError(401, 'Invalid email or password');
    }
    if (!Number(row.is_active)) {
      throw new AppError(403, 'This user account is inactive. Contact an administrator.');
    }
    await run('UPDATE users SET last_login_at = NOW() WHERE id = ?', [row.id]);
    const token = await createSessionForUser(row.id);
    return { user: await getUser(row.id), token };
  }

  async function getSessionUser(token) {
    if (!token) return null;
    const columns = USER_PUBLIC_COLUMNS.split(', ').map((c) => `u.${c}`).join(', ');
    const row = await one(
      `SELECT ${columns}
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > NOW() AND u.is_active = 1`,
      [hashSessionToken(token)]
    );
    return toUser(row);
  }

  async function logout(token) {
    if (!token) return { ok: true };
    await run('DELETE FROM sessions WHERE token_hash = ?', [hashSessionToken(token)]);
    return { ok: true };
  }

  async function changePassword(userId, { currentPassword, newPassword, keepToken } = {}) {
    const row = await one('SELECT * FROM users WHERE id = ?', [Number(userId)]);
    if (!row) throw new AppError(404, 'User not found');
    if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, row.password_hash)) {
      throw new AppError(400, 'Current password is incorrect');
    }
    const problem = passwordProblem(newPassword);
    if (problem) throw new AppError(400, problem);
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), row.id]);
    if (keepToken) {
      await run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [row.id, hashSessionToken(keepToken)]);
    } else {
      await run('DELETE FROM sessions WHERE user_id = ?', [row.id]);
    }
    return getUser(row.id);
  }

  /**
   * First-run administrator for books that existed before user accounts
   * (allowed only while no users exist at all).
   */
  async function bootstrapAdmin(input = {}) {
    const conn = await db.getConnection();
    let adminId;
    try {
      await conn.beginTransaction();
      const [[row]] = await conn.query('SELECT COUNT(*) AS n FROM users FOR UPDATE');
      if (Number(row.n) > 0) throw new AppError(409, 'A user already exists — please sign in instead');
      adminId = await insertUser(conn, {
        name: input.name,
        email: input.email,
        password: input.password,
        role: 'admin',
      });
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    const token = await createSessionForUser(adminId);
    return { user: await getUser(adminId), token };
  }

  // ------------------------------------------------------------ audit trail
  async function recordAudit(input = {}) {
    const action = trimStr(input.action, 60);
    if (!action) return null;
    let details = input.details;
    if (details === undefined || details === null) details = null;
    else if (typeof details !== 'string') details = JSON.stringify(details);
    const info = await run(
      `INSERT INTO audit_log (user_id, user_name, user_email, action, entity_type, entity_id, summary, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.userId ? Number(input.userId) : null,
        trimStr(input.userName, 120),
        trimStr(input.userEmail, 190),
        action,
        trimStr(input.entityType, 60),
        trimStr(input.entityId === undefined || input.entityId === null ? '' : String(input.entityId), 60),
        trimStr(input.summary, 500),
        details,
      ]
    );
    return Number(info.insertId);
  }

  function parseJsonOrNull(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch { return value; }
  }

  async function listAuditLog({ limit = 200, offset = 0, action, entityType } = {}) {
    const n = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const off = Math.max(Number(offset) || 0, 0);
    const where = [];
    const params = [];
    if (action) { where.push('action = ?'); params.push(String(action)); }
    if (entityType) { where.push('entity_type = ?'); params.push(String(entityType)); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [[countRow]] = await db.query(`SELECT COUNT(*) AS n FROM audit_log ${clause}`, params);
    const rows = await all(
      `SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, n, off]
    );
    return {
      total: Number(countRow.n),
      entries: rows.map((r) => ({
        id: Number(r.id),
        userId: r.user_id === null ? null : Number(r.user_id),
        userName: r.user_name,
        userEmail: r.user_email,
        action: r.action,
        entityType: r.entity_type,
        entityId: r.entity_id,
        summary: r.summary,
        details: parseJsonOrNull(r.details),
        createdAt: r.created_at,
      })),
    };
  }

  // ------------------------------------------------------- bank reconciliation
  const STATEMENT_MAX_CENTS = 1_000_000_000_000;

  async function requireBankAccount(accountId) {
    const id = Number(accountId);
    if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'Choose a bank account to reconcile');
    const account = await getAccount(id);
    if (account.type !== 'asset' || account.subtype !== 'bank') {
      throw new AppError(400, `Account ${account.number} ${account.name} is not a bank account`);
    }
    return account;
  }

  function parseStatementBalance(value) {
    if (value === undefined || value === null || value === '') {
      throw new AppError(400, 'Statement ending balance is required (in cents)');
    }
    const cents = Number(value);
    if (!Number.isInteger(cents)) throw new AppError(400, 'Statement ending balance must be an amount in cents');
    if (Math.abs(cents) > STATEMENT_MAX_CENTS) throw new AppError(400, 'Statement ending balance is too large');
    return cents;
  }

  function toReconciliation(row) {
    return {
      id: Number(row.id),
      accountId: Number(row.account_id),
      accountNumber: row.account_number,
      accountName: row.account_name,
      statementDate: row.statement_date,
      statementBalance: Number(row.statement_balance),
      beginningBalance: Number(row.beginning_balance),
      clearedBalance: Number(row.statement_balance),
      clearedCount: row.cleared_count === undefined ? undefined : Number(row.cleared_count),
      status: row.status,
      createdBy: row.created_by ? Number(row.created_by) : null,
      completedBy: row.completed_by ? Number(row.completed_by) : null,
      completedByName: row.completed_by_name || '',
      completedAt: row.completed_at,
      createdAt: row.created_at,
    };
  }

  async function getReconciliation(id) {
    const row = await one(
      `SELECT r.*, a.number AS account_number, a.name AS account_name,
              (SELECT COUNT(*) FROM bank_reconciliation_items i WHERE i.reconciliation_id = r.id) AS cleared_count,
              u.name AS completed_by_name
       FROM bank_reconciliations r
       JOIN accounts a ON a.id = r.account_id
       LEFT JOIN users u ON u.id = r.completed_by
       WHERE r.id = ?`,
      [Number(id)]
    );
    if (!row) throw new AppError(404, 'Reconciliation not found');
    return toReconciliation(row);
  }

  /**
   * Work out the cleared balance, difference to the bank statement and the list
   * of uncleared bank-account lines for a statement. Read-only; used by both
   * the preview endpoint and the completion transaction.
   */
  async function computeReconciliation(input = {}, conn = null) {
    const qAll = async (sql, params = []) => (conn ? (await conn.query(sql, params))[0] : await all(sql, params));
    const qOne = async (sql, params = []) => (await qAll(sql, params))[0];

    const account = await requireBankAccount(input.accountId);
    const statementDate = input.statementDate;
    assertDate(statementDate, 'Statement date');
    const statementBalance = parseStatementBalance(input.statementBalance);

    const rawIds = input.clearedLineIds === undefined || input.clearedLineIds === null ? [] : input.clearedLineIds;
    if (!Array.isArray(rawIds)) throw new AppError(400, 'clearedLineIds must be a list of journal line ids');
    const selectedIds = [];
    for (const raw of rawIds) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) throw new AppError(400, `Invalid journal line id: ${raw}`);
      if (!selectedIds.includes(n)) selectedIds.push(n);
    }

    const latest = await qOne(
      `SELECT id, statement_date FROM bank_reconciliations
       WHERE account_id = ? AND status = 'completed'
       ORDER BY statement_date DESC, id DESC LIMIT 1`,
      [account.id]
    );
    if (latest && statementDate <= latest.statement_date) {
      throw new AppError(400, `Statement date must be after the last completed reconciliation (${latest.statement_date})`);
    }

    const beginningRow = await qOne(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS effect
       FROM bank_reconciliation_items i
       JOIN bank_reconciliations r ON r.id = i.reconciliation_id AND r.status = 'completed'
       JOIN journal_lines l ON l.id = i.journal_line_id
       JOIN journal_entries e ON e.id = l.entry_id
       WHERE r.account_id = ? AND l.account_id = ? AND e.date <= ?`,
      [account.id, account.id, statementDate]
    );
    const beginningBalance = Number(beginningRow.effect) || 0;

    const eligibleRows = await qAll(
      `SELECT l.id AS line_id, l.entry_id, l.debit, l.credit, l.description AS line_description,
              e.entry_no, e.date, e.memo, e.reference, e.source, e.voided_at
       FROM journal_lines l
       JOIN journal_entries e ON e.id = l.entry_id
       LEFT JOIN bank_reconciliation_items i ON i.journal_line_id = l.id
       WHERE l.account_id = ? AND e.date <= ? AND i.journal_line_id IS NULL
       ORDER BY e.date, e.entry_no, l.id`,
      [account.id, statementDate]
    );
    const eligibleIds = new Set(eligibleRows.map((r) => Number(r.line_id)));

    if (selectedIds.length) {
      const placeholders = selectedIds.map(() => '?').join(', ');
      const found = await qAll(
        `SELECT l.id AS line_id, l.account_id, e.date, e.entry_no, i.reconciliation_id AS cleared_reconciliation_id
         FROM journal_lines l
         JOIN journal_entries e ON e.id = l.entry_id
         LEFT JOIN bank_reconciliation_items i ON i.journal_line_id = l.id
         WHERE l.id IN (${placeholders})`,
        selectedIds
      );
      const foundMap = new Map(found.map((r) => [Number(r.line_id), r]));
      for (const id of selectedIds) {
        const row = foundMap.get(id);
        if (!row) throw new AppError(400, `Journal line ${id} was not found`);
        if (Number(row.account_id) !== account.id) {
          throw new AppError(400, `Journal line ${id} does not belong to account ${account.number} ${account.name}`);
        }
        if (row.date > statementDate) {
          throw new AppError(400, `Journal line ${id} (entry #${row.entry_no}, ${row.date}) is dated after the statement date ${statementDate}`);
        }
        if (row.cleared_reconciliation_id) {
          throw new AppError(400, `Journal line ${id} is already cleared in a completed reconciliation`);
        }
        if (!eligibleIds.has(id)) throw new AppError(400, `Journal line ${id} is not available to clear`);
      }
    }

    let selectedTotal = 0;
    const lines = eligibleRows.map((r) => {
      const id = Number(r.line_id);
      const debit = Number(r.debit);
      const credit = Number(r.credit);
      const effect = debit - credit;
      const selected = selectedIds.includes(id);
      if (selected) selectedTotal += effect;
      return {
        id,
        entryId: Number(r.entry_id),
        entryNo: Number(r.entry_no),
        date: r.date,
        memo: r.memo,
        reference: r.reference,
        source: r.source,
        description: r.line_description,
        debit,
        credit,
        effect,
        selected,
        voided: !!r.voided_at,
      };
    });

    const clearedBalance = beginningBalance + selectedTotal;
    const difference = statementBalance - clearedBalance;
    const bookRow = await qOne(
      `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS effect
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE l.account_id = ? AND e.date <= ?`,
      [account.id, statementDate]
    );
    const bookBalance = Number(bookRow.effect) || 0;

    return {
      account: { id: account.id, number: account.number, name: account.name },
      statementDate,
      statementBalance,
      beginningBalance,
      selectedTotal,
      clearedBalance,
      difference,
      balanced: difference === 0,
      bookBalance,
      outstandingTotal: bookBalance - clearedBalance,
      selectedLineIds: selectedIds,
      lines,
    };
  }

  async function reconciliationPreview(input = {}) {
    return computeReconciliation(input);
  }

  async function completeReconciliation(input = {}, { userId } = {}) {
    const conn = await db.getConnection();
    let reconId;
    try {
      await conn.beginTransaction();
      const preview = await computeReconciliation(input, conn);
      if (!preview.balanced) {
        throw new AppError(
          400,
          `Reconciliation does not balance: the statement ending balance differs from the cleared balance by ${fmtCents(Math.abs(preview.difference))}`
        );
      }
      const [info] = await conn.query(
        `INSERT INTO bank_reconciliations
           (account_id, statement_date, statement_balance, beginning_balance, status, created_by, completed_by, completed_at)
         VALUES (?, ?, ?, ?, 'completed', ?, ?, NOW())`,
        [
          preview.account.id, preview.statementDate, preview.statementBalance, preview.beginningBalance,
          userId ? Number(userId) : null, userId ? Number(userId) : null,
        ]
      );
      reconId = Number(info.insertId);
      for (const lineId of preview.selectedLineIds) {
        await conn.query(
          'INSERT INTO bank_reconciliation_items (reconciliation_id, journal_line_id) VALUES (?, ?)',
          [reconId, lineId]
        );
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
        throw new AppError(409, 'One of the selected lines was already cleared by another reconciliation. Reload and try again.');
      }
      throw err;
    } finally {
      conn.release();
    }
    return { reconciliation: await getReconciliation(reconId) };
  }

  async function listReconciliations({ accountId } = {}) {
    const params = [];
    let where = '';
    if (accountId !== undefined && accountId !== null && accountId !== '') {
      const id = Number(accountId);
      if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'Invalid account id');
      where = 'WHERE r.account_id = ?';
      params.push(id);
    }
    const rows = await all(
      `SELECT r.*, a.number AS account_number, a.name AS account_name,
              (SELECT COUNT(*) FROM bank_reconciliation_items i WHERE i.reconciliation_id = r.id) AS cleared_count,
              u.name AS completed_by_name
       FROM bank_reconciliations r
       JOIN accounts a ON a.id = r.account_id
       LEFT JOIN users u ON u.id = r.completed_by
       ${where}
       ORDER BY r.statement_date DESC, r.id DESC`,
      params
    );
    return rows.map(toReconciliation);
  }

  async function deleteReconciliation(id) {
    const row = await one('SELECT * FROM bank_reconciliations WHERE id = ?', [Number(id)]);
    if (!row) throw new AppError(404, 'Reconciliation not found');
    const later = await one(
      `SELECT id FROM bank_reconciliations
       WHERE account_id = ? AND (statement_date > ? OR (statement_date = ? AND id > ?)) LIMIT 1`,
      [row.account_id, row.statement_date, row.statement_date, row.id]
    );
    if (later) throw new AppError(400, 'Only the latest reconciliation for an account can be deleted');
    await run('DELETE FROM bank_reconciliations WHERE id = ?', [row.id]);
    return { deleted: true };
  }

  // ------------------------------------------------------------ backup & restore
  const BACKUP_FORMAT = 'openbooks-backup';
  const BACKUP_VERSION = 1;
  // Parent-first for inserts, child-first for deletes, so FKs stay satisfied.
  const BACKUP_INSERT_ORDER = [
    'company', 'users', 'accounts', 'payment_terms', 'tax_codes', 'customers', 'vendors', 'items', 'doc_counters',
    'journal_entries', 'journal_lines', 'invoices', 'invoice_lines', 'credit_memos', 'credit_memo_lines',
    'credit_memo_applications', 'bills', 'bill_lines', 'payments', 'payment_applications', 'bill_payments',
    'bill_payment_applications', 'bank_reconciliations', 'bank_reconciliation_items', 'import_batches',
    'attachments', 'audit_log',
  ];
  const BACKUP_TABLES = BACKUP_INSERT_ORDER.filter((t) => t !== 'company');
  const BACKUP_DELETE_ORDER = [
    'audit_log', 'attachments', 'bank_reconciliation_items', 'bank_reconciliations', 'import_batches',
    'bill_payment_applications', 'bill_payments', 'payment_applications', 'payments', 'bill_lines', 'bills',
    'credit_memo_applications', 'credit_memo_lines', 'credit_memos', 'invoice_lines', 'invoices',
    'journal_lines', 'journal_entries', 'doc_counters', 'items', 'vendors', 'customers', 'tax_codes', 'payment_terms',
    'accounts', 'sessions', 'users', 'company',
  ];

  async function exportBackup() {
    const [companyRows] = await db.query('SELECT * FROM company WHERE id = 1');
    const tables = {};
    const counts = {};
    for (const table of BACKUP_TABLES) {
      const [rows] = await db.query(`SELECT * FROM \`${table}\``);
      tables[table] = table === 'attachments' ? await backupAttachments(rows) : rows;
      counts[table] = rows.length;
    }
    return {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      company: companyRows[0] || null,
      tables,
      counts,
    };
  }

  /**
   * Replace the whole database with a backup file created by exportBackup().
   * Runs in one transaction; sessions are cleared and the caller signs the
   * restored administrator back in.
   */
  async function restoreBackup(input = {}) {
    const backup = input.backup;
    if (!backup || typeof backup !== 'object' || Array.isArray(backup)) throw new AppError(400, 'Backup payload is required');
    if (backup.format !== BACKUP_FORMAT) throw new AppError(400, 'Unsupported backup file format');
    if (Number(backup.version) !== BACKUP_VERSION) throw new AppError(400, `Unsupported backup version: ${backup.version}`);
    if (!backup.company || typeof backup.company !== 'object' || Array.isArray(backup.company)) {
      throw new AppError(400, 'Backup is missing the company record');
    }
    if (!trimStr(backup.company.name, 120)) throw new AppError(400, 'Backup company name is required');
    if (!backup.tables || typeof backup.tables !== 'object' || Array.isArray(backup.tables)) {
      throw new AppError(400, 'Backup is missing table data');
    }
    if (input.confirm !== true) {
      throw new AppError(409, 'Restoring a backup replaces all current books and users. Confirm to continue.');
    }
    const tables = {};
    for (const table of BACKUP_TABLES) {
      const rows = backup.tables[table];
      if (rows === undefined || rows === null) { tables[table] = []; continue; }
      if (!Array.isArray(rows)) throw new AppError(400, `Backup table "${table}" must be a list of rows`);
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          throw new AppError(400, `Backup table "${table}" contains an invalid row`);
        }
      }
      tables[table] = rows;
    }
    const activeAdmins = tables.users.filter((u) => u && u.role === 'admin' && Number(u.is_active) === 1);
    if (!activeAdmins.length) throw new AppError(400, 'Backup must contain at least one active administrator');
    const preferredEmail = input.preferredAdminEmail ? normalizeEmail(input.preferredAdminEmail) : '';
    const adminRow = activeAdmins.find((u) => normalizeEmail(u.email) === preferredEmail) || activeAdmins[0];

    // Validate attachment rows and decode their embedded file contents up front,
    // before anything in the current database is touched.
    const attachmentFiles = new Map();
    for (const row of tables.attachments) {
      if (!isSafeStoredName(row.stored_name)) {
        throw new AppError(400, 'Backup contains an attachment with an invalid stored file name');
      }
      if (!isSupportedEntityType(row.entity_type) || !Number.isInteger(Number(row.entity_id)) || Number(row.entity_id) <= 0) {
        throw new AppError(400, 'Backup contains an attachment with an invalid entity reference');
      }
      if (typeof row._contentBase64 === 'string' && row._contentBase64.length) {
        const b64 = row._contentBase64.replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) {
          throw new AppError(400, 'Backup contains an attachment with invalid file data');
        }
        const data = Buffer.from(b64, 'base64');
        if (!data.length) throw new AppError(400, 'Backup contains an attachment with invalid file data');
        if (data.length > MAX_ATTACHMENT_BYTES) {
          throw new AppError(400, `Backup contains an attachment larger than the ${formatFileSize(MAX_ATTACHMENT_BYTES)} limit`);
        }
        attachmentFiles.set(row.stored_name, data);
      }
    }
    const filesBefore = new Set(await fs.readdir(attachmentsDir).catch(() => []));
    const restoredStoredNames = new Set(tables.attachments.map((r) => r.stored_name));
    const writtenFiles = [];

    const conn = await db.getConnection();
    let counts = {};
    try {
      await conn.beginTransaction();
      const [colRows] = await conn.query(
        `SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, DATA_TYPE AS dataType
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY ORDINAL_POSITION`
      );
      const columnsByTable = new Map();
      for (const c of colRows) {
        if (!columnsByTable.has(c.tableName)) columnsByTable.set(c.tableName, []);
        columnsByTable.get(c.tableName).push({ name: c.name, dataType: String(c.dataType).toLowerCase() });
      }
      for (const table of BACKUP_DELETE_ORDER) await conn.query(`DELETE FROM \`${table}\``);
      for (const table of BACKUP_INSERT_ORDER) {
        const columns = columnsByTable.get(table) || [];
        const columnNames = columns.map((c) => c.name);
        const jsonColumns = new Set(columns.filter((c) => c.dataType === 'json').map((c) => c.name));
        const sourceRows = table === 'company' ? [backup.company] : (tables[table] || []);
        const prepared = [];
        for (const row of sourceRows) {
          const values = [];
          for (const col of columnNames) {
            let value = row[col];
            if (value === undefined) value = null;
            if (table === 'company' && col === 'id') value = 1;
            if (table === 'attachments') {
              if (col === 'filename') value = sanitizeAttachmentName(row.filename);
              else if (col === 'mime_type') value = normalizeMimeType(row.mime_type);
              else if (col === 'size_bytes') {
                value = attachmentFiles.has(row.stored_name)
                  ? attachmentFiles.get(row.stored_name).length
                  : Math.max(0, Number(row.size_bytes) || 0);
              }
            }
            if (value !== null && jsonColumns.has(col) && typeof value !== 'string') value = JSON.stringify(value);
            values.push(value);
          }
          prepared.push(values);
        }
        counts[table] = table === 'company' ? 1 : prepared.length;
        if (!prepared.length) continue;
        const colList = columnNames.map((c) => `\`${c}\``).join(', ');
        for (let i = 0; i < prepared.length; i += 200) {
          const chunk = prepared.slice(i, i + 200);
          await conn.query(`INSERT INTO \`${table}\` (${colList}) VALUES ?`, [chunk]);
        }
      }
      if (attachmentFiles.size) {
        await fs.mkdir(attachmentsDir, { recursive: true });
        for (const [name, data] of attachmentFiles) {
          await fs.writeFile(path.join(attachmentsDir, name), data);
          if (!filesBefore.has(name)) writtenFiles.push(name);
        }
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      await unlinkStoredNames(writtenFiles);
      if (err instanceof AppError) throw err;
      throw new AppError(400, `Could not restore backup: ${err.sqlMessage || err.message}`);
    } finally {
      conn.release();
    }
    // Files from the previous state that the restored backup does not reference
    // are no longer reachable; delete them after the restore has committed.
    await unlinkStoredNames([...filesBefore].filter((name) => !restoredStoredNames.has(name)));

    const adminLookup = await one(
      "SELECT id FROM users WHERE role = 'admin' AND is_active = 1 AND email = ? LIMIT 1",
      [normalizeEmail(adminRow.email)]
    );
    const fallbackAdmin = adminLookup || await one(
      "SELECT id FROM users WHERE role = 'admin' AND is_active = 1 ORDER BY id LIMIT 1"
    );
    return {
      restored: { counts, company: await getCompany() },
      admin: await getUser(fallbackAdmin.id),
    };
  }

  // -------------------------------------------------------------- attachments
  function toAttachment(row) {
    return row ? {
      id: Number(row.id),
      entityType: row.entity_type,
      entityId: Number(row.entity_id),
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes),
      uploadedBy: row.uploaded_by ? Number(row.uploaded_by) : null,
      uploadedByName: row.uploaded_by_name || '',
      createdAt: row.created_at,
      downloadUrl: `/api/attachments/${Number(row.id)}/download`,
    } : null;
  }

  async function requireAttachmentEntity(entityType, entityId) {
    const type = String(entityType || '');
    if (!isSupportedEntityType(type)) {
      throw new AppError(400, `Unsupported attachment entity type: ${type || '(none)'}. Supported: ${ATTACHMENT_ENTITY_TYPES.join(', ')}`);
    }
    const id = Number(entityId);
    if (!Number.isInteger(id) || id <= 0) throw new AppError(400, 'Invalid entity id');
    const table = ATTACHMENT_ENTITY_TABLE[type];
    const row = await one(`SELECT id FROM \`${table}\` WHERE id = ?`, [id]);
    if (!row) throw new AppError(404, `${type.replace(/_/g, ' ')} #${id} was not found`);
    return { type, id };
  }

  async function listAttachments(entityType, entityId) {
    const { type, id } = await requireAttachmentEntity(entityType, entityId);
    const rows = await all(
      'SELECT * FROM attachments WHERE entity_type = ? AND entity_id = ? ORDER BY created_at DESC, id DESC',
      [type, id]
    );
    return rows.map(toAttachment);
  }

  async function getAttachmentRow(id) {
    const attachmentId = Number(id);
    if (!Number.isInteger(attachmentId) || attachmentId <= 0) throw new AppError(404, 'Attachment not found');
    const row = await one('SELECT * FROM attachments WHERE id = ?', [attachmentId]);
    if (!row) throw new AppError(404, 'Attachment not found');
    return row;
  }

  async function uploadAttachment(input = {}, { userId, userName } = {}) {
    const { type, id } = await requireAttachmentEntity(input.entityType, input.entityId);
    const filename = sanitizeAttachmentName(input.filename);
    const mimeType = normalizeMimeType(input.mimeType);
    let raw = typeof input.dataBase64 === 'string' ? input.dataBase64 : '';
    raw = raw.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!raw) throw new AppError(400, 'File data is required (dataBase64)');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) {
      throw new AppError(400, 'File data is not valid base64');
    }
    const buffer = Buffer.from(raw, 'base64');
    if (!buffer.length) throw new AppError(400, 'The attached file is empty');
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError(413, `Attachment is too large — the limit is ${formatFileSize(MAX_ATTACHMENT_BYTES)} per file`);
    }
    const [[countRow]] = await db.query(
      'SELECT COUNT(*) AS n FROM attachments WHERE entity_type = ? AND entity_id = ?',
      [type, id]
    );
    if (Number(countRow.n) >= MAX_ATTACHMENTS_PER_ENTITY) {
      throw new AppError(400, `An item can have at most ${MAX_ATTACHMENTS_PER_ENTITY} attachments`);
    }
    const storedName = `${crypto.randomUUID()}${storedExtension(filename)}`;
    await fs.mkdir(attachmentsDir, { recursive: true });
    const filePath = path.join(attachmentsDir, storedName);
    await fs.writeFile(filePath, buffer);
    try {
      const info = await run(
        `INSERT INTO attachments (entity_type, entity_id, filename, stored_name, mime_type, size_bytes, uploaded_by, uploaded_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [type, id, filename, storedName, mimeType, buffer.length, userId ? Number(userId) : null, trimStr(userName, 120)]
      );
      return toAttachment(await getAttachmentRow(Number(info.insertId)));
    } catch (err) {
      await fs.unlink(filePath).catch(() => {});
      throw err;
    }
  }

  async function getAttachmentFile(id) {
    const row = await getAttachmentRow(id);
    if (!isSafeStoredName(row.stored_name)) throw new AppError(404, 'Attachment file not found on the server');
    let buffer;
    try {
      buffer = await fs.readFile(path.join(attachmentsDir, row.stored_name));
    } catch (err) {
      if (err && err.code === 'ENOENT') throw new AppError(404, 'Attachment file is missing on the server');
      throw err;
    }
    return {
      attachment: toAttachment(row),
      filename: row.filename,
      mimeType: row.mime_type || 'application/octet-stream',
      buffer,
    };
  }

  async function deleteAttachment(id) {
    const row = await getAttachmentRow(id);
    await run('DELETE FROM attachments WHERE id = ?', [row.id]);
    if (isSafeStoredName(row.stored_name)) {
      await fs.unlink(path.join(attachmentsDir, row.stored_name)).catch(() => {});
    }
    return {
      deleted: true,
      id: Number(row.id),
      filename: row.filename,
      entityType: row.entity_type,
      entityId: Number(row.entity_id),
    };
  }

  async function backupAttachments(rows) {
    const out = [];
    for (const row of rows) {
      const copy = { ...row };
      if (isSafeStoredName(row.stored_name)) {
        try {
          copy._contentBase64 = (await fs.readFile(path.join(attachmentsDir, row.stored_name))).toString('base64');
        } catch { /* file missing: keep metadata only */ }
      }
      out.push(copy);
    }
    return out;
  }

  async function unlinkStoredNames(names) {
    for (const name of names) {
      if (isSafeStoredName(name)) await fs.unlink(path.join(attachmentsDir, name)).catch(() => {});
    }
  }

  /** Remove every attachment row for an entity and delete its stored files. */
  async function deleteAttachmentsFor(entityType, entityId) {
    const id = Number(entityId);
    if (!Number.isInteger(id) || id <= 0) return 0;
    const rows = await all(
      'SELECT id, stored_name FROM attachments WHERE entity_type = ? AND entity_id = ?',
      [entityType, id]
    );
    if (!rows.length) return 0;
    await run('DELETE FROM attachments WHERE entity_type = ? AND entity_id = ?', [entityType, id]);
    await unlinkStoredNames(rows.map((r) => r.stored_name));
    return rows.length;
  }

  function meta() {
    return { accountTypes: ACCOUNT_TYPES, itemTypes: ITEM_TYPES, paymentMethods: PAYMENT_METHODS, roles: ROLES };
  }

  return {
    getCompany, updateCompany,
    companySetupInfo, setupCompany,
    listUsers, getUser, createUser, updateUser, deleteUser,
    hasUsers, authenticate, getSessionUser, logout, changePassword, bootstrapAdmin, createSessionForUser,
    recordAudit, listAuditLog,
    reconciliationPreview, completeReconciliation, listReconciliations, deleteReconciliation,
    exportBackup, restoreBackup,
    listAttachments, uploadAttachment, getAttachmentFile, deleteAttachment,
    listAccounts, getAccount, createAccount, updateAccount, deleteAccount,
    listEntries, getEntry, createEntry, voidEntry, deleteEntry,
    trialBalance, generalLedger, dashboard, meta,
    profitAndLoss, balanceSheet, arAging, apAging, cashFlow,
    trialBalanceCsv, generalLedgerCsv,
    profitAndLossCsv, balanceSheetCsv, arAgingCsv, apAgingCsv, cashFlowCsv,
    listTerms, createTerm, updateTerm, deleteTerm,
    listTaxCodes, createTaxCode, updateTaxCode, deleteTaxCode,
    listCustomers, getCustomer, createCustomer, updateCustomer, deleteCustomer,
    listVendors, getVendor, createVendor, updateVendor, deleteVendor,
    listItems, getItem, createItem, updateItem, deleteItem,
    listInvoices, getInvoice, createInvoice, deleteInvoice,
    listCreditMemos, getCreditMemo, createCreditMemo, applyCreditMemo, deleteCreditMemo,
    listBills, getBill, createBill, deleteBill,
    listPayments, getPayment, createPayment, applyPayment, deletePayment,
    listBillPayments, getBillPayment, createBillPayment, deleteBillPayment,
    importMeta, previewImport, commitImport, listImportBatches,
  };
}
