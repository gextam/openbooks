// OpenBooks — QuickBooks import parsing and column-mapping helpers (SP5).
// Pure functions only (no database access). The service layer wires these to MySQL.

// ------------------------------------------------------------------ metadata
export const IMPORT_FORMATS = [
  { value: 'iif', label: 'QuickBooks Desktop (IIF)' },
  { value: 'csv', label: 'QuickBooks Online (CSV)' },
];

export const IMPORT_KINDS = [
  { value: 'accounts', label: 'Chart of accounts' },
  { value: 'customers', label: 'Customers' },
  { value: 'vendors', label: 'Vendors' },
  { value: 'items', label: 'Products & services' },
  { value: 'journal', label: 'Journal entries' },
];

// Target fields per CSV import kind and the header aliases used for auto-mapping.
export const IMPORT_FIELDS = {
  accounts: [
    { key: 'name', label: 'Account name', required: true, aliases: ['account name', 'account', 'name', 'full name'] },
    { key: 'number', label: 'Account number', required: false, aliases: ['account number', 'account no', 'account #', 'acct no', 'acct num', 'number'] },
    { key: 'type', label: 'Account type', required: true, aliases: ['account type', 'qb type', 'account type (qb)', 'type', 'detail type'] },
    { key: 'subtype', label: 'Detail type', required: false, aliases: ['detail type', 'subtype', 'account detail type'] },
    { key: 'description', label: 'Description', required: false, aliases: ['description', 'desc', 'memo'] },
    { key: 'isActive', label: 'Active', required: false, aliases: ['active', 'is active', 'status'] },
  ],
  customers: [
    { key: 'name', label: 'Customer name', required: true, aliases: ['customer name', 'customer', 'display name', 'name'] },
    { key: 'companyName', label: 'Company name', required: false, aliases: ['company name', 'company', 'companyname'] },
    { key: 'email', label: 'Email', required: false, aliases: ['email', 'email address', 'e-mail'] },
    { key: 'phone', label: 'Phone', required: false, aliases: ['phone number', 'phone', 'phone1', 'telephone', 'mobile'] },
    { key: 'terms', label: 'Payment terms', required: false, aliases: ['payment terms', 'terms', 'terms name'] },
    { key: 'billingAddress', label: 'Billing address', required: false, aliases: ['billing address', 'billing address 1', 'bill to', 'address'] },
    { key: 'shippingAddress', label: 'Shipping address', required: false, aliases: ['shipping address', 'shipping address 1', 'ship to'] },
    { key: 'notes', label: 'Notes', required: false, aliases: ['notes', 'note', 'memo'] },
    { key: 'isActive', label: 'Active', required: false, aliases: ['active', 'is active', 'status'] },
  ],
  vendors: [
    { key: 'name', label: 'Vendor name', required: true, aliases: ['vendor name', 'vendor', 'supplier', 'display name', 'name'] },
    { key: 'companyName', label: 'Company name', required: false, aliases: ['company name', 'company', 'companyname'] },
    { key: 'email', label: 'Email', required: false, aliases: ['email', 'email address', 'e-mail'] },
    { key: 'phone', label: 'Phone', required: false, aliases: ['phone number', 'phone', 'phone1', 'telephone', 'mobile'] },
    { key: 'terms', label: 'Payment terms', required: false, aliases: ['payment terms', 'terms', 'terms name'] },
    { key: 'address', label: 'Address', required: false, aliases: ['address', 'billing address', 'billing address 1', 'address 1'] },
    { key: 'notes', label: 'Notes', required: false, aliases: ['notes', 'note', 'memo'] },
    { key: 'isActive', label: 'Active', required: false, aliases: ['active', 'is active', 'status'] },
  ],
  items: [
    { key: 'name', label: 'Item name', required: true, aliases: ['product/service name', 'product service name', 'item name', 'item', 'product name', 'service name', 'name'] },
    { key: 'type', label: 'Type', required: false, aliases: ['type', 'item type', 'product/service type', 'product service type'] },
    { key: 'sku', label: 'SKU', required: false, aliases: ['sku', 'item sku', 'product code'] },
    { key: 'description', label: 'Description', required: false, aliases: ['sales description', 'description', 'desc'] },
    { key: 'unitPrice', label: 'Sales price', required: false, aliases: ['sales price', 'unit price', 'price', 'rate', 'sales rate'] },
    { key: 'cost', label: 'Purchase cost', required: false, aliases: ['purchase cost', 'unit cost', 'cost'] },
    { key: 'incomeAccount', label: 'Income account', required: false, aliases: ['income account', 'income account name', 'sales account'] },
    { key: 'expenseAccount', label: 'Expense / COGS account', required: false, aliases: ['expense account', 'expense/cogs account', 'expense cogs account', 'cogs account', 'purchase account'] },
    { key: 'taxCode', label: 'Tax code', required: false, aliases: ['tax code', 'tax name', 'sales tax', 'tax'] },
    { key: 'isActive', label: 'Active', required: false, aliases: ['active', 'is active', 'status'] },
  ],
  journal: [
    { key: 'group', label: 'Journal no. / reference (groups lines)', required: false, aliases: ['journal no', 'journal number', 'entry no', 'entry number', 'reference', 'ref', 'docnum', 'num'] },
    { key: 'date', label: 'Date', required: true, aliases: ['date', 'journal date', 'transaction date'] },
    { key: 'account', label: 'Account', required: true, aliases: ['account', 'account name', 'account number', 'acct'] },
    { key: 'debit', label: 'Debit', required: false, aliases: ['debit', 'debits'] },
    { key: 'credit', label: 'Credit', required: false, aliases: ['credit', 'credits'] },
    { key: 'description', label: 'Line description', required: false, aliases: ['line description', 'description', 'split description', 'memo/description'] },
    { key: 'memo', label: 'Entry memo', required: false, aliases: ['entry memo', 'memo', 'journal memo'] },
    { key: 'name', label: 'Name', required: false, aliases: ['name', 'customer/vendor', 'customer vendor', 'entity', 'payee'] },
  ],
};

