// OpenBooks — database bootstrap (MySQL via mysql2), schema and seed data.
// Connection settings come from config.json (see config.example.json) and can be
// overridden with LEDGERLITE_MYSQL_* environment variables.

import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = path.join(__dirname, '..', 'config.json');

export function loadConfig(configPath = process.env.LEDGERLITE_CONFIG || DEFAULT_CONFIG_PATH) {
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Could not read ${configPath}: ${err.message}`);
  }
  const m = fileConfig.mysql || {};
  const env = process.env;
  return {
    dataDir: env.OPENBOOKS_DATA_DIR || env.LEDGERLITE_DATA_DIR || path.join(__dirname, '..', 'data'),
    mysql: {
      host: env.LEDGERLITE_MYSQL_HOST || m.host || '127.0.0.1',
      port: Number(env.LEDGERLITE_MYSQL_PORT || m.port || 3306),
      user: env.LEDGERLITE_MYSQL_USER || m.user || 'ledgerlite',
      password: env.LEDGERLITE_MYSQL_PASSWORD ?? m.password ?? '',
      database: env.LEDGERLITE_MYSQL_DATABASE || m.database || 'ledgerlite',
    },
  };
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS company (
    id TINYINT UNSIGNED PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    legal_name VARCHAR(160) NOT NULL DEFAULT '',
    address VARCHAR(500) NOT NULL DEFAULT '',
    fiscal_year_start_month TINYINT UNSIGNED NOT NULL DEFAULT 1,
    currency CHAR(3) NOT NULL DEFAULT 'USD',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS users (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company_id TINYINT UNSIGNED NOT NULL DEFAULT 1,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(190) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role ENUM('admin','accountant','bookkeeper','viewer') NOT NULL DEFAULT 'viewer',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    last_login_at DATETIME NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_users_email (email),
    KEY idx_users_company (company_id),
    CONSTRAINT fk_users_company FOREIGN KEY (company_id) REFERENCES company(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    token_hash CHAR(64) NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_sessions_token (token_hash),
    KEY idx_sessions_user (user_id),
    KEY idx_sessions_expires (expires_at),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS accounts (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    number VARCHAR(20) NOT NULL,
    name VARCHAR(120) NOT NULL,
    type ENUM('asset','liability','equity','income','expense') NOT NULL,
    subtype VARCHAR(40) NOT NULL DEFAULT '',
    description VARCHAR(500) NOT NULL DEFAULT '',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_accounts_number (number)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS journal_entries (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    entry_no INT UNSIGNED NOT NULL,
    date DATE NOT NULL,
    memo VARCHAR(500) NOT NULL DEFAULT '',
    reference VARCHAR(120) NOT NULL DEFAULT '',
    source VARCHAR(40) NOT NULL DEFAULT 'manual',
    voided_at DATETIME NULL,
    voided_by INT UNSIGNED NULL,
    reversal_entry_id INT UNSIGNED NULL,
    reverses_entry_id INT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_entries_no (entry_no),
    KEY idx_entries_date (date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS journal_lines (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    entry_id INT UNSIGNED NOT NULL,
    account_id INT UNSIGNED NOT NULL,
    debit BIGINT NOT NULL DEFAULT 0,
    credit BIGINT NOT NULL DEFAULT 0,
    description VARCHAR(500) NOT NULL DEFAULT '',
    KEY idx_lines_entry (entry_id),
    KEY idx_lines_account (account_id),
    CONSTRAINT fk_lines_entry FOREIGN KEY (entry_id) REFERENCES journal_entries(id) ON DELETE CASCADE,
    CONSTRAINT fk_lines_account FOREIGN KEY (account_id) REFERENCES accounts(id),
    CONSTRAINT chk_lines_debit CHECK (debit >= 0),
    CONSTRAINT chk_lines_credit CHECK (credit >= 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ---------------------------------------------------------------- SP2 lists
  `CREATE TABLE IF NOT EXISTS payment_terms (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(80) NOT NULL,
    due_days INT UNSIGNED NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_terms_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS tax_codes (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(80) NOT NULL,
    rate_bps INT UNSIGNED NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_tax_name (name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS customers (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(160) NOT NULL,
    company_name VARCHAR(160) NOT NULL DEFAULT '',
    email VARCHAR(160) NOT NULL DEFAULT '',
    phone VARCHAR(60) NOT NULL DEFAULT '',
    billing_address VARCHAR(500) NOT NULL DEFAULT '',
    shipping_address VARCHAR(500) NOT NULL DEFAULT '',
    terms_id INT UNSIGNED NULL,
    notes VARCHAR(1000) NOT NULL DEFAULT '',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_customers_name (name),
    CONSTRAINT fk_customers_terms FOREIGN KEY (terms_id) REFERENCES payment_terms(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS vendors (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(160) NOT NULL,
    company_name VARCHAR(160) NOT NULL DEFAULT '',
    email VARCHAR(160) NOT NULL DEFAULT '',
    phone VARCHAR(60) NOT NULL DEFAULT '',
    address VARCHAR(500) NOT NULL DEFAULT '',
    terms_id INT UNSIGNED NULL,
    notes VARCHAR(1000) NOT NULL DEFAULT '',
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_vendors_name (name),
    CONSTRAINT fk_vendors_terms FOREIGN KEY (terms_id) REFERENCES payment_terms(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS items (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(160) NOT NULL,
    sku VARCHAR(60) NOT NULL DEFAULT '',
    type ENUM('service','product') NOT NULL DEFAULT 'service',
    description VARCHAR(500) NOT NULL DEFAULT '',
    unit_price BIGINT NOT NULL DEFAULT 0,
    cost BIGINT NOT NULL DEFAULT 0,
    income_account_id INT UNSIGNED NOT NULL,
    expense_account_id INT UNSIGNED NULL,
    tax_code_id INT UNSIGNED NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_items_name (name),
    KEY idx_items_sku (sku),
    CONSTRAINT fk_items_income FOREIGN KEY (income_account_id) REFERENCES accounts(id),
    CONSTRAINT fk_items_expense FOREIGN KEY (expense_account_id) REFERENCES accounts(id),
    CONSTRAINT fk_items_tax FOREIGN KEY (tax_code_id) REFERENCES tax_codes(id) ON DELETE SET NULL,
    CONSTRAINT chk_items_price CHECK (unit_price >= 0),
    CONSTRAINT chk_items_cost CHECK (cost >= 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ---------------------------------------------------------- SP3 transactions
  `CREATE TABLE IF NOT EXISTS doc_counters (
    kind VARCHAR(20) PRIMARY KEY,
    next_no INT UNSIGNED NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS invoices (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_no INT UNSIGNED NOT NULL,
    customer_id INT UNSIGNED NOT NULL,
    date DATE NOT NULL,
    due_date DATE NOT NULL,
    memo VARCHAR(500) NOT NULL DEFAULT '',
    subtotal BIGINT NOT NULL DEFAULT 0,
    tax_total BIGINT NOT NULL DEFAULT 0,
    total BIGINT NOT NULL DEFAULT 0,
    paid_total BIGINT NOT NULL DEFAULT 0,
    credit_total BIGINT NOT NULL DEFAULT 0,
    balance BIGINT NOT NULL DEFAULT 0,
    status ENUM('open','partial','paid') NOT NULL DEFAULT 'open',
    journal_entry_id INT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_invoices_no (invoice_no),
    KEY idx_invoices_customer (customer_id),
    KEY idx_invoices_status (status),
    CONSTRAINT fk_invoices_customer FOREIGN KEY (customer_id) REFERENCES customers(id),
    CONSTRAINT fk_invoices_entry FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS invoice_lines (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_id INT UNSIGNED NOT NULL,
    line_no INT UNSIGNED NOT NULL,
    item_id INT UNSIGNED NOT NULL,
    description VARCHAR(500) NOT NULL DEFAULT '',
    quantity DECIMAL(12,3) NOT NULL,
    unit_price BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    tax_code_id INT UNSIGNED NULL,
    tax_rate_bps INT UNSIGNED NOT NULL DEFAULT 0,
    tax_amount BIGINT NOT NULL DEFAULT 0,
    income_account_id INT UNSIGNED NOT NULL,
    KEY idx_invlines_invoice (invoice_id),
    CONSTRAINT fk_invlines_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE,
    CONSTRAINT fk_invlines_item FOREIGN KEY (item_id) REFERENCES items(id),
    CONSTRAINT fk_invlines_tax FOREIGN KEY (tax_code_id) REFERENCES tax_codes(id) ON DELETE SET NULL,
    CONSTRAINT fk_invlines_income FOREIGN KEY (income_account_id) REFERENCES accounts(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS credit_memos (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    credit_no INT UNSIGNED NOT NULL,
    customer_id INT UNSIGNED NOT NULL,
    date DATE NOT NULL,
    memo VARCHAR(500) NOT NULL DEFAULT '',
    subtotal BIGINT NOT NULL DEFAULT 0,
    tax_total BIGINT NOT NULL DEFAULT 0,
    total BIGINT NOT NULL DEFAULT 0,
    applied_total BIGINT NOT NULL DEFAULT 0,
    balance BIGINT NOT NULL DEFAULT 0,
    status ENUM('open','partial','applied') NOT NULL DEFAULT 'open',
    journal_entry_id INT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_credit_memos_no (credit_no),
    KEY idx_credit_memos_customer (customer_id),
    CONSTRAINT fk_credit_memos_customer FOREIGN KEY (customer_id) REFERENCES customers(id),
    CONSTRAINT fk_credit_memos_entry FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS credit_memo_lines (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    credit_memo_id INT UNSIGNED NOT NULL,
    line_no INT UNSIGNED NOT NULL,
    item_id INT UNSIGNED NOT NULL,
    description VARCHAR(500) NOT NULL DEFAULT '',
    quantity DECIMAL(12,3) NOT NULL,
    unit_price BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    tax_code_id INT UNSIGNED NULL,
    tax_rate_bps INT UNSIGNED NOT NULL DEFAULT 0,
    tax_amount BIGINT NOT NULL DEFAULT 0,
    income_account_id INT UNSIGNED NOT NULL,
    KEY idx_cmlines_memo (credit_memo_id),
    CONSTRAINT fk_cmlines_memo FOREIGN KEY (credit_memo_id) REFERENCES credit_memos(id) ON DELETE CASCADE,
    CONSTRAINT fk_cmlines_item FOREIGN KEY (item_id) REFERENCES items(id),
    CONSTRAINT fk_cmlines_tax FOREIGN KEY (tax_code_id) REFERENCES tax_codes(id) ON DELETE SET NULL,
    CONSTRAINT fk_cmlines_income FOREIGN KEY (income_account_id) REFERENCES accounts(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS credit_memo_applications (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    credit_memo_id INT UNSIGNED NOT NULL,
    invoice_id INT UNSIGNED NOT NULL,
    amount BIGINT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_cmapp_memo (credit_memo_id),
    KEY idx_cmapp_invoice (invoice_id),
    CONSTRAINT fk_cmapp_memo FOREIGN KEY (credit_memo_id) REFERENCES credit_memos(id) ON DELETE CASCADE,
    CONSTRAINT fk_cmapp_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id),
    CONSTRAINT chk_cmapp_amount CHECK (amount > 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS bills (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bill_no INT UNSIGNED NOT NULL,
    vendor_id INT UNSIGNED NOT NULL,
    date DATE NOT NULL,
    due_date DATE NOT NULL,
    memo VARCHAR(500) NOT NULL DEFAULT '',
    total BIGINT NOT NULL DEFAULT 0,
    paid_total BIGINT NOT NULL DEFAULT 0,
    balance BIGINT NOT NULL DEFAULT 0,
    status ENUM('open','partial','paid') NOT NULL DEFAULT 'open',
    journal_entry_id INT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bills_no (bill_no),
    KEY idx_bills_vendor (vendor_id),
    KEY idx_bills_status (status),
    CONSTRAINT fk_bills_vendor FOREIGN KEY (vendor_id) REFERENCES vendors(id),
    CONSTRAINT fk_bills_entry FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS bill_lines (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bill_id INT UNSIGNED NOT NULL,
    line_no INT UNSIGNED NOT NULL,
    item_id INT UNSIGNED NULL,
    account_id INT UNSIGNED NOT NULL,
    description VARCHAR(500) NOT NULL DEFAULT '',
    quantity DECIMAL(12,3) NOT NULL,
    unit_cost BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    KEY idx_billlines_bill (bill_id),
    CONSTRAINT fk_billlines_bill FOREIGN KEY (bill_id) REFERENCES bills(id) ON DELETE CASCADE,
    CONSTRAINT fk_billlines_item FOREIGN KEY (item_id) REFERENCES items(id),
    CONSTRAINT fk_billlines_account FOREIGN KEY (account_id) REFERENCES accounts(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS payments (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    payment_no INT UNSIGNED NOT NULL,
    customer_id INT UNSIGNED NOT NULL,
    date DATE NOT NULL,
    method ENUM('check','cash','card','bank_transfer','other') NOT NULL DEFAULT 'check',
    reference VARCHAR(120) NOT NULL DEFAULT '',
    account_id INT UNSIGNED NOT NULL,
    amount BIGINT NOT NULL,
    journal_entry_id INT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_payments_no (payment_no),
    KEY idx_payments_customer (customer_id),
    CONSTRAINT fk_payments_customer FOREIGN KEY (customer_id) REFERENCES customers(id),
    CONSTRAINT fk_payments_account FOREIGN KEY (account_id) REFERENCES accounts(id),
    CONSTRAINT fk_payments_entry FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id),
    CONSTRAINT chk_payments_amount CHECK (amount > 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS payment_applications (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    payment_id INT UNSIGNED NOT NULL,
    invoice_id INT UNSIGNED NOT NULL,
    amount BIGINT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_payapp_payment (payment_id),
    KEY idx_payapp_invoice (invoice_id),
    CONSTRAINT fk_payapp_payment FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE,
    CONSTRAINT fk_payapp_invoice FOREIGN KEY (invoice_id) REFERENCES invoices(id),
    CONSTRAINT chk_payapp_amount CHECK (amount > 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS bill_payments (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    payment_no INT UNSIGNED NOT NULL,
    vendor_id INT UNSIGNED NOT NULL,
    date DATE NOT NULL,
    method ENUM('check','cash','card','bank_transfer','other') NOT NULL DEFAULT 'check',
    reference VARCHAR(120) NOT NULL DEFAULT '',
    account_id INT UNSIGNED NOT NULL,
    amount BIGINT NOT NULL,
    journal_entry_id INT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bill_payments_no (payment_no),
    KEY idx_bill_payments_vendor (vendor_id),
    CONSTRAINT fk_bill_payments_vendor FOREIGN KEY (vendor_id) REFERENCES vendors(id),
    CONSTRAINT fk_bill_payments_account FOREIGN KEY (account_id) REFERENCES accounts(id),
    CONSTRAINT fk_bill_payments_entry FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id),
    CONSTRAINT chk_bill_payments_amount CHECK (amount > 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS bill_payment_applications (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bill_payment_id INT UNSIGNED NOT NULL,
    bill_id INT UNSIGNED NOT NULL,
    amount BIGINT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_billpayapp_payment (bill_payment_id),
    KEY idx_billpayapp_bill (bill_id),
    CONSTRAINT fk_billpayapp_payment FOREIGN KEY (bill_payment_id) REFERENCES bill_payments(id) ON DELETE CASCADE,
    CONSTRAINT fk_billpayapp_bill FOREIGN KEY (bill_id) REFERENCES bills(id),
    CONSTRAINT chk_billpayapp_amount CHECK (amount > 0)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ---------------------------------------------------------------- SP5 import
  `CREATE TABLE IF NOT EXISTS import_batches (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    format VARCHAR(20) NOT NULL,
    filename VARCHAR(255) NOT NULL DEFAULT '',
    summary JSON NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ------------------------------------------------------ SP6: audit & banking
  `CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NULL,
    user_name VARCHAR(120) NOT NULL DEFAULT '',
    user_email VARCHAR(190) NOT NULL DEFAULT '',
    action VARCHAR(60) NOT NULL,
    entity_type VARCHAR(60) NOT NULL DEFAULT '',
    entity_id VARCHAR(60) NOT NULL DEFAULT '',
    summary VARCHAR(500) NOT NULL DEFAULT '',
    details JSON NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_audit_created (created_at),
    KEY idx_audit_entity (entity_type, entity_id),
    KEY idx_audit_action (action),
    KEY idx_audit_user (user_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS bank_reconciliations (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    account_id INT UNSIGNED NOT NULL,
    statement_date DATE NOT NULL,
    statement_balance BIGINT NOT NULL,
    beginning_balance BIGINT NOT NULL DEFAULT 0,
    status ENUM('completed') NOT NULL DEFAULT 'completed',
    created_by INT UNSIGNED NULL,
    completed_by INT UNSIGNED NULL,
    completed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_recon_account (account_id, statement_date),
    CONSTRAINT fk_recon_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS bank_reconciliation_items (
    reconciliation_id INT UNSIGNED NOT NULL,
    journal_line_id INT UNSIGNED NOT NULL,
    PRIMARY KEY (reconciliation_id, journal_line_id),
    UNIQUE KEY uq_recon_item_line (journal_line_id),
    CONSTRAINT fk_recon_items_recon FOREIGN KEY (reconciliation_id) REFERENCES bank_reconciliations(id) ON DELETE CASCADE,
    CONSTRAINT fk_recon_items_line FOREIGN KEY (journal_line_id) REFERENCES journal_lines(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ------------------------------------------------ SP6: file attachments
  `CREATE TABLE IF NOT EXISTS attachments (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(40) NOT NULL,
    entity_id INT UNSIGNED NOT NULL,
    filename VARCHAR(200) NOT NULL,
    stored_name VARCHAR(120) NOT NULL,
    mime_type VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INT UNSIGNED NOT NULL DEFAULT 0,
    uploaded_by INT UNSIGNED NULL,
    uploaded_by_name VARCHAR(120) NOT NULL DEFAULT '',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_attachments_entity (entity_type, entity_id),
    UNIQUE KEY uq_attachments_stored (stored_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// Default payment terms seeded on first run.
export const DEFAULT_TERMS = [
  { name: 'Due on receipt', dueDays: 0 },
  { name: 'Net 15', dueDays: 15 },
  { name: 'Net 30', dueDays: 30 },
  { name: 'Net 60', dueDays: 60 },
];

// Document numbering starts at 1001 for each transaction type.
export const DEFAULT_DOC_COUNTERS = [
  { kind: 'invoice', nextNo: 1001 },
  { kind: 'credit_memo', nextNo: 1001 },
  { kind: 'bill', nextNo: 1001 },
  { kind: 'payment', nextNo: 1001 },
  { kind: 'bill_payment', nextNo: 1001 },
];

// Standard QuickBooks-like default chart of accounts.
export const DEFAULT_ACCOUNTS = [
  // Assets
  { number: '1000', name: 'Checking', type: 'asset', subtype: 'bank' },
  { number: '1010', name: 'Savings', type: 'asset', subtype: 'bank' },
  { number: '1100', name: 'Accounts Receivable', type: 'asset', subtype: 'ar' },
  { number: '1200', name: 'Inventory', type: 'asset', subtype: 'other_current_asset' },
  { number: '1300', name: 'Prepaid Expenses', type: 'asset', subtype: 'other_current_asset' },
  { number: '1400', name: 'Undeposited Funds', type: 'asset', subtype: 'other_current_asset' },
  { number: '1500', name: 'Equipment', type: 'asset', subtype: 'fixed_asset' },
  { number: '1510', name: 'Accumulated Depreciation', type: 'asset', subtype: 'fixed_asset' },
  // Liabilities
  { number: '2000', name: 'Accounts Payable', type: 'liability', subtype: 'ap' },
  { number: '2100', name: 'Sales Tax Payable', type: 'liability', subtype: 'other_current_liability' },
  { number: '2200', name: 'Payroll Liabilities', type: 'liability', subtype: 'other_current_liability' },
  { number: '2300', name: 'Credit Card', type: 'liability', subtype: 'credit_card' },
  { number: '2500', name: 'Notes Payable', type: 'liability', subtype: 'long_term_liability' },
  // Equity
  { number: '3000', name: "Owner's Equity", type: 'equity', subtype: 'equity' },
  { number: '3100', name: 'Retained Earnings', type: 'equity', subtype: 'equity' },
  { number: '3200', name: "Owner's Draw", type: 'equity', subtype: 'equity' },
  // Income
  { number: '4000', name: 'Sales Income', type: 'income', subtype: 'income' },
  { number: '4100', name: 'Services Income', type: 'income', subtype: 'income' },
  { number: '4200', name: 'Shipping Income', type: 'income', subtype: 'income' },
  { number: '4900', name: 'Other Income', type: 'income', subtype: 'other_income' },
  // Expenses
  { number: '5000', name: 'Cost of Goods Sold', type: 'expense', subtype: 'cogs' },
  { number: '6000', name: 'Advertising', type: 'expense', subtype: 'expense' },
  { number: '6100', name: 'Bank Fees', type: 'expense', subtype: 'expense' },
  { number: '6200', name: 'Insurance', type: 'expense', subtype: 'expense' },
  { number: '6300', name: 'Office Supplies', type: 'expense', subtype: 'expense' },
  { number: '6400', name: 'Rent', type: 'expense', subtype: 'expense' },
  { number: '6500', name: 'Salaries', type: 'expense', subtype: 'expense' },
  { number: '6600', name: 'Utilities', type: 'expense', subtype: 'expense' },
  { number: '6700', name: 'Travel', type: 'expense', subtype: 'expense' },
  { number: '6900', name: 'Depreciation', type: 'expense', subtype: 'expense' },
];

/**
 * Create a MySQL connection pool and make sure schema + seed data exist.
 * @param {ReturnType<typeof loadConfig>} [config]
 * @returns {Promise<import('mysql2/promise').Pool>}
 */
export async function openDb(config = loadConfig()) {
  const pool = mysql.createPool({
    host: config.mysql.host,
    port: config.mysql.port,
    user: config.mysql.user,
    password: config.mysql.password,
    database: config.mysql.database,
    waitForConnections: true,
    connectionLimit: 5,
    dateStrings: true,
    decimalNumbers: true,
    charset: 'utf8mb4_unicode_ci',
  });

  // Fail fast with a clear message if the server/database is unreachable.
  try {
    await pool.query('SELECT 1');
  } catch (err) {
    await pool.end().catch(() => {});
    throw new Error(
      `Could not connect to MySQL at ${config.mysql.host}:${config.mysql.port}/${config.mysql.database}: ${err.message}`
    );
  }

  await migrate(pool);
  await seed(pool);
  return pool;
}

export async function migrate(pool) {
  for (const ddl of SCHEMA) await pool.query(ddl);
  // Additive migrations for databases created by earlier versions.
  await ensureColumn(pool, 'journal_entries', 'voided_at', 'DATETIME NULL');
  await ensureColumn(pool, 'journal_entries', 'voided_by', 'INT UNSIGNED NULL');
  await ensureColumn(pool, 'journal_entries', 'reversal_entry_id', 'INT UNSIGNED NULL');
  await ensureColumn(pool, 'journal_entries', 'reverses_entry_id', 'INT UNSIGNED NULL');
}

async function ensureColumn(pool, table, column, ddl) {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (Number(rows[0].n) === 0) await pool.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`);
}

export async function seed(pool) {
  const [companyRows] = await pool.query('SELECT id FROM company WHERE id = 1');
  if (companyRows.length === 0) {
    await pool.query(
      'INSERT INTO company (id, name, legal_name, address, fiscal_year_start_month, currency) VALUES (1, ?, ?, ?, ?, ?)',
      ['My Company', '', '', 1, 'USD']
    );
  }

  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM accounts');
  if (Number(n) === 0) {
    const values = DEFAULT_ACCOUNTS.map((a) => [a.number, a.name, a.type, a.subtype]);
    await pool.query(
      'INSERT INTO accounts (number, name, type, subtype) VALUES ?',
      [values]
    );
  }

  const [[{ n: termCount }]] = await pool.query('SELECT COUNT(*) AS n FROM payment_terms');
  if (Number(termCount) === 0) {
    const values = DEFAULT_TERMS.map((t) => [t.name, t.dueDays]);
    await pool.query('INSERT INTO payment_terms (name, due_days) VALUES ?', [values]);
  }

  // Counters are inserted idempotently; existing counters keep their position.
  const counterValues = DEFAULT_DOC_COUNTERS.map((c) => [c.kind, c.nextNo]);
  await pool.query('INSERT IGNORE INTO doc_counters (kind, next_no) VALUES ?', [counterValues]);
}
