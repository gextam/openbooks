# OpenBooks

A basic QuickBooks-style, double-entry accounting application. It is built as a set of
sub-projects so each slice can be delivered and verified on its own. The backend is a
zero-framework Node.js server backed by **MySQL**, with a vanilla JS single-page UI.

- **Demo:** https://openbooks.terrawire.com
- **Source:** https://github.com/gextam/openbooks (see the repository page for the latest link)
- **Local URL:** http://localhost:4317
- **Database:** MySQL at `66.94.123.79:3306`, database `ledgerlite` (user `ledgerlite`) — env-overridable
- **Runtime:** Node.js ≥ 22.5 (ESM, built-in `node:test`; only npm dependency is `mysql2`)

---

## Sub-project roadmap

| # | Sub-project | Scope | Status |
|---|-------------|-------|--------|
| **SP1** | **Core ledger** | Chart of accounts, double-entry general journal, trial balance, general ledger, dashboard, company settings | ✅ **Done** |
| **SP2** | **Lists & entities** | Customers, vendors, items (products/services), payment terms, sales tax codes | ✅ **Done** |
| **SP3** | **Transactions** | Invoices, sales receipts, bills, bill payments, customer payments, credit memos — each posts double-entry journals automatically | ✅ **Done** |
| **SP4** | **Financial reports** | Profit & Loss, Balance Sheet, A/R & A/P aging, cash-flow summary, CSV export | ✅ **Done** |
| **SP5** | **QuickBooks import** | Import existing installations: IIF files (QuickBooks Desktop exports), QBO-style CSV exports (lists + transactions), column mapping, dry-run preview, validation, duplicate handling | ✅ **Done** |
| **SP6** | **Banking & polish** | Bank reconciliation, audit trail & voiding, backup & restore, file attachments — ✅ delivered; multi-company — ⬜ planned | 🟡 **Partial** |

> SP6 has been delivered in slices: **bank reconciliation, audit trail/voiding, backup & restore and
> file attachments** are live (see the SP6 section below). Multi-company remains on the roadmap.
> Delivered ahead of SP6: the **start page** (two links: set up a new company, or import existing
> QuickBooks data) and the **new-company setup wizard** with its administrator account.

---

## SP1 — Core ledger (delivered)

**Chart of Accounts**
- 30-account QuickBooks-style default chart, seeded automatically on first run
- Account types: Asset, Liability, Equity, Income, Expense, with detail types (bank, A/R, A/P, credit card, fixed asset, COGS, …)
- Create, edit, deactivate, delete (blocked if the account has journal activity)
- Live account balances computed from posted entries

**General Journal**
- Balanced double-entry entries: date, reference, memo, unlimited lines with account, description, debit or credit
- Validation: ≥ 2 lines, each line one-sided, integer cents, debits = credits, active accounts only
- Sequential entry numbers, atomic posting (DB transaction), list/view/delete

**Reports**
- Trial Balance as of any date (debit/credit columns, totals, balanced indicator)
- General Ledger per account with date range, opening balance, running balance, closing balance

**Dashboard & settings**
- Cash & bank, assets, liabilities, equity, income, expenses, net income
- Accounting-equation check (Assets = Liabilities + Equity + Net Income)
- Company profile: name, legal name, address, fiscal-year start month, base currency

All amounts are stored as **integer cents** (`BIGINT`) to avoid floating-point errors.

---

## SP2 — Lists & entities (delivered)

**Payment terms**
- Seeded on first run: Due on receipt, Net 15, Net 30, Net 60
- Create / edit / delete (blocked while used by any customer or vendor); due days 0–365

**Sales tax codes**
- Name + rate in basis points (0–10000 = 0%–100%); unique names
- Add / edit / delete (blocked while used by any item); edited inline on the Settings page

**Customers & vendors**
- Customer: display name, company name, email, phone, payment terms, billing & shipping address, notes, active flag
- Vendor: display name, company name, email, phone, payment terms, address, notes, active flag
- Search filter, add/edit dialog, delete, email format validation, terms must exist

**Items (products & services)**
- Name, type (Service / Product), SKU, description, sales price, purchase cost, income account, expense/COGS account, tax code, active flag
- Income account must be an active **income** account; expense/COGS account must be expense or asset; amounts in cents; delete blocked once the item is used on an invoice, credit memo or bill (SP3)
- Search filter, add/edit dialog, delete

**UI**
- New tabs: Customers, Vendors, Items
- Settings page now also hosts inline editors for Payment terms and Sales tax codes

---

## SP3 — Transactions (delivered)

Every transaction document and its balanced double-entry journal entry are written atomically
(they succeed or fail together). Document-sourced entries are read-only in the general journal
and are reversed by deleting the document, not the entry.

**Document numbering**
- Sequential per kind via `doc_counters`: `INV-1001…` invoices, `CM-1001…` credit memos,
  `BILL-1001…` bills, `PMT-1001…` customer payments, `BP-1001…` bill payments (numbers are never reused)