export const IMPORT_KIND_LABELS = Object.fromEntries(IMPORT_KINDS.map((k) => [k.value, k.label]));

export function importFieldsFor(kind) {
  return IMPORT_FIELDS[kind] || [];
}

// ------------------------------------------------------------------- headers
export function normalizeHeader(value) {
  return String(value ?? '')
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function autoMapFields(kind, headers) {
  const fields = importFieldsFor(kind);
  const mapping = {};
  if (!fields.length) return mapping;
  const normalized = headers.map((h) => ({ header: h, norm: normalizeHeader(h) }));
  const used = new Set();
  for (const field of fields) {
    for (const alias of field.aliases) {
      const want = normalizeHeader(alias);
      const hit = normalized.find((h) => h.norm === want && !used.has(h.header));
      if (hit) {
        mapping[field.key] = hit.header;
        used.add(hit.header);
        break;
      }
    }
  }
  return mapping;
}

export function detectCsvKind(headers) {
  const norms = new Set(headers.map(normalizeHeader));
  const hasAny = (aliases) => aliases.some((a) => norms.has(normalizeHeader(a)));
  const has = (name) => norms.has(normalizeHeader(name));

  // Journal: account + debit/credit + date
  if (has('account') || has('account name') || has('account number')) {
    if ((has('debit') || has('credit')) && has('date')) return 'journal';
  }
  // Chart of accounts: an account type column
  if (hasAny(['account type', 'qb type', 'account type (qb)', 'detail type']) &&
      hasAny(['account name', 'account', 'name'])) {
    return 'accounts';
  }
  // Products/services: item name + price/income account/type
  if (hasAny(['product/service name', 'product service name', 'item name', 'item', 'sku']) &&
      !hasAny(['customer', 'customer name', 'vendor', 'vendor name']) &&
      hasAny(['sales price', 'price', 'rate', 'income account', 'purchase cost', 'type'])) {
    return 'items';
  }
  if (hasAny(['vendor name', 'vendor', 'supplier'])) return 'vendors';
  if (hasAny(['customer name', 'customer'])) return 'customers';
  // Loose matches: "Name" + a price / income-account header
  if (has('name') && hasAny(['sales price', 'price', 'income account', 'purchase cost'])) return 'items';
  if (hasAny(['journal no', 'journal number', 'entry no']) && (has('debit') || has('credit'))) return 'journal';
  if (has('name') && has('type')) return 'accounts';
  return null;
}

// ----------------------------------------------------------------------- CSV
export function detectDelimiter(text) {
  const firstLine = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => l.trim()) || '';
  const counts = { ',': 0, '\t': 0, ';': 0 };
  let inQuotes = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch in counts) counts[ch]++;
  }
  let best = ',';
  for (const d of [',', '\t', ';']) if (counts[d] > counts[best]) best = d;
  return best;
}

function dedupeHeaders(rawHeaders) {
  const seen = new Map();
  return rawHeaders.map((raw, i) => {
    let name = String(raw ?? '').trim();
    if (!name) name = `Column ${i + 1}`;
    const key = name.toLowerCase();
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    return n === 1 ? name : `${name} (${n})`;
  });
}

/**
 * Parse CSV text (RFC 4180-style: quoted fields, escaped quotes, embedded newlines).
 * Returns headers, row objects keyed by header, source line numbers and warnings.
 */
export function parseCsv(text, forcedDelimiter) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const delimiter = forcedDelimiter || detectDelimiter(src);
  const warnings = [];
  const rawRows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let lineNo = 1;
  let rowLine = 1;

  const pushRow = () => {
    rawRows.push({ line: rowLine, cells: row });
    row = [];
    field = '';
  };

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += c;
        if (c === '\n') lineNo++;
      }
      continue;
    }
    if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      field = '';
      pushRow();
      lineNo++;
      rowLine = lineNo;
    } else if (c === '\r') {
      if (src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      pushRow();
      lineNo++;
      rowLine = lineNo;
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    pushRow();
  }
  if (inQuotes) warnings.push('The file ends inside a quoted field; check for a missing closing quote.');

  const nonEmpty = rawRows.filter((r) => r.cells.some((c) => String(c).trim() !== ''));
  if (!nonEmpty.length) return { headers: [], rows: [], delimiter, warnings };

  const headers = dedupeHeaders(nonEmpty[0].cells);
  const rows = [];
  for (let r = 1; r < nonEmpty.length; r++) {
    const { line, cells } = nonEmpty[r];
    const values = {};
    for (let i = 0; i < headers.length; i++) values[headers[i]] = String(cells[i] ?? '');
    if (cells.slice(headers.length).some((c) => String(c).trim() !== '')) {
      warnings.push(`Line ${line}: row has more values than headers; extra values were ignored.`);
    }
    rows.push({ line, values });
  }
  return { headers, rows, delimiter, warnings };
}

// ----------------------------------------------------------------------- IIF
function splitIifLine(line) {
  const out = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === '\t') {
      out.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  out.push(field);
  return out;
}

const IIF_SECTION_KINDS = {
  TERMS: 'terms',
  ACCNT: 'accounts',
  CUST: 'customers',
  VEND: 'vendors',
  ITEM: 'items',
  INVITEM: 'items',
};

// Standard IIF sections that are safe to ignore without a warning.
const IIF_IGNORED = new Set(['HDR', 'CLASS', 'PAYMENT', 'SHIPMETH', 'SALESTAX', 'PRICELEVEL', 'EMP', 'OTHERNAME', 'BILLADDR', 'SHIPADDR']);

/**
 * Parse a QuickBooks Desktop IIF file into normalized sections:
 *   terms, accounts, customers, vendors, items and journal ({ values, lines }).
 * TRNS/SPL pairs are collected into journal transactions until ENDTRNS.
 */