**Invoices**
- Customer must be active; due date defaults from the customer's payment terms (override with an explicit date)
- Lines: item, description, quantity (up to 3 decimals), unit price (defaults to the item's price), tax code
  (defaults to the item's tax code while that code is active; blank = non-taxable)
- Line amount = quantity × unit price; sales tax = amount × rate rounded per line to the cent
- Auto-posted entry: **Dr Accounts Receivable (1100)** · Cr item income accounts · Cr Sales Tax Payable (2100)
- Balance = total − payments applied − credits applied; status `open` / `partial` / `paid`
- Delete allowed only while no payments or credits are applied (removes its journal entry)

**Credit memos**
- Same line entry as invoices for a customer; reduces what the customer owes
- Auto-posted entry: Dr item income accounts · Dr Sales Tax Payable (2100) · **Cr Accounts Receivable (1100)**
- Apply to one or more of the same customer's open invoices with `POST /api/credit-memos/:id/apply`
  (`{ allocations: [{ invoiceId, amount }] }`); unused credit stays available (`open` / `partial` / `applied`)
- Deleting a credit memo reverses its applications and reopens the affected invoices

**Bills**
- Vendor must be active; due date from the vendor's payment terms unless overridden
- Lines: expense or asset account (any active expense/asset account except A/R), optional item
  (defaults account/description/unit cost from the item's expense account, description and cost),
  description, quantity, unit cost
- Auto-posted entry: **Dr expense/asset accounts** · **Cr Accounts Payable (2000)**
- Balance = total − payments applied; status `open` / `partial` / `paid`; delete allowed only while unpaid

**Customer payments (received)**
- Customer, date, method (`check` / `cash` / `card` / `bank_transfer` / `other`), reference, deposit account
  (an active bank or other-asset account — A/R is rejected), amount
- Optional allocations to that customer's open invoices; anything not applied at receipt becomes
  **unapplied credit** that can be applied later with `POST /api/payments/:id/apply`
- Auto-posted entry: **Dr deposit account** · **Cr Accounts Receivable (1100)**
- Deleting a payment reverses its applications (reopening invoices) and removes its journal entry

**Bill payments**
- Vendor, date, method, reference, account paid from (bank/other asset), allocations across the vendor's open bills
- Must be fully allocated at creation; the payment amount is the sum of its allocations
- Auto-posted entry: **Dr Accounts Payable (2000)** · **Cr account paid from**
- Deleting a bill payment reopens the bills it paid

**Guard rails**
- Journal API entries are always posted as `source = manual`; document entries (`invoice`, `credit_memo`,
  `bill`, `payment`, `bill_payment`) cannot be deleted or spoofed through the journal API (HTTP 409)
- Customers with invoices/credit memos/payments and vendors with bills/bill payments cannot be deleted;
  items, tax codes and accounts used by transactions cannot be deleted
- Allocations must belong to the same customer/vendor, target open documents, and cannot exceed the
  document balance or the credit/payment available

**UI**
- New tabs: **Invoices** (sub-tabs Invoices / Credit memos), **Bills**, **Payments** (sub-tabs
  Customer payments / Bill payments)
- Entry dialogs with item autofill, add/remove lines, live totals and sales tax; payment dialogs list open
  documents with one-click fill (distribute oldest first / fill all); apply dialog chooses between a
  customer's open credit memos and unapplied payments
- View dialogs show document details, applied payments/credits and the auto-posted journal entry, with
  quick actions (Record payment, Pay bill, Apply credit/payment, Delete)
- Journal shows a source badge for auto-posted entries and hides Delete for them

---

## SP4 — Financial reports (delivered)

All statements are computed live from posted journal lines (no stored aggregates) and every report
can be downloaded as CSV by adding `format=csv` to its API URL.

**Profit & Loss** (`GET /api/reports/profit-and-loss?from=&to=`)
- Accrual basis, date range `from` → `to` (both inclusive). If omitted, `to` defaults to today and
  `from` to the start of the fiscal year containing `to` (per company fiscal-year start month)
- Sections: Income, Cost of goods sold (expense accounts with subtype COGS), gross profit, Expenses,
  net income; each with account number/name and section + grand totals

**Balance Sheet** (`GET /api/reports/balance-sheet?asOf=`)
- Assets, Liabilities, Equity as of a date (inclusive), plus **current earnings** (income − expenses
  through that date) folded into equity
- Totals for assets, liabilities, equity, equity incl. current earnings, and liabilities & equity,
  with a `balanced` check (Assets = Liabilities + Equity + Current earnings)

**A/R & A/P aging** (`GET /api/reports/ar-aging?asOf=` · `GET /api/reports/ap-aging?asOf=`)
- Open invoices / bills dated on or before `asOf`, grouped by customer / vendor and by days past due
  relative to the document's due date: **Current** (not yet due), **1–30**, **31–60**, **61–90**, **90+**
- Each row lists its open documents (number, dates, balance, days past due, bucket); totals row per bucket

**Cash-flow summary** (`GET /api/reports/cash-flow?from=&to=`)
- Bank accounts (asset, subtype `bank`): beginning cash (before `from`), ending cash (through `to`),
  net change, and inflows/outflows grouped by transaction source (customer receipts, invoices,
  credit memos, vendor bill payments, bills, manual entries)

**CSV export**
- Every report accepts `format=csv` (Trial Balance, General Ledger, Profit & Loss, Balance Sheet,
  A/R Aging, A/P Aging, Cash Flow) and returns `text/csv` with `Content-Disposition: attachment`
  and a dated filename; values are RFC-4180 quoted/escaped and money is formatted to 2 decimals

**UI**
- Reports tab is now sub-tabbed: Trial Balance, General Ledger, Profit & Loss, Balance Sheet,
  A/R Aging, A/P Aging, Cash Flow — each with date controls, Run report and an **Export CSV** button

---

## SP5 — QuickBooks import (delivered)

Bring existing QuickBooks lists and journals into OpenBooks. Importing is always two-step:
`preview` validates every row and writes nothing; `commit` re-plans the same file and writes
only the rows marked `create`. Everything is parsed in-process — no external converter.

**Supported sources**
- **QuickBooks Desktop (IIF)** — sections `!ACCNT` (accounts), `!TERMS` (payment terms), `!CUST`
  (customers), `!VEND` (vendors), `!ITEM` / `!INVITEM` (products & services), and `!TRNS` + `!SPL`
  transactions (journal entries; positive amount = debit, negative = credit, flushed at `ENDTRNS`).
  Other QuickBooks sections (`HDR`, `CLASS`, `PAYMENT`, `SALESTAX`, `PRICELEVEL`, `EMP`, `OTHERNAME`,
  address lists, …) are ignored with a warning for unknown sections
- **QuickBooks Online (CSV)** — lists (accounts, customers, vendors, items) and journal entries.
  Delimiter (comma/semicolon/tab) auto-detected, RFC-4180 quoting, BOM handling, duplicate/blank
  headers renamed or dropped, empty rows skipped. The data type is auto-detected from the header
  row (override via `kind`)

**Column mapping (CSV)**
- Target fields per import kind with header aliases (`autoMapFields`); anything not recognized stays
  unmapped and can be mapped explicitly with `mapping: { fieldKey: "CSV header" }` (empty string
  unmaps). Unknown header → 400. Mapping is returned in the preview so the UI can show selects
- Journal rows are grouped into entries by `Journal no. / reference` (or date + memo when absent);
  every line of a group must share the same date

**Validation** (per row, collected into `messages`)
- Dates (ISO / US / compact QB forms), integer cents (commas, `$`, parentheses negatives, trailing
  minus), non-negative prices/costs/debits/credits, one-sided lines (debit xor credit), debits =
  credits per entry, ≥ 2 lines
- Accounts: known QuickBooks account type / detail type mapped to OpenBooks types (`BANK` →
  asset/bank, `A/R`, `A/P`, `COGS`, `INC`, `EXP`, `EQ`, `OCA`, `OCL`, `CC`, `FA`, `OTHERINC`, …);
  duplicate account number auto-assigned by `suggestAccountNumber` (with a note)
- Customers/vendors: required name, email format; unknown payment term → warning, row imported
  without terms. Items: income account must be an active income account, expense account an
  active expense/asset account; unknown QuickBooks item type falls back to the name (`SERV` /
  `service` → service, `PART` / `inventory` / `non-inventory` → product)
- Journal lines: account must exist and be active; no negative amounts; balanced; date valid
- Fallback defaults for blank fields (optional): payment terms, income account, expense account,
  tax code — validated against live data

**Duplicate handling**
- Terms by name; accounts by number, then name; customers/vendors/items by case-insensitive name;
  journal entries by reference + date (or date + memo + total when no reference)
- Duplicates within the same file and against already-imported data are marked `skip` (with the
  reason) and never rewritten — existing records are left untouched
- Re-importing the same file is therefore idempotent (0 created, all skips/errors)

**Commit**
- Creates the planned terms and accounts first, reloads IDs, then customers/vendors/items, then
  posts each journal entry as a `manual` entry via the same balanced-entry engine (one atomic
  transaction per entry). Per-row failures are reported in `failures`; other rows still import
- Every commit is recorded in `import_batches` (format, filename, summary JSON, timestamp)

**Limits & safety**
- Content is sent as text in the JSON body (max 5,000,000 characters); money capped at
  $5,000,000 per item price and $10,000,000,000 per journal amount
- Preview truncates each section's row list at 200 rows for display (counts still cover every row)

**UI**
- New **Import** tab: format select (IIF / CSV), CSV data-type select (`Auto-detect`), file picker
  or paste area, **Load sample file** per format/type, fallback defaults panel, Preview and Import
  buttons with live status hint
- Preview panel: summary counts (to create / skipped / errors), parse warnings, column-mapping
  selects (re-runs preview on change), per-section tables showing action, record label, details and
  validation messages, truncation note
- After Import: result card with batch number and per-kind counts, preview refreshes (imported rows
  flip to skipped), and **Recent imports** history table

---

## Start page & new-company setup wizard

The main landing page (`http://localhost:4317`) shows just **two links**, and the main navigation
bar stays hidden until one is chosen:

1. **Set up a new company** — opens a 5-step wizard:
   - **Company** — company name (required), legal name, business address
   - **Administrator** — the first Admin user's name, email, password and confirmation; you are
     signed in as this user after setup
   - **Accounting** — fiscal year start month (1–12) and base currency (3-letter ISO code, with
     common currency suggestions); saved on the company profile
   - **Opening balances** (optional) — record a starting bank balance: deposit into Checking
     (`1000`) or Savings (`1010`), amount, as-of date. When enabled, a balanced `OPENING` journal
     entry is posted (debit bank, credit Owner's Equity `3000`)
   - **Review** — summary of the new company and, if the books already contain data, the list of
     records that will be deleted plus a required confirmation checkbox
2. **Import existing QuickBooks data** — after signing in (or creating the first administrator when
   the books have no users yet) opens the app on the **Import** tab (see SP5) so existing books can
   be brought in from IIF/CSV.

Creating a company runs in a single database transaction: existing books are cleared (sessions and
users, journal lines/entries, invoices, credit memos, bills, payments, bill payments and their
applications, items, customers, vendors, tax codes, payment terms, accounts, document counters,
import batches, company row), the standard chart of accounts (30 accounts), default payment terms
(4) and document counters (starting at 1001) are re-seeded, the wizard's company profile is saved,
the administrator user is created and the optional opening-balance entry is posted. The new admin
is signed in automatically and the app opens the Dashboard.

- **Safety:** `GET /api/company/setup` reports `hasExistingData` and per-record counts.
  `POST /api/company/setup` validates input first (400) and then returns **409** unless
  `confirmReplace: true` when existing data is present — nothing is deleted without confirmation.
  Counting includes accounts/payment terms that differ from the defaults.
- **Wizard state:** **← Back** keeps everything entered so far; **← Back to start** or clicking the
  OpenBooks brand abandons the wizard without touching the books.
- The brand in the top bar doubles as a home button: from any tab it returns to the start page and
  hides the navigation bar again.

---

## Users, roles & sign-in

OpenBooks requires a signed-in user for every book of accounts. Passwords are stored as salted
scrypt hashes; sessions use an HttpOnly, SameSite=Lax cookie (`ob_session`, 7-day expiry, `Secure`
when the request arrives over HTTPS / `X-Forwarded-Proto: https`). Session tokens are stored only as
SHA-256 hashes in the `sessions` table.

**Creating a company creates its admin:** the new-company wizard has an **Administrator** step
(name, email, password, confirm). Finishing the wizard clears any old books/users/sessions, creates
the company, creates that user with the `admin` role, signs them in automatically and opens the
Dashboard. Existing books created before user accounts existed show a **Create the administrator
account** screen the first time someone opens them (works only while the `users` table is empty).

**Roles**

| Role | Can do |
|------|--------|
| **Admin** | Everything: all books, reports, import, accounting settings, company profile, bank reconciliation, file attachments, audit log, **backup & restore**, **Users & Roles**, and creating/replacing a company |
| **Accountant** | All books, reports, import, accounting settings (terms, tax codes, accounts, company profile), bank reconciliation, file attachments and the **audit log** — no user management, no company setup, no backup/restore |
| **Bookkeeper** | Day-to-day lists (customers, vendors, items), journal (post, void and delete manual entries), invoices/credit memos, bills, payments, import, file attachments and bank reconciliation — no accounts/settings/company changes, no audit log, no user management or backup |
| **Viewer** | Read-only: all books and reports, dry-run import preview, reconciliation preview, view/download attachments; no create/edit/delete, no settings/audit/users tabs, no backup |

Role permissions are enforced server-side in `server/http.js` (HTTP 401 when signed out, 403 when
the role may not perform the action) and reflected in the UI (navigation tabs are hidden per role,
write buttons in page headers are hidden for viewers, `/api/users` is admin-only).

**User management (Admin → Users tab or `/api/users`)**
- List users with role, active status and last sign-in; role-permission cheat sheet
- **Add user**: name, email, role and password (min 8 chars) — new users can sign in immediately
- **Edit user**: name, email, role, active flag, optional new password (resets also sign the user out everywhere)
- **Deactivate / activate** or **delete** users (sessions are revoked; deleting yourself or the last
  active administrator is blocked; the last active admin cannot be demoted or deactivated)
- **Change password** (top bar): any signed-in user can change their own password (keeps the
  current session, revokes other sessions)
- **Sign out** (top bar): deletes the session and clears the cookie
- Sign-in endpoint has a small in-memory brute-force guard (15 failures per IP per 10 minutes → 429)

**Auth API**

| Method | Path | Body / notes |
|--------|------|--------------|
| GET | `/api/auth/me` | Public: `{ authenticated, user \| null, hasUsers }` |
| POST | `/api/auth/login` | `{ email, password }` → `{ user }` + `Set-Cookie: ob_session=…` |
| POST | `/api/auth/logout` | Clears the session and cookie |
| POST | `/api/auth/bootstrap` | First-run admin for existing books: `{ name, email, password }` → `{ user }` + cookie; 409 once any user exists |
| POST | `/api/auth/change-password` | `{ currentPassword, newPassword }` (authenticated) |
| GET | `/api/users` | Admin only: list users (never returns password hashes) |
| POST | `/api/users` | Admin only: `{ name, email, password, role }` |
| PUT | `/api/users/:id` | Admin only: `{ name?, email?, role?, isActive?, password? }` |
| DELETE | `/api/users/:id` | Admin only: delete a user (not yourself / not the last admin) |

Public (unauthenticated) endpoints are limited to `/api/auth/*` (except change-password),
`GET /api/meta`, `GET /api/company`, `GET /api/company/setup`, and `POST /api/company/setup` while
no users exist yet. `POST /api/company/setup` requires an admin session once users exist, and its
body includes `adminName`, `adminEmail`, `adminPassword`; it signs the new admin in by setting a
fresh session cookie. `companySetupInfo()` counts `extraUsers` (users beyond the starting admin)
as existing data that needs replace confirmation.

### Running behind Apache (https://openbooks.terrawire.com)

Production runs the Node server on `127.0.0.1:4317` behind Apache as a reverse proxy on the
`openbooks.terrawire.com` subdomain. Apache forwards `X-Forwarded-Proto: https` so the session
cookie gets the `Secure` flag; `/.well-known/` stays on Apache for SSL validation. The app code
lives in `/home/terrawire/public_html/openbooks` on the server.

---

## SP6 — Banking, audit & attachments (delivered)

SP6 adds bank reconciliation, an audit trail with journal voiding, admin-only backup & restore, and
file attachments. Multi-company remains planned.

### Bank reconciliation
- Reconcile any active **bank** account (asset account with detail type Bank, e.g. Checking/Savings)
  against a bank statement ending balance and date.
- The preview shows the **book balance** as of the statement date, the **beginning cleared balance**
  (lines cleared in earlier completed reconciliations), the **selected items** total, the **cleared
  balance**, the **statement ending balance**, the **difference** and the **outstanding** amount
  (`book balance − cleared balance`). Only uncleared bank-account lines dated on/before the statement
  date are offered.
- Tick the items that appear on the statement: deposits add (`debit − credit`), withdrawals subtract.
  A reconciliation can be completed only when the **cleared balance equals the statement ending
  balance** (difference = 0). Completing stores the reconciliation and its cleared journal lines;
  statement dates must move forward per account.
- Completed reconciliations are listed in **Reconciliation history** (newest first, with cleared item
  count, completion time and user) and only the latest one for an account can be deleted (its cleared
  lines become uncleared again).
- Every completed reconciliation is recorded in the audit log. Viewers can preview read-only; Admin,
  Accountant and Bookkeeper can complete/delete.

### Audit trail & voiding
- `audit_log` records every successful mutating API call with a snapshot of the acting user
  (id/name/email), action, entity type/id, human-readable summary, timestamp and sanitized details
  (passwords are stored as `[redacted]`, import file contents as `[N chars]`, backup payloads as
  `[backup file]`, attachment base64 as `[base64: N chars]`). Login, logout, password changes, user
  management, company setup, imports, reconciliation, attachments and backup restore are all
  included; read-only previews, listing and downloads are not.
- **Audit Log tab** (Admin and Accountant only): newest-first list with a search box, filterable via
  `GET /api/audit-log?action=&entityType=&limit=&offset=`.
- **Voiding journal entries**: manual journal entries can be voided from the Journal tab (or
  `POST /api/journal/:id/void`). Voiding posts a **dated reversal** (today) that swaps every debit and
  credit, labelled `Reversal` (`source = 'reversal'`) and linked both ways with the original.
  - Both entries stay in the ledger and keep the books balanced (net zero from the reversal date on).
  - A voided entry cannot be voided again or deleted; a reversal entry cannot be voided or deleted.
  - Journal entries posted automatically by invoices/bills/payments cannot be voided directly — delete
    or reverse the source document instead.
  - Un-voided manual entries can still be deleted as before.

### File attachments
- Attach receipts, bills, contracts and other supporting files to **journal entries, invoices,
  credit memos, bills, payments, bill payments, customers, vendors and items**.
- Files are stored on the server's disk under the data directory (`data/attachments/<uuid><ext>`,
  configurable via `OPENBOOKS_DATA_DIR` / `LEDGERLITE_DATA_DIR`); metadata lives in the `attachments`
  table. Display names are sanitized (path components and control characters stripped), MIME types
  normalized (anything malformed becomes `application/octet-stream`), and files are always served
  as downloads with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` and a
  `default-src 'none'; sandbox` CSP.
- Limits: **5 MB per file**, **20 attachments per item**. Content is sent as base64 JSON
  (`dataBase64`, optional `data:` URL prefix accepted); the upload route allows request bodies up to
  ~6.8 MB. Validation errors: 400 (unsupported entity type, invalid id, missing/empty/invalid base64,
  attachment limit reached), 404 (entity or attachment not found), 413 (file larger than 5 MB).
- **Permissions**: every signed-in role can list and download attachments; Admin, Accountant and
  Bookkeeper can upload and remove them; Viewer is read-only.
- **UI**: an **Attachments** button on each journal entry and in the invoice, credit memo, bill,
  payment and bill-payment view dialogs, plus **Files** actions on customers, vendors and items. The
  dialog lists attachments with size, uploader, timestamp and a Remove action; writable roles get a
  multi-file picker and Upload button (client-side 5 MB / non-empty checks).
- Uploading and removing are audit-logged (file content is stored in details as
  `[base64: N chars]`). Removing an entity deletes its attachments and files; replacing the company
  wipes all attachments and their files; orphaned files from the previous state are removed after
  a backup restore commits.
- Backups embed attachment contents as `_contentBase64` and restore them (the restore body limit is
  now 100 MB so backups with attachments fit). Invalid attachment rows in a backup (unsafe stored
  name, unsupported entity type/entity id, bad base64, file over 5 MB) are rejected with 400 before
  the database is changed; restored rows get sanitized file names, normalized MIME types and
  recomputed sizes.

### Backup & restore (Admin only)
- `GET /api/backup/export` downloads `openbooks-backup-<UTC timestamp>.json`: format
  `openbooks-backup`, version `1`, `exportedAt`, the `company` row, every business table (accounts,
  journal, lists, transactions, counters, import batches, reconciliations, attachments with file
  contents, audit log) plus `users` (including scrypt password hashes so restored users keep their
  passwords). Sessions are not exported.
- `POST /api/backup/restore` with `{ backup, confirm: true }` validates the file and replaces the whole
  database in **one transaction** (child-first deletes, parent-first inserts, column-whitelisted rows).
  The backup must contain at least one active administrator; a fresh session is issued for the restored
  admin (preferring the acting admin's email) so the caller stays signed in, and all old sessions are
  cleared. The restore itself is appended to the restored audit log.
- **Settings → Backup & restore** (Admin): download button plus "Restore from backup…" file picker with
  a confirmation prompt. `POST /api/backup/restore` accepts request bodies up to 100 MB.

**SP6 API additions**

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/journal/:id/void` | Void a manual journal entry (posts reversal dated today) → `{ voidedEntry, reversalEntry }` |
| POST | `/api/reconciliations/preview` | Read-only statement preview: `{ accountId, statementDate, statementBalance (cents), clearedLineIds? }` |
| GET | `/api/reconciliations?accountId=` | Completed reconciliations (newest first, optional account filter) |
| POST | `/api/reconciliations` | Complete a reconciliation (must balance); body as preview → `{ reconciliation }` |
| DELETE | `/api/reconciliations/:id` | Delete the latest reconciliation for its account |
| GET | `/api/audit-log?action=&entityType=&limit=&offset=` | Audit entries, newest first (Admin/Accountant) → `{ total, entries }` |
| GET | `/api/backup/export` | Download full JSON backup (Admin only) |
| POST | `/api/backup/restore` | Restore a backup (Admin only): `{ backup, confirm: true }` → `{ restored, user }` + new session cookie |
| GET | `/api/attachments?entityType=&entityId=` | List attachments for an entity (all roles) → `{ attachments }` |
| POST | `/api/attachments` | Upload `{ entityType, entityId, filename, mimeType?, dataBase64 }` (Admin/Accountant/Bookkeeper; 5 MB limit) → attachment |
| GET | `/api/attachments/:id/download` | Download the file (all roles) with attachment headers |
| DELETE | `/api/attachments/:id` | Remove an attachment and its stored file (Admin/Accountant/Bookkeeper) |

---

## Quick start

```powershell
cd ledgerlite
npm install
npm start
# open http://localhost:4317
```

MySQL connection settings live in `config.json` (see `config.example.json`). They can be
overridden with environment variables:

```
LEDGERLITE_MYSQL_HOST, LEDGERLITE_MYSQL_PORT, LEDGERLITE_MYSQL_USER,
LEDGERLITE_MYSQL_PASSWORD, LEDGERLITE_MYSQL_DATABASE
```

Attachment files are stored under `data/attachments/` in the project folder by default; set
`OPENBOOKS_DATA_DIR` (or `LEDGERLITE_DATA_DIR`) to store them elsewhere. The directory must be
writable by the Node process. `data/` is excluded from git.

Run the test suite (uses the separate `ledgerlite_test` database — the live database is
never touched):

```powershell
npm test
```

---

## Project layout

```
ledgerlite/
├─ config.json          MySQL connection (live database: ledgerlite)
├─ server/
│  ├─ index.js          entry point (loads config, opens DB, starts HTTP server)
│  ├─ db.js             connection pool, schema DDL, default chart seeding
│  ├─ auth.js           password hashing (scrypt), session tokens, role definitions and policy helpers (pure)
│  ├─ import.js         QuickBooks import helpers: CSV/IIF parsers, header mapping, type mapping, value parsers (pure)
│  ├─ attachments.js    attachment helpers: entity types, file-name/MIME sanitizers, stored-name safety, size formatting (pure)
│  ├─ service.js        accounting engine: accounts, journal (+voiding), reports (incl. SP4 statements + CSV), dashboard, lists, transactions, QuickBooks import, company setup, users/roles/sessions, audit trail, bank reconciliation, attachments, backup/restore
│  └─ http.js           tiny router + JSON API + static file serving, cookie sessions, role-based route authorization, audit middleware, binary file downloads
├─ public/
│  ├─ index.html        app shell + dialogs (account, list, transaction, user, password)
│  ├─ styles.css        styling
│  └─ app.js            SPA: start page, auth screens, new-company wizard, dashboard, accounts, journal, lists, transactions, reconcile, reports, import, audit log, users, settings
└─ test/
   ├─ core.test.js      node:test suite: core ledger (SP1)
   ├─ lists.test.js     node:test suite: lists & entities (SP2)
   ├─ transactions.test.js  node:test suite: invoices, credit memos, payments, bills (SP3)
   ├─ reports.test.js   node:test suite: P&L, balance sheet, aging, cash flow, CSV (SP4)
   ├─ import.test.js    node:test suite: IIF/CSV parsing, mapping, preview, commit, duplicates (SP5)
   ├─ setup.test.js     node:test suite: new-company setup, data reset, opening balances, admin creation
   ├─ auth.test.js      node:test suite: password/session helpers, user management, bootstrap, HTTP auth & role permissions
   ├─ sp6.test.js       node:test suite: journal voiding, audit trail, bank reconciliation, backup & restore (SP6)
   └─ attachments.test.js  node:test suite: attachment helpers, upload/download/delete, limits, cleanup, backup & restore, HTTP roles (SP6)
```

## Data model

- `company` — single-row company profile (`name`, `legal_name`, `address`, `fiscal_year_start_month`, `currency`); replaced by the new-company wizard
- `users` — company users: `company_id`, `name`, `email` (unique, case-insensitive), `password_hash` (scrypt), `role` (`admin` | `accountant` | `bookkeeper` | `viewer`), `is_active`, `last_login_at`
- `sessions` — login sessions: `token_hash` (SHA-256, unique), `user_id` (cascade delete), `expires_at`; deleted on company reset or password change
- `accounts` — number (unique), name, type, subtype, description, is_active
- `journal_entries` — entry_no (unique), date, memo, reference, source (`manual`, `invoice`, `credit_memo`, `bill`, `payment`, `bill_payment`, `reversal`), voided_at, voided_by, reversal_entry_id, reverses_entry_id
- `journal_lines` — entry_id (cascade delete), account_id, debit, credit (cents), description
- `payment_terms` — name (unique), due_days, is_active
- `tax_codes` — name (unique), rate_bps (basis points), is_active
- `customers` — name, company_name, email, phone, billing/shipping address, terms_id, notes, is_active
- `vendors` — name, company_name, email, phone, address, terms_id, notes, is_active
- `items` — name, sku, type (service|product), description, unit_price, cost, income_account_id, expense_account_id, tax_code_id, is_active
- `doc_counters` — kind (`invoice`, `credit_memo`, `bill`, `payment`, `bill_payment`), next_no (seeded at 1001)
- `invoices` — invoice_no (unique), customer_id, date, due_date, memo, subtotal, tax_total, total, paid_total, credit_total, balance, status, journal_entry_id
- `invoice_lines` — invoice_id (cascade), line_no, item_id, description, quantity DECIMAL(12,3), unit_price, amount, tax_code_id, tax_rate_bps, tax_amount, income_account_id
- `credit_memos` — credit_no (unique), customer_id, date, memo, subtotal, tax_total, total, applied_total, balance, status, journal_entry_id
- `credit_memo_lines` — same shape as `invoice_lines` (credit_memo_id)
- `credit_memo_applications` — credit_memo_id (cascade), invoice_id, amount, created_at
- `bills` — bill_no (unique), vendor_id, date, due_date, memo, total, paid_total, balance, status, journal_entry_id
- `bill_lines` — bill_id (cascade), line_no, item_id (nullable), account_id, description, quantity, unit_cost, amount
- `payments` — payment_no (unique), customer_id, date, method, reference, account_id, amount, journal_entry_id
- `payment_applications` — payment_id (cascade), invoice_id, amount, created_at
- `bill_payments` — payment_no (unique), vendor_id, date, method, reference, account_id, amount, journal_entry_id
- `bill_payment_applications` — bill_payment_id (cascade), bill_id, amount, created_at
- `import_batches` — format (`iif` | `csv`), filename, summary JSON (counts + created per kind), created_at
- `audit_log` — user_id, user_name, user_email (snapshot), action, entity_type, entity_id, summary, details JSON, created_at
- `bank_reconciliations` — account_id (bank account), statement_date, statement_balance, beginning_balance (cents), status (`completed`), created_by, completed_by, completed_at
- `bank_reconciliation_items` — reconciliation_id, journal_line_id (unique — a bank line can be cleared once; cascade deletes)
- `attachments` — entity_type (`journal_entry` | `invoice` | `credit_memo` | `bill` | `payment` | `bill_payment` | `customer` | `vendor` | `item`), entity_id, filename (sanitized display name), stored_name (random UUID + extension, unique, file under `data/attachments/`), mime_type, size_bytes, uploaded_by, uploaded_by_name (snapshot), created_at; rows/files are removed when the entity is deleted, on company reset, or when replaced by a backup restore

## API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/company` · PUT `/api/company` | Company profile |
| GET | `/api/company/setup` | Setup info: `{ hasExistingData, counts, defaultAccountCount, defaultTermCount }` |
| POST | `/api/company/setup` | Create a fresh company: `{ name, legalName?, address?, adminName, adminEmail, adminPassword, fiscalYearStartMonth?, currency?, openingBalance?, openingAccountNumber?, openingDate?, confirmReplace? }` — wipes books + users and re-seeds defaults in one transaction, creates the Admin user and signs it in; 409 if data exists without `confirmReplace: true`; requires an Admin session once users exist (401/403 otherwise) |
| GET | `/api/auth/me` | Session status: `{ authenticated, user \| null, hasUsers }` |
| POST | `/api/auth/login` · `/api/auth/logout` | Sign in (`{ email, password }`, sets `ob_session` cookie) / sign out |
| POST | `/api/auth/bootstrap` | Create the first Admin for existing books with no users (`{ name, email, password }`); 409 once a user exists |
| POST | `/api/auth/change-password` | Change own password (`{ currentPassword, newPassword }`) |
| GET/POST | `/api/users` · PUT/DELETE `/api/users/:id` | User management (Admin only): list / create (`{ name, email, password, role }`) / update (`{ name?, email?, role?, isActive?, password? }`) / delete |
| GET | `/api/meta` | Account types + detail types |
| GET/POST | `/api/accounts` | List accounts with balances / create |
| GET/PUT/DELETE | `/api/accounts/:id` | Read / update / delete account |
| GET/POST | `/api/journal` | List entries / post balanced entry |
| GET/DELETE | `/api/journal/:id` | Read / delete entry (manual entries only; document entries return 409) |
| GET | `/api/reports/trial-balance?asOf=YYYY-MM-DD` | Trial balance |
| GET | `/api/reports/general-ledger?accountId=&from=&to=` | General ledger |
| GET | `/api/reports/profit-and-loss?from=&to=` | Profit & Loss statement (defaults: fiscal-year start → today) |
| GET | `/api/reports/balance-sheet?asOf=` | Balance Sheet with current earnings |
| GET | `/api/reports/ar-aging?asOf=` | Accounts receivable aging by customer |
| GET | `/api/reports/ap-aging?asOf=` | Accounts payable aging by vendor |
| GET | `/api/reports/cash-flow?from=&to=` | Cash-flow summary across bank accounts |
| GET | `/api/dashboard` | Dashboard totals + recent entries |
| GET/POST | `/api/terms` · PUT/DELETE `/api/terms/:id` | Payment terms CRUD |
| GET/POST | `/api/tax-codes` · PUT/DELETE `/api/tax-codes/:id` | Sales tax codes CRUD |
| GET/POST | `/api/customers` · GET/PUT/DELETE `/api/customers/:id` | Customers CRUD |
| GET/POST | `/api/vendors` · GET/PUT/DELETE `/api/vendors/:id` | Vendors CRUD |
| GET/POST | `/api/items` · GET/PUT/DELETE `/api/items/:id` | Items CRUD |
| GET/POST | `/api/invoices` (optional `?customerId=`) · GET/DELETE `/api/invoices/:id` | Invoices: list / create (auto-posts) / read / delete |
| GET/POST | `/api/credit-memos` · GET/DELETE `/api/credit-memos/:id` | Credit memos: list / create (auto-posts) / read / delete |
| POST | `/api/credit-memos/:id/apply` | Apply available credit to invoices (`{ allocations: [{ invoiceId, amount }] }`) |
| GET/POST | `/api/bills` (optional `?vendorId=`) · GET/DELETE `/api/bills/:id` | Bills: list / create (auto-posts) / read / delete |
| GET/POST | `/api/payments` · GET/DELETE `/api/payments/:id` | Customer payments: list / create (optional allocations) / read / delete |
| POST | `/api/payments/:id/apply` | Apply unapplied payment credit to invoices |
| GET/POST | `/api/bill-payments` · GET/DELETE `/api/bill-payments/:id` | Bill payments: list / create (allocations required) / read / delete |
| GET | `/api/import/meta` | Import metadata: formats, CSV kinds, target fields per kind, preview row limit, max content size |
| GET | `/api/import/batches` | Recent import batches (newest first) with parsed summary |
| POST | `/api/import/preview` | Dry-run import: `{ format, content, filename?, kind?, mapping?, defaults? }` → sections, rows, counts, warnings, detected kind/mapping |
| POST | `/api/import/commit` | Run the import: same body as preview → `{ batchId, summary, created, failures }` (writes only `create` rows) |

Every `/api/reports/*` endpoint also accepts `format=csv` to download the report as a CSV attachment
(including `trial-balance` and `general-ledger`).

`GET /api/meta` also returns `paymentMethods` (`check`, `cash`, `card`, `bank_transfer`, `other`).

## License

[MIT](LICENSE) © 2026 Terrawire — free to use, modify, distribute and self-host.