export function parseIif(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const rawLines = src.split(/\r?\n/);
  const headersByType = new Map();
  const sections = new Map();
  const warnings = [];
  let trnsHeaders = null;
  let splHeaders = null;
  let txn = null;
  const warnedSections = new Set();

  const sectionFor = (kind) => {
    if (!sections.has(kind)) sections.set(kind, { kind, headers: [], rows: [] });
    return sections.get(kind);
  };

  const mapCells = (headers, cells) => {
    const values = {};
    if (!headers) return values;
    for (let i = 0; i < headers.length; i++) {
      const key = headers[i];
      if (!key) continue;
      values[key] = String(cells[i] ?? '');
    }
    return values;
  };

  const flushTxn = () => {
    if (!txn) return;
    const sec = sectionFor('journal');
    sec.rows.push({ line: txn.line, values: txn.values, lines: txn.lines });
    txn = null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (!raw.trim()) continue;
    const cells = splitIifLine(raw);
    const rec = (cells[0] || '').trim();
    const recUpper = rec.toUpperCase();
    if (!recUpper) continue;

    if (recUpper.startsWith('!')) {
      const type = recUpper.slice(1).trim();
      const headers = cells.slice(1).map((h) => h.trim().toUpperCase());
      if (type === 'TRNS') trnsHeaders = headers;
      else if (type === 'SPL') splHeaders = headers;
      else if (type === 'ENDTRNS') { /* header marker is harmless */ }
      else if (IIF_SECTION_KINDS[type] || IIF_IGNORED.has(type)) headersByType.set(type, headers);
      else if (!warnedSections.has(type)) {
        warnedSections.add(type);
        warnings.push(`IIF section "!${type}" is not supported and was ignored.`);
      }
      continue;
    }

    if (recUpper === 'ENDTRNS' || recUpper === '!ENDTRNS') { flushTxn(); continue; }

    if (recUpper === 'TRNS') {
      flushTxn();
      if (!trnsHeaders) { warnings.push(`Line ${i + 1}: TRNS row has no !TRNS header; ignored.`); continue; }
      txn = { line: i + 1, values: mapCells(trnsHeaders, cells.slice(1)), lines: [] };
      continue;
    }
    if (recUpper === 'SPL') {
      if (!txn) { warnings.push(`Line ${i + 1}: SPL row without a TRNS row; ignored.`); continue; }
      if (!splHeaders) { warnings.push(`Line ${i + 1}: SPL row has no !SPL header; ignored.`); continue; }
      txn.lines.push({ line: i + 1, values: mapCells(splHeaders, cells.slice(1)) });
      continue;
    }

    const kind = IIF_SECTION_KINDS[recUpper];
    if (!kind) {
      if (!IIF_IGNORED.has(recUpper) && !warnedSections.has(recUpper)) {
        warnedSections.add(recUpper);
        warnings.push(`Line ${i + 1}: unsupported IIF record "${recUpper}" was ignored.`);
      }
      continue;
    }
    const headers = headersByType.get(recUpper);
    if (!headers) {
      warnings.push(`Line ${i + 1}: found ${recUpper} rows without a !${recUpper} header; ignored.`);
      continue;
    }
    const sec = sectionFor(kind);
    if (!sec.headers.length) sec.headers = headers;
    sec.rows.push({ line: i + 1, values: mapCells(headers, cells.slice(1)) });
  }
  flushTxn();

  const ordered = ['terms', 'accounts', 'customers', 'vendors', 'items', 'journal']
    .map((k) => sections.get(k))
    .filter(Boolean);
  return { sections: ordered, warnings };
}

// -------------------------------------------------------------- value parsing
export function parseBool(value) {
  const s = normalizeHeader(value);
  if (!s) return null;
  if (['n', 'no', 'false', '0', 'inactive', 'disabled', 'deleted'].includes(s)) return false;
  if (['y', 'yes', 'true', '1', 'active', 'enabled'].includes(s)) return true;
  return null;
}

function makeIsoDate(y, m, d) {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

/** Accepts YYYY-MM-DD, YYYY/MM/DD, M/D/YYYY and M/D/YY (QuickBooks US format). */
export function parseImportDate(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim().replace(/^['"]|['"]$/g, '');
  if (!s) return null;
  let m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/.exec(s))) return makeIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  if ((m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(s))) return makeIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) return makeIsoDate(Number(m[3]), Number(m[1]), Number(m[2]));
  if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(s))) return makeIsoDate(2000 + Number(m[3]), Number(m[1]), Number(m[2]));
  return null;
}

/**
 * Parse a money value to integer cents. Returns null for blank, NaN for invalid,
 * negative cents when the source is negative (parentheses, leading/trailing minus).
 */
export function parseCents(value) {
  if (value === null || value === undefined) return null;
  let s = String(value).trim();
  if (!s) return null;
  let neg = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    neg = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[$,\s]/g, '').replace(/^USD/i, '');
  if (s.endsWith('-')) { neg = true; s = s.slice(0, -1); }
  let sign = 1;
  if (s.startsWith('-')) { sign = -1; s = s.slice(1); }
  else if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return (neg ? -1 : 1) * sign * Math.round(n * 100);
}

// -------------------------------------------------------------- type mapping
const ACCOUNT_TYPE_ALIASES = new Map([
  // assets
  ['asset', ['asset', 'other_asset']],
  ['assets', ['asset', 'other_asset']],
  ['bank', ['asset', 'bank']],
  ['checking', ['asset', 'bank']],
  ['savings', ['asset', 'bank']],
  ['cash on hand', ['asset', 'bank']],
  ['undeposited funds', ['asset', 'other_current_asset']],
  ['accounts receivable', ['asset', 'ar']],
  ['accounts receivable a r', ['asset', 'ar']],
  ['ar', ['asset', 'ar']],
  ['a r', ['asset', 'ar']],
  ['other current asset', ['asset', 'other_current_asset']],
  ['other current assets', ['asset', 'other_current_asset']],
  ['ocasset', ['asset', 'other_current_asset']],
  ['inventory', ['asset', 'other_current_asset']],
  ['prepaid expenses', ['asset', 'other_current_asset']],
  ['fixed asset', ['asset', 'fixed_asset']],
  ['fixed assets', ['asset', 'fixed_asset']],
  ['other fixed assets', ['asset', 'fixed_asset']],
  ['fixasset', ['asset', 'fixed_asset']],
  ['accumulated depreciation', ['asset', 'fixed_asset']],
  ['accumulated amortization', ['asset', 'fixed_asset']],
  ['property plant and equipment', ['asset', 'fixed_asset']],
  ['furniture and fixtures', ['asset', 'fixed_asset']],
  ['machinery and equipment', ['asset', 'fixed_asset']],
  ['leasehold improvements', ['asset', 'fixed_asset']],
  ['vehicles', ['asset', 'fixed_asset']],
  ['buildings', ['asset', 'fixed_asset']],
  ['land', ['asset', 'fixed_asset']],
  ['other asset', ['asset', 'other_asset']],
  ['other assets', ['asset', 'other_asset']],
  ['uncategorized asset', ['asset', 'other_asset']],
  ['oasset', ['asset', 'other_asset']],
  // liabilities
  ['liability', ['liability', 'other_current_liability']],
  ['liabilities', ['liability', 'other_current_liability']],
  ['accounts payable', ['liability', 'ap']],
  ['accounts payable a p', ['liability', 'ap']],
  ['ap', ['liability', 'ap']],
  ['a p', ['liability', 'ap']],
  ['credit card', ['liability', 'credit_card']],
  ['credit cards', ['liability', 'credit_card']],
  ['ccard', ['liability', 'credit_card']],
  ['other current liability', ['liability', 'other_current_liability']],
  ['other current liabilities', ['liability', 'other_current_liability']],
  ['line of credit', ['liability', 'other_current_liability']],
  ['payroll liabilities', ['liability', 'other_current_liability']],
  ['sales tax payable', ['liability', 'other_current_liability']],
  ['sales taxes payable', ['liability', 'other_current_liability']],
  ['ocliab', ['liability', 'other_current_liability']],
  ['long term liability', ['liability', 'long_term_liability']],
  ['long term liabilities', ['liability', 'long_term_liability']],
  ['other long term liability', ['liability', 'long_term_liability']],
  ['other long term liabilities', ['liability', 'long_term_liability']],
  ['ltliab', ['liability', 'long_term_liability']],
  ['notes payable', ['liability', 'long_term_liability']],
  ['loan', ['liability', 'long_term_liability']],
  ['loans', ['liability', 'long_term_liability']],
  // equity
  ['equity', ['equity', 'equity']],
  ['owners equity', ['equity', 'equity']],
  ['owner s equity', ['equity', 'equity']],
  ['partner s equity', ['equity', 'equity']],
  ['retained earnings', ['equity', 'equity']],
  ['opening balance equity', ['equity', 'equity']],
  ['partners equity', ['equity', 'equity']],
  // income
  ['income', ['income', 'income']],
  ['inc', ['income', 'income']],
  ['sales of product income', ['income', 'income']],
  ['services', ['income', 'income']],
  ['service fee income', ['income', 'income']],
  ['discounts refunds given', ['income', 'income']],
  ['other primary income', ['income', 'income']],
  ['uncategorized income', ['income', 'income']],
  ['other income', ['income', 'other_income']],
  ['other business income', ['income', 'other_income']],
  ['oinc', ['income', 'other_income']],
  // expense
  ['expense', ['expense', 'expense']],
  ['expenses', ['expense', 'expense']],
  ['exp', ['expense', 'expense']],
  ['uncategorized expense', ['expense', 'expense']],
  ['cost of goods sold', ['expense', 'cogs']],
  ['cogs', ['expense', 'cogs']],
  ['other expense', ['expense', 'other_expense']],
  ['other expenses', ['expense', 'other_expense']],
  ['other business expense', ['expense', 'other_expense']],
  ['oexp', ['expense', 'other_expense']],
]);

const DEFAULT_SUBTYPES = {
  asset: 'other_asset',
  liability: 'other_current_liability',
  equity: 'equity',
  income: 'income',
  expense: 'expense',
};

/** Map a QuickBooks type name/code ("BANK", "Accounts Receivable", "INC", …) to { type, subtype }. */
export function accountTypeFromQuickBooks(value) {
  const key = normalizeHeader(value);
  if (!key) return null;
  const hit = ACCOUNT_TYPE_ALIASES.get(key);
  return hit ? { type: hit[0], subtype: hit[1] } : null;
}

export function defaultSubtypeFor(type) {
  return DEFAULT_SUBTYPES[type] || null;
}

/**
 * Combine an account-type value and an optional detail-type value into our
 * { type, subtype }. Returns null when neither is recognizable.
 */
export function mapAccountType(typeValue, detailValue) {
  const tKey = normalizeHeader(typeValue);
  const dKey = normalizeHeader(detailValue);
  if (!tKey && !dKey) return null;
  const t = accountTypeFromQuickBooks(typeValue);
  const d = accountTypeFromQuickBooks(detailValue);
  const base = t || d;
  if (!base) return null;
  const type = base.type;
  let subtype = base.subtype;
  let warning = null;
  if (t && d && d.type === type) subtype = d.subtype;
  else if (tKey && !t && d) warning = `Account type "${typeValue}" was not recognized; using ${type}.`;
  if (dKey && d && d.type !== type) {
    warning = `Detail type "${detailValue}" does not belong to ${type} accounts; using ${subtype}.`;
  }
  if (t && !subtype) subtype = defaultSubtypeFor(type);
  return { type, subtype, warning };
}

export function itemTypeFromQuickBooks(value) {
  const key = normalizeHeader(value);
  if (!key) return null;
  if (['service', 'services', 'serv'].includes(key)) return 'service';
  if ([
    'product', 'products', 'part', 'parts', 'inv', 'inventory', 'inventory part',
    'non inventory', 'non inventory part', 'noninventory', 'noninventorypart', 'noninv',
  ].includes(key)) return 'product';
  return null;
}
