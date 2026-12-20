// OpenBooks — frontend (vanilla ES module, no build step).

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  tab: 'landing',
  company: null,
  meta: null,
  user: null,
  hasUsers: false,
  users: [],
  accounts: [],
  accountsById: new Map(),
};

const ROLE_BADGE = { admin: 'purple', accountant: 'blue', bookkeeper: 'green', viewer: 'grey' };
const ALL_TABS = ['dashboard', 'accounts', 'journal', 'customers', 'vendors', 'items', 'invoices', 'bills', 'payments', 'reconcile', 'reports', 'import', 'audit', 'users', 'settings'];

function isAdmin() { return state.user?.role === 'admin'; }
function canWrite() { return !!state.user && state.user.role !== 'viewer'; }
function roleInfo(role) { return (state.meta?.roles || []).find((r) => r.value === role); }
function roleLabel(role) { return roleInfo(role)?.label || role; }
function canAccessTab(tab) {
  if (!state.user) return false;
  if (tab === 'users') return isAdmin();
  if (tab === 'audit') return state.user.role === 'admin' || state.user.role === 'accountant';
  if (tab === 'settings') return state.user.role === 'admin' || state.user.role === 'accountant';
  return ALL_TABS.includes(tab);
}
function syncNavForRole() {
  $$('#nav button').forEach((b) => { b.hidden = !canAccessTab(b.dataset.tab); });
}
function renderUserBox() {
  const box = $('#user-box');
  document.body.dataset.role = state.user?.role || '';
  if (!state.user) { box.hidden = true; return; }
  box.hidden = false;
  $('#user-chip').innerHTML = `<span class="user-name">${esc(state.user.name)}</span><span class="badge ${ROLE_BADGE[state.user.role] || 'grey'}">${esc(roleLabel(state.user.role))}</span>`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

// ------------------------------------------------------------------ helpers
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function api(path, options = {}) {
  const opts = { ...options, headers: { ...(options.headers || {}) } };
  if (opts.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON response */ }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function money(cents) {
  const cur = state.company?.currency || 'USD';
  let fmt;
  try {
    fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: cur });
  } catch {
    fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  }
  return fmt.format((Number(cents) || 0) / 100);
}

function parseMoney(input) {
  const s = String(input ?? '').trim().replace(/[$,\s]/g, '');
  if (s === '') return 0;
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(Number(s) * 100);
}

function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

let toastTimer;
function toast(message, kind = 'info') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3800);
}

function typeInfo(type) {
  return state.meta.accountTypes.find((t) => t.value === type);
}

function typeLabel(type) {
  return typeInfo(type)?.label || type;
}

function subtypeLabel(type, subtype) {
  return typeInfo(type)?.subtypes.find((s) => s.value === subtype)?.label || subtype || '—';
}

const TYPE_BADGE = { asset: 'blue', liability: 'amber', equity: 'purple', income: 'green', expense: 'red' };

function typeBadge(type) {
  return `<span class="badge ${TYPE_BADGE[type] || 'grey'}">${esc(typeLabel(type))}</span>`;
}

async function loadAccounts() {
  const { accounts } = await api('/api/accounts');
  state.accounts = accounts;
  state.accountsById = new Map(accounts.map((a) => [a.id, a]));
  return accounts;
}

function renderCompanyName() {
  $('#company-name').textContent = state.company?.name || 'My Company';
}

// --------------------------------------------------------------------- init
async function init() {
  try {
    const [meta, company, me] = await Promise.all([api('/api/meta'), api('/api/company'), api('/api/auth/me')]);
    state.meta = meta;
    state.company = company;
    state.user = me.user || null;
    state.hasUsers = !!me.hasUsers;
    renderCompanyName();
    renderUserBox();
    syncNavForRole();
    bindNav();
    bindBrand();
    bindAccountDialog();
    bindListDialogs();
    bindAuthControls();
    bindUserDialogs();
    bindAttachments();
    await showLanding();
  } catch (err) {
    $('#view').innerHTML = `<div class="card error-card">Could not load OpenBooks: ${esc(err.message)}</div>`;
  }
}

function bindBrand() {
  $('#brand-home').addEventListener('click', () => {
    if (state.tab !== 'landing') showLanding();
  });
}

function bindNav() {
  $$('#nav button').forEach((btn) => {
    btn.addEventListener('click', () => showTab(btn.dataset.tab));
  });
}

async function showTab(tab) {
  if (!state.user) { await showLanding(); return; }
  if (!canAccessTab(tab)) {
    toast('Your role does not have access to that area.', 'error');
    tab = 'dashboard';
  }
  state.tab = tab;
  $('#nav').hidden = false;
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const view = $('#view');
  view.innerHTML = '<div class="loading">Loading…</div>';
  try {
    if (tab === 'dashboard') await renderDashboard(view);
    else if (tab === 'accounts') await renderAccounts(view);
    else if (tab === 'journal') await renderJournal(view);
    else if (tab === 'customers') await renderCustomers(view);
    else if (tab === 'vendors') await renderVendors(view);
    else if (tab === 'items') await renderItems(view);
    else if (tab === 'invoices') await renderInvoices(view);
    else if (tab === 'bills') await renderBills(view);
    else if (tab === 'payments') await renderPayments(view);
    else if (tab === 'reports') await renderReports(view);
    else if (tab === 'reconcile') await renderReconcile(view);
    else if (tab === 'import') await renderImport(view);
    else if (tab === 'audit') await renderAudit(view);
    else if (tab === 'users') await renderUsers(view);
    else if (tab === 'settings') await renderSettings(view);
  } catch (err) {
    view.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
  }
}

// ---------------------------------------------------------------- dashboard
function entrySummaryRow(entry) {
  return `
    <tr>
      <td class="mono">${esc(entry.date)}</td>
      <td class="muted">#${entry.entryNo}</td>
      <td>${esc(entry.memo || '—')}</td>
      <td class="muted">${esc(entry.reference || '—')}</td>
      <td class="num">${money(entry.total)}</td>
    </tr>`;
}

async function renderDashboard(view) {
  const d = await api('/api/dashboard');
  const t = d.totals;
  const cards = [
    ['Cash & Bank', t.cash],
    ['Total Assets', t.assets],
    ['Total Liabilities', t.liabilities],
    ['Total Equity', t.equity],
    ['Income', t.income],
    ['Expenses', t.expenses],
  ];

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Dashboard</h2>
        <p class="sub">Overview of your books — all posted journal entries</p>
      </div>
      <div class="head-actions">
        <button class="btn primary" id="dash-new-entry">+ New journal entry</button>
      </div>
    </div>

    <div class="stats">
      ${cards.map(([label, value]) => `
        <div class="stat">
          <div class="stat-label">${label}</div>
          <div class="stat-value num">${money(value)}</div>
        </div>`).join('')}
      <div class="stat accent">
        <div class="stat-label">Net Income</div>
        <div class="stat-value num">${money(t.netIncome)}</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h3>Accounting equation</h3>
          <span class="badge ${d.equation.balanced ? 'green' : 'red'}">${d.equation.balanced ? 'Balanced' : 'Out of balance'}</span>
        </div>
        <div class="equation">
          <div><span class="muted small">Assets</span><strong class="num">${money(d.equation.left)}</strong></div>
          <div class="op">=</div>
          <div><span class="muted small">Liabilities + Equity + Net Income</span><strong class="num">${money(d.equation.right)}</strong></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>Book summary</h3></div>
        <div class="kv"><span>Active accounts</span><strong>${d.counts.activeAccounts} of ${d.counts.accounts}</strong></div>
        <div class="kv"><span>Journal entries</span><strong>${d.counts.entries}</strong></div>
        <div class="kv"><span>Fiscal year starts</span><strong>${MONTHS[state.company.fiscalYearStartMonth - 1]}</strong></div>
        <div class="kv"><span>Base currency</span><strong>${esc(state.company.currency)}</strong></div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <h3>Recent journal entries</h3>
        <button class="btn link" id="dash-all">View all →</button>
      </div>
      ${d.recent.length === 0
        ? '<div class="empty">No journal entries yet. Post your first entry to get started.</div>'
        : `<div class="report-table-wrap"><table class="table">
            <thead><tr><th>Date</th><th>No.</th><th>Memo</th><th>Reference</th><th class="num">Amount</th></tr></thead>
            <tbody>${d.recent.map(entrySummaryRow).join('')}</tbody>
          </table></div>`}
    </div>`;

  $('#dash-new-entry').addEventListener('click', () => showTab('journal'));
  $('#dash-all').addEventListener('click', () => showTab('journal'));
}

// ---------------------------------------------------------------- accounts
let editingAccountId = null;

function fillSubtypeSelect(selected) {
  const type = $('#account-type').value;
  const info = typeInfo(type);
  const sel = $('#account-subtype');
  sel.innerHTML = info.subtypes
    .map((s) => `<option value="${s.value}" ${s.value === selected ? 'selected' : ''}>${esc(s.label)}</option>`)
    .join('');
  if (!selected && info.subtypes.length) sel.value = info.subtypes[0].value;
}

function openAccountDialog(accountId) {
  editingAccountId = accountId || null;
  const acc = accountId ? state.accountsById.get(accountId) : null;
  $('#account-dialog-title').textContent = acc ? `Edit account ${acc.number}` : 'New Account';
  $('#account-number').value = acc ? acc.number : '';
  $('#account-name').value = acc ? acc.name : '';
  $('#account-description').value = acc ? acc.description : '';
  $('#account-type').innerHTML = state.meta.accountTypes
    .map((t) => `<option value="${t.value}">${esc(t.label)}</option>`).join('');
  $('#account-type').value = acc ? acc.type : 'asset';
  $('#account-type').disabled = !!(acc && acc.hasActivity);
  fillSubtypeSelect(acc ? acc.subtype : '');
  $('#account-active-wrap').style.display = acc ? '' : 'none';
  $('#account-active').checked = acc ? acc.isActive : true;
  $('#account-dialog').showModal();
  setTimeout(() => $('#account-number').focus(), 30);
}

function bindAccountDialog() {
  const dialog = $('#account-dialog');
  $('#account-type').addEventListener('change', () => fillSubtypeSelect(''));
  $('#account-cancel').addEventListener('click', () => dialog.close());

  $('#account-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      number: $('#account-number').value.trim(),
      name: $('#account-name').value.trim(),
      type: $('#account-type').value,
      subtype: $('#account-subtype').value,
      description: $('#account-description').value.trim(),
    };
    if (editingAccountId) payload.isActive = $('#account-active').checked;
    const saveBtn = $('#account-save');
    saveBtn.disabled = true;
    try {
      if (editingAccountId) {
        await api(`/api/accounts/${editingAccountId}`, { method: 'PUT', body: payload });
        toast('Account updated', 'success');
      } else {
        await api('/api/accounts', { method: 'POST', body: payload });
        toast('Account created', 'success');
      }
      dialog.close();
      if (state.tab === 'accounts') await showTab('accounts');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      saveBtn.disabled = false;
    }
  });
}

async function renderAccounts(view) {
  const accounts = await loadAccounts();
  const groups = state.meta.accountTypes
    .map((t) => ({ type: t, accounts: accounts.filter((a) => a.type === t.value) }))
    .filter((g) => g.accounts.length > 0);

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Chart of Accounts</h2>
        <p class="sub">${accounts.length} accounts · balances reflect all posted journal entries</p>
      </div>
      <div class="head-actions">
        <button class="btn primary" id="add-account-btn">+ New account</button>
      </div>
    </div>

    <div class="card table-card">
      <table class="table">
        <thead>
          <tr>
            <th style="width:90px">Number</th>
            <th>Name</th>
            <th>Detail type</th>
            <th>Status</th>
            <th class="num">Balance</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${groups.map((g) => `
            <tr class="group-row"><td colspan="6">${esc(g.type.label)}</td></tr>
            ${g.accounts.map((a) => `
              <tr class="${a.isActive ? '' : 'inactive'}">
                <td class="mono">${esc(a.number)}</td>
                <td>
                  <strong>${esc(a.name)}</strong>
                  ${a.description ? `<div class="muted small">${esc(a.description)}</div>` : ''}
                </td>
                <td>${esc(subtypeLabel(a.type, a.subtype))}</td>
                <td>${a.isActive
                  ? '<span class="badge green">Active</span>'
                  : '<span class="badge grey">Inactive</span>'}</td>
                <td class="num">${money(a.balance)}</td>
                <td class="actions">
                  <button class="btn link" data-edit="${a.id}">Edit</button>
                  ${!a.hasActivity ? `<button class="btn link danger" data-delete="${a.id}">Delete</button>` : ''}
                </td>
              </tr>`).join('')}
          `).join('')}
        </tbody>
      </table>
    </div>`;

  $('#add-account-btn').addEventListener('click', () => openAccountDialog(null));
  $$('[data-edit]', view).forEach((btn) => {
    btn.addEventListener('click', () => openAccountDialog(Number(btn.dataset.edit)));
  });
  $$('[data-delete]', view).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const acc = state.accountsById.get(Number(btn.dataset.delete));
      if (!acc || !confirm(`Delete account ${acc.number} ${acc.name}?`)) return;
      try {
        await api(`/api/accounts/${acc.id}`, { method: 'DELETE' });
        toast('Account deleted', 'success');
        await showTab('accounts');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

// ----------------------------------------------------------------- journal
function accountOptionsHtml() {
  return state.meta.accountTypes.map((t) => {
    const list = state.accounts.filter((a) => a.isActive && a.type === t.value);
    if (!list.length) return '';
    return `<optgroup label="${esc(t.label)}">${list.map((a) =>
      `<option value="${a.id}">${esc(a.number)} · ${esc(a.name)}</option>`).join('')}</optgroup>`;
  }).join('');
}

function addJournalLine(defaults = {}) {
  const tbody = $('#je-lines');
  if (!tbody) return;
  const tr = document.createElement('tr');
  tr.className = 'je-line';
  tr.innerHTML = `
    <td><select class="je-account"><option value="">— Select account —</option>${accountOptionsHtml()}</select></td>
    <td><input class="je-desc" placeholder="Line description" autocomplete="off"></td>
    <td><input class="je-debit num-input" inputmode="decimal" placeholder="0.00" autocomplete="off"></td>
    <td><input class="je-credit num-input" inputmode="decimal" placeholder="0.00" autocomplete="off"></td>
    <td><button type="button" class="icon-btn" title="Remove line">×</button></td>`;
  tbody.appendChild(tr);
  if (defaults.accountId) $('.je-account', tr).value = String(defaults.accountId);
  if (defaults.debit) $('.je-debit', tr).value = (defaults.debit / 100).toFixed(2);
  if (defaults.credit) $('.je-credit', tr).value = (defaults.credit / 100).toFixed(2);

  $('.icon-btn', tr).addEventListener('click', () => {
    if ($$('#je-lines tr').length <= 2) {
      toast('A journal entry needs at least two lines', 'error');
      return;
    }
    tr.remove();
    updateJeTotals();
  });

  // Typing an amount in one column clears the other column on the same line.
  $('.je-debit', tr).addEventListener('input', (e) => {
    if (e.target.value.trim() !== '') $('.je-credit', tr).value = '';
    updateJeTotals();
  });
  $('.je-credit', tr).addEventListener('input', (e) => {
    if (e.target.value.trim() !== '') $('.je-debit', tr).value = '';
    updateJeTotals();
  });
}

function readJournalLines() {
  return $$('#je-lines tr').map((tr) => ({
    accountId: Number($('.je-account', tr).value) || null,
    description: $('.je-desc', tr).value.trim(),
    debitRaw: $('.je-debit', tr).value.trim(),
    creditRaw: $('.je-credit', tr).value.trim(),
    debit: parseMoney($('.je-debit', tr).value),
    credit: parseMoney($('.je-credit', tr).value),
  }));
}

function updateJeTotals() {
  const status = $('#je-balance-status');
  const saveBtn = $('#je-save');
  if (!status) return;
  const lines = readJournalLines();
  let debit = 0;
  let credit = 0;
  let invalid = false;
  for (const l of lines) {
    if (Number.isNaN(l.debit) || Number.isNaN(l.credit) || l.debit < 0 || l.credit < 0) invalid = true;
    else { debit += l.debit; credit += l.credit; }
  }
  $('#je-total-debit').textContent = invalid ? '—' : money(debit);
  $('#je-total-credit').textContent = invalid ? '—' : money(credit);

  let ok = false;
  if (invalid) {
    status.className = 'badge red';
    status.textContent = 'Invalid amount — use numbers like 1250.00';
  } else if (debit === 0 && credit === 0) {
    status.className = 'badge grey';
    status.textContent = 'Enter debit and credit amounts';
  } else if (debit === credit) {
    status.className = 'badge green';
    status.textContent = 'Balanced ✓';
    ok = true;
  } else {
    status.className = 'badge red';
    status.textContent = `Out of balance by ${money(Math.abs(debit - credit))}`;
  }
  saveBtn.disabled = !ok;
}

function resetJournalForm() {
  const tbody = $('#je-lines');
  if (!tbody) return;
  tbody.innerHTML = '';
  $('#je-date').value = todayIso();
  $('#je-reference').value = '';
  $('#je-memo').value = '';
  addJournalLine();
  addJournalLine();
  updateJeTotals();
}

function renderEntryList(entries) {
  const box = $('#je-list');
  if (!box) return;
  if (!entries.length) {
    box.innerHTML = '<div class="empty">No journal entries yet.</div>';
    return;
  }
  box.innerHTML = entries.map((e) => {
    const isReversal = !!e.reversesEntryId;
    const isVoided = !!e.voidedAt;
    const isManual = !e.source || e.source === 'manual';
    const badges = [
      isVoided ? '<span class="badge red">Voided</span>' : '',
      isReversal ? '<span class="badge amber">Reversal</span>' : '',
      e.source && e.source !== 'manual' && e.source !== 'reversal' ? `<span class="badge grey">${esc(entrySourceLabel(e.source))}</span>` : '',
    ].join('');
    let actions = '';
    if (isManual && !isVoided && !isReversal) {
      actions = canWrite()
        ? `<div class="entry-actions">
            <button class="btn ghost small" data-void-entry="${e.id}" data-entry-no="${e.entryNo}">Void entry</button>
            <button class="btn danger small" data-del-entry="${e.id}" data-entry-no="${e.entryNo}">Delete entry</button>
          </div>`
        : '<div class="entry-actions"><span class="muted small">Read-only role — entry actions are hidden.</span></div>';
    } else if (isVoided) {
      actions = `<div class="entry-actions">
        <span class="muted small">Voided${e.reversalEntryNo ? ` — reversed by journal entry #${e.reversalEntryNo}` : ''}. Both entries stay in the ledger; this entry can no longer be edited or deleted.</span>
      </div>`;
    } else if (isReversal) {
      actions = `<div class="entry-actions">
        <span class="muted small">Reversal of journal entry ${e.reversesEntryNo ? `#${e.reversesEntryNo}` : ''} — posts the opposite debits and credits. Reversal entries cannot be voided or deleted.</span>
      </div>`;
    } else {
      actions = `<div class="entry-actions">
        <span class="muted small">Auto-posted by ${esc(entrySourceLabel(e.source).toLowerCase())} ${esc(e.reference || '')} — to remove this entry, delete that document on its own tab.</span>
      </div>`;
    }
    return `
    <details class="entry ${isVoided ? 'voided' : ''}">
      <summary>
        <span class="entry-date">${esc(e.date)}</span>
        <span class="entry-no">#${e.entryNo}</span>
        <span class="entry-memo">${esc(e.memo || 'No memo')}</span>
        <span class="entry-ref">${esc(e.reference || '')}</span>
        ${badges}
        <span class="entry-amount num">${money(e.total)}</span>
      </summary>
      <div class="entry-body">
        <table class="table compact">
          <thead>
            <tr><th>Account</th><th>Description</th><th class="num">Debit</th><th class="num">Credit</th></tr>
          </thead>
          <tbody>
            ${e.lines.map((l) => `
              <tr>
                <td><span class="mono">${esc(l.accountNumber)}</span> · ${esc(l.accountName)}</td>
                <td class="muted">${esc(l.description || '—')}</td>
                <td class="num">${l.debit ? money(l.debit) : ''}</td>
                <td class="num">${l.credit ? money(l.credit) : ''}</td>
              </tr>`).join('')}
          </tbody>
        </table>
        ${actions}
        <div class="entry-attachments">
          <button type="button" class="btn ghost small" data-attachments="journal_entry:${e.id}" data-attachments-label="Journal entry #${e.entryNo}">Attachments</button>
        </div>
      </div>
    </details>`;
  }).join('');

  const refreshEntries = async (accountsChanged = false) => {
    if (accountsChanged) await loadAccounts();
    const { entries: fresh } = await api('/api/journal');
    const listBox = $('#je-list');
    if (listBox) {
      const card = listBox.closest('.card');
      const count = card?.querySelector('.card-head .muted.small');
      if (count) count.textContent = `${fresh.length} total`;
    }
    renderEntryList(fresh);
  };

  $$('[data-del-entry]', box).forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(`Delete journal entry #${btn.dataset.entryNo}? This cannot be undone.`)) return;
      try {
        await api(`/api/journal/${btn.dataset.delEntry}`, { method: 'DELETE' });
        toast('Journal entry deleted', 'success');
        await refreshEntries(true);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  $$('[data-void-entry]', box).forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(`Void journal entry #${btn.dataset.entryNo}? A reversing entry dated today will be posted; both entries stay in the ledger.`)) return;
      try {
        const res = await api(`/api/journal/${btn.dataset.voidEntry}/void`, { method: 'POST' });
        toast(`Entry #${res.voidedEntry.entryNo} voided — reversal entry #${res.reversalEntry.entryNo} posted`, 'success');
        await refreshEntries(false);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

async function renderJournal(view) {
  await loadAccounts();
  const { entries } = await api('/api/journal');

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>General Journal</h2>
        <p class="sub">Record balanced double-entry transactions — total debits must equal total credits</p>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h3>New journal entry</h3></div>
      <form id="je-form" novalidate>
        <div class="je-meta">
          <label>Date <input type="date" id="je-date" required value="${todayIso()}"></label>
          <label>Reference <input id="je-reference" placeholder="Check #, invoice #…" autocomplete="off"></label>
          <label class="grow">Memo <input id="je-memo" placeholder="Describe the transaction" autocomplete="off"></label>
        </div>
        <div class="report-table-wrap">
          <table class="table je-table">
            <thead>
              <tr>
                <th style="width:28%">Account</th>
                <th>Description</th>
                <th class="num" style="width:14%">Debit</th>
                <th class="num" style="width:14%">Credit</th>
                <th style="width:34px"></th>
              </tr>
            </thead>
            <tbody id="je-lines"></tbody>
            <tfoot>
              <tr class="je-totals">
                <td colspan="2"><button type="button" class="btn ghost small" id="je-add-line">+ Add line</button></td>
                <td class="num" id="je-total-debit">$0.00</td>
                <td class="num" id="je-total-credit">$0.00</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
        <div class="je-footer">
          <span id="je-balance-status" class="badge grey">Enter debit and credit amounts</span>
          <div>
            <button type="button" class="btn ghost" id="je-reset">Clear</button>
            <button type="submit" class="btn primary" id="je-save" disabled>Post entry</button>
          </div>
        </div>
      </form>
    </div>

    <div class="card">
      <div class="card-head"><h3>Posted entries</h3><span class="muted small">${entries.length} total</span></div>
      <div id="je-list"></div>
    </div>`;

  $('#je-add-line').addEventListener('click', () => addJournalLine());
  $('#je-reset').addEventListener('click', resetJournalForm);
  resetJournalForm();
  renderEntryList(entries);

  $('#je-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const lines = readJournalLines();
    const date = $('#je-date').value;

    if (!date) return toast('Choose a date for the entry', 'error');

    const payloadLines = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const label = `Line ${i + 1}`;
      if (!l.accountId) {
        // allow fully-empty trailing rows to be skipped
        if (!l.description && !l.debitRaw && !l.creditRaw) continue;
        return toast(`${label}: choose an account`, 'error');
      }
      if (Number.isNaN(l.debit) || Number.isNaN(l.credit) || l.debit < 0 || l.credit < 0) {
        return toast(`${label}: invalid amount`, 'error');
      }
      if ((l.debit > 0) === (l.credit > 0)) {
        return toast(`${label}: enter either a debit or a credit, not both`, 'error');
      }
      payloadLines.push({
        accountId: l.accountId,
        description: l.description,
        debit: l.debit,
        credit: l.credit,
      });
    }
    if (payloadLines.length < 2) return toast('Add at least two lines with amounts', 'error');

    const saveBtn = $('#je-save');
    saveBtn.disabled = true;
    try {
      const entry = await api('/api/journal', {
        method: 'POST',
        body: {
          date,
          reference: $('#je-reference').value.trim(),
          memo: $('#je-memo').value.trim(),
          lines: payloadLines,
        },
      });
      toast(`Journal entry #${entry.entryNo} posted`, 'success');
      await loadAccounts();
      const { entries: fresh } = await api('/api/journal');
      resetJournalForm();
      renderEntryList(fresh);
    } catch (err) {
      toast(err.message, 'error');
      updateJeTotals();
    }
  });

  if (!canWrite()) {
    const formCard = $('#je-form')?.closest('.card');
    if (formCard) formCard.remove();
    const headSub = document.querySelector('#view .page-head .sub');
    if (headSub) headSub.textContent = 'Posted journal entries (read-only role)';
  }
}

// ----------------------------------------------------------------- reports
function trialBalanceHtml(tb) {
  const rows = tb.rows.filter((r) => r.debit !== 0 || r.credit !== 0);
  return `
    <div class="report-meta">
      <span class="badge ${tb.balanced ? 'green' : 'red'}">${tb.balanced ? 'Balanced' : 'Out of balance'}</span>
      <span>As of ${esc(tb.asOf)}</span>
    </div>
    ${rows.length === 0
      ? '<div class="empty">No account activity on or before this date.</div>'
      : `<div class="report-table-wrap"><table class="table">
          <thead>
            <tr><th style="width:90px">Number</th><th>Account</th><th>Type</th><th class="num">Debit</th><th class="num">Credit</th></tr>
          </thead>
          <tbody>
            ${rows.map((r) => `
              <tr>
                <td class="mono">${esc(r.number)}</td>
                <td>${esc(r.name)}${r.isActive ? '' : ' <span class="badge grey">Inactive</span>'}</td>
                <td>${typeBadge(r.type)}</td>
                <td class="num">${r.debit ? money(r.debit) : '—'}</td>
                <td class="num">${r.credit ? money(r.credit) : '—'}</td>
              </tr>`).join('')}
          </tbody>
          <tfoot>
            <tr>
              <td colspan="3">Total</td>
              <td class="num">${money(tb.totals.debit)}</td>
              <td class="num">${money(tb.totals.credit)}</td>
            </tr>
          </tfoot>
        </table></div>`}`;
}

function generalLedgerHtml(gl) {
  const hasPeriod = gl.from || gl.to;
  const period = hasPeriod
    ? `${gl.from || 'beginning'} → ${gl.to || 'today'}`
    : 'All dates';
  return `
    <div class="report-meta">
      <span class="badge blue">${esc(gl.account.number)} · ${esc(gl.account.name)}</span>
      <span>${esc(period)}</span>
    </div>
    ${gl.lines.length === 0 && gl.opening === 0
      ? '<div class="empty">No activity for this account in the selected period.</div>'
      : `<div class="report-table-wrap"><table class="table">
          <thead>
            <tr>
              <th style="width:96px">Date</th><th>Entry</th><th>Memo / Ref</th><th>Description</th>
              <th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance</th>
            </tr>
          </thead>
          <tbody>
            ${gl.opening !== 0 ? `
              <tr class="gl-opening">
                <td>—</td><td></td><td>Opening balance</td><td></td>
                <td class="num"></td><td class="num"></td><td class="num">${money(gl.opening)}</td>
              </tr>` : ''}
            ${gl.lines.map((l) => `
              <tr>
                <td class="mono">${esc(l.date)}</td>
                <td class="muted">#${l.entryNo}</td>
                <td>${esc(l.memo || '')}${l.reference ? ` <span class="muted">· ${esc(l.reference)}</span>` : ''}</td>
                <td class="muted">${esc(l.description || '—')}</td>
                <td class="num">${l.debit ? money(l.debit) : '—'}</td>
                <td class="num">${l.credit ? money(l.credit) : '—'}</td>
                <td class="num">${money(l.balance)}</td>
              </tr>`).join('')}
          </tbody>
          <tfoot>
            <tr class="gl-closing">
              <td colspan="4">Closing balance</td>
              <td class="num"></td><td class="num"></td>
              <td class="num">${money(gl.closing)}</td>
            </tr>
          </tfoot>
        </table></div>`}`;
}

// ------------------------------------------------- SP4: financial reports
function fiscalYearStartIso() {
  const now = new Date();
  const month = Number(state.company?.fiscalYearStartMonth) || 1;
  const year = now.getMonth() + 1 >= month ? now.getFullYear() : now.getFullYear() - 1;
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

function exportHref(path, params = {}) {
  const q = new URLSearchParams(params);
  q.set('format', 'csv');
  return `${path}?${q.toString()}`;
}

function profitAndLossHtml(pl) {
  const section = (title, rows, totalLabel, totalAmount) => `
    <tr class="report-section"><td colspan="3">${title}</td></tr>
    ${rows.map((r) => `
      <tr>
        <td class="mono">${esc(r.number)}</td>
        <td>${esc(r.name)}${r.isActive ? '' : ' <span class="badge grey">Inactive</span>'}</td>
        <td class="num">${money(r.amount)}</td>
      </tr>`).join('')}
    <tr class="report-total"><td colspan="2">${totalLabel}</td><td class="num">${money(totalAmount)}</td></tr>`;
  return `
    <div class="report-meta">
      <span class="badge blue">Accrual basis</span>
      <span>${esc(pl.from)} → ${esc(pl.to)}</span>
    </div>
    <div class="report-table-wrap"><table class="table">
      <thead><tr><th style="width:110px">Number</th><th>Account</th><th class="num">Amount</th></tr></thead>
      <tbody>
        ${section('Income', pl.income, 'Total income', pl.totals.income)}
        ${section('Cost of goods sold', pl.cogs, 'Total cost of goods sold', pl.totals.cogs)}
        <tr class="report-total"><td colspan="2">Gross profit</td><td class="num">${money(pl.totals.grossProfit)}</td></tr>
        ${section('Expenses', pl.expenses, 'Total expenses', pl.totals.expenses)}
      </tbody>
      <tfoot>
        <tr class="report-total grand"><td colspan="2">Net income</td><td class="num">${money(pl.totals.netIncome)}</td></tr>
      </tfoot>
    </table></div>`;
}

function balanceSheetHtml(bs) {
  const section = (title, rows, totalLabel, totalAmount) => `
    <tr class="report-section"><td colspan="3">${title}</td></tr>
    ${rows.map((r) => `
      <tr>
        <td class="mono">${esc(r.number)}</td>
        <td>${esc(r.name)}${r.isActive ? '' : ' <span class="badge grey">Inactive</span>'}</td>
        <td class="num">${money(r.amount)}</td>
      </tr>`).join('')}
    <tr class="report-total"><td colspan="2">${totalLabel}</td><td class="num">${money(totalAmount)}</td></tr>`;
  return `
    <div class="report-meta">
      <span class="badge ${bs.balanced ? 'green' : 'red'}">${bs.balanced ? 'Balanced' : 'Out of balance'}</span>
      <span>As of ${esc(bs.asOf)}</span>
    </div>
    <div class="report-summary">
      <div class="summary-item"><span>Total assets</span><strong>${money(bs.totals.assets)}</strong></div>
      <div class="summary-item"><span>Total liabilities</span><strong>${money(bs.totals.liabilities)}</strong></div>
      <div class="summary-item"><span>Total equity incl. earnings</span><strong>${money(bs.totals.equityWithEarnings)}</strong></div>
      <div class="summary-item"><span>Current earnings</span><strong>${money(bs.totals.netIncome)}</strong></div>
    </div>
    <div class="report-table-wrap"><table class="table">
      <thead><tr><th style="width:110px">Number</th><th>Account</th><th class="num">Amount</th></tr></thead>
      <tbody>
        ${section('Assets', bs.assets, 'Total assets', bs.totals.assets)}
        ${section('Liabilities', bs.liabilities, 'Total liabilities', bs.totals.liabilities)}
        ${section('Equity', bs.equity, 'Total equity', bs.totals.equity)}
        <tr class="report-total"><td colspan="2">Current earnings</td><td class="num">${money(bs.totals.netIncome)}</td></tr>
        <tr class="report-total"><td colspan="2">Total equity incl. current earnings</td><td class="num">${money(bs.totals.equityWithEarnings)}</td></tr>
      </tbody>
      <tfoot>
        <tr class="report-total grand"><td colspan="2">Total liabilities &amp; equity</td><td class="num">${money(bs.totals.liabilitiesAndEquity)}</td></tr>
      </tfoot>
    </table></div>`;
}

function agingHtml(r, kind) {
  const isAr = kind === 'ar';
  const groups = isAr ? r.customers : r.vendors;
  const noun = isAr ? 'customer' : 'vendor';
  const docNoun = isAr ? 'invoice' : 'bill';
  if (!groups.length) {
    return `
      <div class="report-meta">
        <span class="badge green">Nothing open</span>
        <span>As of ${esc(r.asOf)}</span>
      </div>
      <div class="empty">No open ${docNoun}s as of this date.</div>`;
  }
  return `
    <div class="report-meta">
      <span class="badge blue">${isAr ? 'Accounts receivable' : 'Accounts payable'}</span>
      <span>As of ${esc(r.asOf)}</span>
      <span>${plural(groups.length, noun)} · ${money(r.totals.total)} open</span>
    </div>
    <div class="report-table-wrap"><table class="table">
      <thead>
        <tr>
          <th>${isAr ? 'Customer' : 'Vendor'}</th>
          ${r.buckets.map((b) => `<th class="num">${esc(b.label)}</th>`).join('')}
          <th class="num">Total</th>
        </tr>
      </thead>
      <tbody>
        ${groups.map((g) => `
          <tr>
            <td>
              <strong>${esc(g.name)}</strong>
              <div class="muted small">${plural((isAr ? g.invoices : g.bills).length, docNoun)}</div>
            </td>
            <td class="num">${g.current ? money(g.current) : '<span class="muted">—</span>'}</td>
            <td class="num">${g.d1_30 ? money(g.d1_30) : '<span class="muted">—</span>'}</td>
            <td class="num">${g.d31_60 ? money(g.d31_60) : '<span class="muted">—</span>'}</td>
            <td class="num">${g.d61_90 ? money(g.d61_90) : '<span class="muted">—</span>'}</td>
            <td class="num">${g.d90_plus ? money(g.d90_plus) : '<span class="muted">—</span>'}</td>
            <td class="num"><strong>${money(g.total)}</strong></td>
          </tr>`).join('')}
      </tbody>
      <tfoot>
        <tr class="report-total grand">
          <td>Total</td>
          <td class="num">${money(r.totals.current)}</td>
          <td class="num">${money(r.totals.d1_30)}</td>
          <td class="num">${money(r.totals.d31_60)}</td>
          <td class="num">${money(r.totals.d61_90)}</td>
          <td class="num">${money(r.totals.d90_plus)}</td>
          <td class="num">${money(r.totals.total)}</td>
        </tr>
      </tfoot>
    </table></div>`;
}

function cashFlowHtml(cf) {
  return `
    <div class="report-meta">
      <span class="badge blue">Bank accounts</span>
      <span>${esc(cf.from)} → ${esc(cf.to)}</span>
    </div>
    <div class="report-summary">
      <div class="summary-item"><span>Beginning cash</span><strong>${money(cf.beginningCash)}</strong></div>
      <div class="summary-item"><span>Net change</span><strong>${money(cf.netChange)}</strong></div>
      <div class="summary-item"><span>Ending cash</span><strong>${money(cf.endingCash)}</strong></div>
    </div>
    ${cf.categories.length === 0
      ? '<div class="empty">No cash activity in this period.</div>'
      : `<div class="report-table-wrap"><table class="table">
          <thead><tr><th>Category</th><th class="num">Inflows</th><th class="num">Outflows</th><th class="num">Net</th></tr></thead>
          <tbody>
            ${cf.categories.map((c) => `
              <tr>
                <td>${esc(c.label)}</td>
                <td class="num">${c.inflow ? money(c.inflow) : '<span class="muted">—</span>'}</td>
                <td class="num">${c.outflow ? money(c.outflow) : '<span class="muted">—</span>'}</td>
                <td class="num">${money(c.net)}</td>
              </tr>`).join('')}
          </tbody>
          <tfoot>
            <tr class="report-total grand">
              <td>Total</td>
              <td class="num">${money(cf.totals.inflow)}</td>
              <td class="num">${money(cf.totals.outflow)}</td>
              <td class="num">${money(cf.totals.net)}</td>
            </tr>
          </tfoot>
        </table></div>`}`;
}

async function renderTrialBalancePanel(panel) {
  panel.innerHTML = `
    <div class="report-subhead">
      <div class="report-controls">
        <label>As of <input type="date" id="tb-date" value="${todayIso()}"></label>
        <button class="btn primary" id="tb-run">Run report</button>
        <a class="btn report-export" id="tb-export" href="${exportHref('/api/reports/trial-balance', { asOf: todayIso() })}">Export CSV</a>
      </div>
    </div>
    <div class="report-result" id="tb-result"><div class="loading">Running…</div></div>`;
  const runTb = async () => {
    const box = $('#tb-result');
    const asOf = $('#tb-date').value;
    $('#tb-export').href = exportHref('/api/reports/trial-balance', { asOf });
    box.innerHTML = '<div class="loading">Running…</div>';
    try {
      const tb = await api(`/api/reports/trial-balance?asOf=${encodeURIComponent(asOf)}`);
      box.innerHTML = trialBalanceHtml(tb);
    } catch (err) {
      box.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
    }
  };
  $('#tb-run').addEventListener('click', runTb);
  await runTb();
}

async function renderGeneralLedgerPanel(panel, activeAccounts) {
  panel.innerHTML = `
    <div class="report-subhead">
      <div class="report-controls">
        <label>Account
          <select id="gl-account">
            ${state.meta.accountTypes.map((t) => {
              const list = activeAccounts.filter((a) => a.type === t.value);
              if (!list.length) return '';
              return `<optgroup label="${esc(t.label)}">${list.map((a) =>
                `<option value="${a.id}">${esc(a.number)} · ${esc(a.name)}</option>`).join('')}</optgroup>`;
            }).join('')}
          </select>
        </label>
        <label>From <input type="date" id="gl-from"></label>
        <label>To <input type="date" id="gl-to"></label>
        <button class="btn primary" id="gl-run">Run report</button>
        <a class="btn report-export" id="gl-export" href="#">Export CSV</a>
      </div>
    </div>
    <div class="report-result" id="gl-result"><div class="loading">Running…</div></div>`;
  const runGl = async () => {
    const box = $('#gl-result');
    const accountId = $('#gl-account').value;
    if (!accountId) return;
    const params = new URLSearchParams({ accountId });
    if ($('#gl-from').value) params.set('from', $('#gl-from').value);
    if ($('#gl-to').value) params.set('to', $('#gl-to').value);
    $('#gl-export').href = `${'/api/reports/general-ledger'}?${params.toString()}&format=csv`;
    box.innerHTML = '<div class="loading">Running…</div>';
    try {
      const gl = await api(`/api/reports/general-ledger?${params.toString()}`);
      box.innerHTML = generalLedgerHtml(gl);
    } catch (err) {
      box.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
    }
  };
  $('#gl-run').addEventListener('click', runGl);
  await runGl();
}

async function renderProfitAndLossPanel(panel) {
  const from = fiscalYearStartIso();
  const to = todayIso();
  panel.innerHTML = `
    <div class="report-subhead">
      <div class="report-controls">
        <label>From <input type="date" id="pl-from" value="${from}"></label>
        <label>To <input type="date" id="pl-to" value="${to}"></label>
        <button class="btn primary" id="pl-run">Run report</button>
        <a class="btn report-export" id="pl-export" href="${exportHref('/api/reports/profit-and-loss', { from, to })}">Export CSV</a>
      </div>
    </div>
    <div class="report-result" id="pl-result"><div class="loading">Running…</div></div>`;
  const runPl = async () => {
    const box = $('#pl-result');
    const params = new URLSearchParams({ from: $('#pl-from').value, to: $('#pl-to').value });
    $('#pl-export').href = `${'/api/reports/profit-and-loss'}?${params.toString()}&format=csv`;
    box.innerHTML = '<div class="loading">Running…</div>';
    try {
      const pl = await api(`/api/reports/profit-and-loss?${params.toString()}`);
      box.innerHTML = profitAndLossHtml(pl);
    } catch (err) {
      box.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
    }
  };
  $('#pl-run').addEventListener('click', runPl);
  await runPl();
}

async function renderBalanceSheetPanel(panel) {
  panel.innerHTML = `
    <div class="report-subhead">
      <div class="report-controls">
        <label>As of <input type="date" id="bs-date" value="${todayIso()}"></label>
        <button class="btn primary" id="bs-run">Run report</button>
        <a class="btn report-export" id="bs-export" href="${exportHref('/api/reports/balance-sheet', { asOf: todayIso() })}">Export CSV</a>
      </div>
    </div>
    <div class="report-result" id="bs-result"><div class="loading">Running…</div></div>`;
  const runBs = async () => {
    const box = $('#bs-result');
    const asOf = $('#bs-date').value;
    $('#bs-export').href = exportHref('/api/reports/balance-sheet', { asOf });
    box.innerHTML = '<div class="loading">Running…</div>';
    try {
      const bs = await api(`/api/reports/balance-sheet?asOf=${encodeURIComponent(asOf)}`);
      box.innerHTML = balanceSheetHtml(bs);
    } catch (err) {
      box.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
    }
  };
  $('#bs-run').addEventListener('click', runBs);
  await runBs();
}

async function renderAgingPanel(panel, kind) {
  const isAr = kind === 'ar';
  const prefix = isAr ? 'ar' : 'ap';
  const path = `/api/reports/${prefix}-aging`;
  panel.innerHTML = `
    <div class="report-subhead">
      <div class="report-controls">
        <label>As of <input type="date" id="${prefix}-date" value="${todayIso()}"></label>
        <button class="btn primary" id="${prefix}-run">Run report</button>
        <a class="btn report-export" id="${prefix}-export" href="${exportHref(path, { asOf: todayIso() })}">Export CSV</a>
      </div>
    </div>
    <div class="report-result" id="${prefix}-result"><div class="loading">Running…</div></div>`;
  const runAging = async () => {
    const box = $(`#${prefix}-result`);
    const asOf = $(`#${prefix}-date`).value;
    $(`#${prefix}-export`).href = exportHref(path, { asOf });
    box.innerHTML = '<div class="loading">Running…</div>';
    try {
      const r = await api(`${path}?asOf=${encodeURIComponent(asOf)}`);
      box.innerHTML = agingHtml(r, kind);
    } catch (err) {
      box.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
    }
  };
  $(`#${prefix}-run`).addEventListener('click', runAging);
  await runAging();
}

async function renderCashFlowPanel(panel) {
  const from = fiscalYearStartIso();
  const to = todayIso();
  panel.innerHTML = `
    <div class="report-subhead">
      <div class="report-controls">
        <label>From <input type="date" id="cf-from" value="${from}"></label>
        <label>To <input type="date" id="cf-to" value="${to}"></label>
        <button class="btn primary" id="cf-run">Run report</button>
        <a class="btn report-export" id="cf-export" href="${exportHref('/api/reports/cash-flow', { from, to })}">Export CSV</a>
      </div>
    </div>
    <div class="report-result" id="cf-result"><div class="loading">Running…</div></div>`;
  const runCf = async () => {
    const box = $('#cf-result');
    const params = new URLSearchParams({ from: $('#cf-from').value, to: $('#cf-to').value });
    $('#cf-export').href = `${'/api/reports/cash-flow'}?${params.toString()}&format=csv`;
    box.innerHTML = '<div class="loading">Running…</div>';
    try {
      const cf = await api(`/api/reports/cash-flow?${params.toString()}`);
      box.innerHTML = cashFlowHtml(cf);
    } catch (err) {
      box.innerHTML = `<div class="card error-card">${esc(err.message)}</div>`;
    }
  };
  $('#cf-run').addEventListener('click', runCf);
  await runCf();
}

async function renderReports(view) {
  await loadAccounts();
  const activeAccounts = state.accounts.filter((a) => a.isActive || a.hasActivity);
  const tab = state.reportTab || 'trial-balance';
  const tabs = [
    ['trial-balance', 'Trial Balance'],
    ['general-ledger', 'General Ledger'],
    ['profit-and-loss', 'Profit & Loss'],
    ['balance-sheet', 'Balance Sheet'],
    ['ar-aging', 'A/R Aging'],
    ['ap-aging', 'A/P Aging'],
    ['cash-flow', 'Cash Flow'],
  ];

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Reports</h2>
        <p class="sub">Financial statements computed live from posted entries · every report exports to CSV</p>
      </div>
    </div>
    <div class="card tabbed">
      <div class="subtabs" id="report-subtabs">
        ${tabs.map(([key, label]) =>
          `<button data-report="${key}" class="${tab === key ? 'active' : ''}">${label}</button>`).join('')}
      </div>
      <div id="report-panel"></div>
    </div>`;

  $$('#report-subtabs button', view).forEach((b) => b.addEventListener('click', async () => {
    state.reportTab = b.dataset.report;
    await renderReports(view);
  }));

  const panel = $('#report-panel');
  if (tab === 'general-ledger') await renderGeneralLedgerPanel(panel, activeAccounts);
  else if (tab === 'profit-and-loss') await renderProfitAndLossPanel(panel);
  else if (tab === 'balance-sheet') await renderBalanceSheetPanel(panel);
  else if (tab === 'ar-aging') await renderAgingPanel(panel, 'ar');
  else if (tab === 'ap-aging') await renderAgingPanel(panel, 'ap');
  else if (tab === 'cash-flow') await renderCashFlowPanel(panel);
  else await renderTrialBalancePanel(panel);
}

// ------------------------------------------------------- SP2: lists helpers
function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

async function loadTerms() {
  const { terms } = await api('/api/terms');
  state.terms = terms;
  return terms;
}

async function loadTaxCodes() {
  const { taxCodes } = await api('/api/tax-codes');
  state.taxCodes = taxCodes;
  return taxCodes;
}

function termsOptionsHtml(selectedId) {
  return '<option value="">— None —</option>' + state.terms
    .filter((t) => t.isActive || t.id === selectedId)
    .map((t) => `<option value="${t.id}" ${t.id === selectedId ? 'selected' : ''}>${esc(t.name)}${t.dueDays ? ` · ${t.dueDays} days` : ''}</option>`)
    .join('');
}

function applySearch(inputId, tableId) {
  const input = $('#' + inputId);
  const table = $('#' + tableId);
  if (!input || !table) return;
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    $$('tbody tr', table).forEach((tr) => {
      if (tr.dataset.search === undefined) return;
      tr.style.display = q === '' || tr.dataset.search.includes(q) ? '' : 'none';
    });
  });
}

// ---------------------------------------------------------------- customers
let editingCustomerId = null;

function openCustomerDialog(customerId) {
  editingCustomerId = customerId || null;
  const c = customerId ? state.customers.find((x) => x.id === customerId) : null;
  $('#customer-dialog-title').textContent = c ? `Edit customer — ${c.name}` : 'New Customer';
  $('#cust-name').value = c ? c.name : '';
  $('#cust-company').value = c ? c.companyName : '';
  $('#cust-email').value = c ? c.email : '';
  $('#cust-phone').value = c ? c.phone : '';
  $('#cust-terms').innerHTML = termsOptionsHtml(c ? c.termsId : null);
  $('#cust-billing').value = c ? c.billingAddress : '';
  $('#cust-shipping').value = c ? c.shippingAddress : '';
  $('#cust-notes').value = c ? c.notes : '';
  $('#cust-active-wrap').style.display = c ? '' : 'none';
  $('#cust-active').checked = c ? c.isActive : true;
  $('#customer-dialog').showModal();
  setTimeout(() => $('#cust-name').focus(), 30);
}

function bindCustomerDialog() {
  $('#customer-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!$('#cust-name').value.trim()) return toast('Display name is required', 'error');
    const payload = {
      name: $('#cust-name').value.trim(),
      companyName: $('#cust-company').value.trim(),
      email: $('#cust-email').value.trim(),
      phone: $('#cust-phone').value.trim(),
      termsId: $('#cust-terms').value ? Number($('#cust-terms').value) : null,
      billingAddress: $('#cust-billing').value.trim(),
      shippingAddress: $('#cust-shipping').value.trim(),
      notes: $('#cust-notes').value.trim(),
    };
    if (editingCustomerId) payload.isActive = $('#cust-active').checked;
    const btn = $('#customer-save');
    btn.disabled = true;
    try {
      if (editingCustomerId) {
        await api(`/api/customers/${editingCustomerId}`, { method: 'PUT', body: payload });
        toast('Customer updated', 'success');
      } else {
        await api('/api/customers', { method: 'POST', body: payload });
        toast('Customer created', 'success');
      }
      $('#customer-dialog').close();
      if (state.tab === 'customers') await showTab('customers');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

async function renderCustomers(view) {
  const [res] = await Promise.all([api('/api/customers'), loadTerms()]);
  const customers = res.customers;
  state.customers = customers;
  const activeCount = customers.filter((c) => c.isActive).length;

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Customers</h2>
        <p class="sub">${plural(customers.length, 'customer')} · ${activeCount} active</p>
      </div>
      <div class="head-actions">
        <input id="cust-search" class="search" placeholder="Search customers…" autocomplete="off">
        <button class="btn primary" id="add-customer-btn">+ New customer</button>
      </div>
    </div>
    <div class="card table-card">
      ${customers.length === 0
        ? '<div class="empty">No customers yet. Add your first customer to get started.</div>'
        : `<table class="table" id="cust-table">
          <thead>
            <tr><th>Name</th><th>Email</th><th>Phone</th><th>Terms</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            ${customers.map((c) => `
              <tr class="${c.isActive ? '' : 'inactive'}" data-search="${esc(`${c.name} ${c.companyName} ${c.email} ${c.phone}`.toLowerCase())}">
                <td>
                  <strong>${esc(c.name)}</strong>
                  ${c.companyName ? `<div class="muted small">${esc(c.companyName)}</div>` : ''}
                </td>
                <td>${c.email ? esc(c.email) : '<span class="muted">—</span>'}</td>
                <td>${c.phone ? esc(c.phone) : '<span class="muted">—</span>'}</td>
                <td>${c.termsName ? esc(c.termsName) : '<span class="muted">—</span>'}</td>
                <td>${c.isActive ? '<span class="badge green">Active</span>' : '<span class="badge grey">Inactive</span>'}</td>
                <td class="actions">
                  <button class="btn link" data-attachments="customer:${c.id}" data-attachments-label="Customer — ${esc(c.name)}">Files</button>
                  <button class="btn link" data-edit-customer="${c.id}">Edit</button>
                  <button class="btn link danger" data-del-customer="${c.id}">Delete</button>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>`}
    </div>`;

  $('#add-customer-btn').addEventListener('click', () => openCustomerDialog(null));
  applySearch('cust-search', 'cust-table');
  $$('[data-edit-customer]', view).forEach((b) =>
    b.addEventListener('click', () => openCustomerDialog(Number(b.dataset.editCustomer))));
  $$('[data-del-customer]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const c = state.customers.find((x) => x.id === Number(b.dataset.delCustomer));
      if (!c || !confirm(`Delete customer "${c.name}"?`)) return;
      try {
        await api(`/api/customers/${c.id}`, { method: 'DELETE' });
        toast('Customer deleted', 'success');
        await showTab('customers');
      } catch (err) { toast(err.message, 'error'); }
    }));
}

// ------------------------------------------------------------------ vendors
let editingVendorId = null;

function openVendorDialog(vendorId) {
  editingVendorId = vendorId || null;
  const v = vendorId ? state.vendors.find((x) => x.id === vendorId) : null;
  $('#vendor-dialog-title').textContent = v ? `Edit vendor — ${v.name}` : 'New Vendor';
  $('#vend-name').value = v ? v.name : '';
  $('#vend-company').value = v ? v.companyName : '';
  $('#vend-email').value = v ? v.email : '';
  $('#vend-phone').value = v ? v.phone : '';
  $('#vend-terms').innerHTML = termsOptionsHtml(v ? v.termsId : null);
  $('#vend-address').value = v ? v.address : '';
  $('#vend-notes').value = v ? v.notes : '';
  $('#vend-active-wrap').style.display = v ? '' : 'none';
  $('#vend-active').checked = v ? v.isActive : true;
  $('#vendor-dialog').showModal();
  setTimeout(() => $('#vend-name').focus(), 30);
}

function bindVendorDialog() {
  $('#vendor-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!$('#vend-name').value.trim()) return toast('Display name is required', 'error');
    const payload = {
      name: $('#vend-name').value.trim(),
      companyName: $('#vend-company').value.trim(),
      email: $('#vend-email').value.trim(),
      phone: $('#vend-phone').value.trim(),
      termsId: $('#vend-terms').value ? Number($('#vend-terms').value) : null,
      address: $('#vend-address').value.trim(),
      notes: $('#vend-notes').value.trim(),
    };
    if (editingVendorId) payload.isActive = $('#vend-active').checked;
    const btn = $('#vendor-save');
    btn.disabled = true;
    try {
      if (editingVendorId) {
        await api(`/api/vendors/${editingVendorId}`, { method: 'PUT', body: payload });
        toast('Vendor updated', 'success');
      } else {
        await api('/api/vendors', { method: 'POST', body: payload });
        toast('Vendor created', 'success');
      }
      $('#vendor-dialog').close();
      if (state.tab === 'vendors') await showTab('vendors');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

async function renderVendors(view) {
  const [res] = await Promise.all([api('/api/vendors'), loadTerms()]);
  const vendors = res.vendors;
  state.vendors = vendors;
  const activeCount = vendors.filter((v) => v.isActive).length;

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Vendors</h2>
        <p class="sub">${plural(vendors.length, 'vendor')} · ${activeCount} active</p>
      </div>
      <div class="head-actions">
        <input id="vend-search" class="search" placeholder="Search vendors…" autocomplete="off">
        <button class="btn primary" id="add-vendor-btn">+ New vendor</button>
      </div>
    </div>
    <div class="card table-card">
      ${vendors.length === 0
        ? '<div class="empty">No vendors yet. Add suppliers and service providers you buy from.</div>'
        : `<table class="table" id="vend-table">
          <thead>
            <tr><th>Name</th><th>Email</th><th>Phone</th><th>Terms</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            ${vendors.map((v) => `
              <tr class="${v.isActive ? '' : 'inactive'}" data-search="${esc(`${v.name} ${v.companyName} ${v.email} ${v.phone}`.toLowerCase())}">
                <td>
                  <strong>${esc(v.name)}</strong>
                  ${v.companyName ? `<div class="muted small">${esc(v.companyName)}</div>` : ''}
                </td>
                <td>${v.email ? esc(v.email) : '<span class="muted">—</span>'}</td>
                <td>${v.phone ? esc(v.phone) : '<span class="muted">—</span>'}</td>
                <td>${v.termsName ? esc(v.termsName) : '<span class="muted">—</span>'}</td>
                <td>${v.isActive ? '<span class="badge green">Active</span>' : '<span class="badge grey">Inactive</span>'}</td>
                <td class="actions">
                  <button class="btn link" data-attachments="vendor:${v.id}" data-attachments-label="Vendor — ${esc(v.name)}">Files</button>
                  <button class="btn link" data-edit-vendor="${v.id}">Edit</button>
                  <button class="btn link danger" data-del-vendor="${v.id}">Delete</button>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>`}
    </div>`;

  $('#add-vendor-btn').addEventListener('click', () => openVendorDialog(null));
  applySearch('vend-search', 'vend-table');
  $$('[data-edit-vendor]', view).forEach((b) =>
    b.addEventListener('click', () => openVendorDialog(Number(b.dataset.editVendor))));
  $$('[data-del-vendor]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const v = state.vendors.find((x) => x.id === Number(b.dataset.delVendor));
      if (!v || !confirm(`Delete vendor "${v.name}"?`)) return;
      try {
        await api(`/api/vendors/${v.id}`, { method: 'DELETE' });
        toast('Vendor deleted', 'success');
        await showTab('vendors');
      } catch (err) { toast(err.message, 'error'); }
    }));
}

// -------------------------------------------------------------------- items
let editingItemId = null;

function openItemDialog(itemId) {
  editingItemId = itemId || null;
  const it = itemId ? state.items.find((x) => x.id === itemId) : null;
  $('#item-dialog-title').textContent = it ? `Edit item — ${it.name}` : 'New Item';
  $('#item-name').value = it ? it.name : '';
  $('#item-type').innerHTML = state.meta.itemTypes
    .map((t) => `<option value="${t.value}">${esc(t.label)}</option>`).join('');
  $('#item-type').value = it ? it.type : 'service';
  $('#item-sku').value = it ? it.sku : '';
  $('#item-price').value = it ? (it.unitPrice / 100).toFixed(2) : '';
  $('#item-cost').value = it ? (it.cost / 100).toFixed(2) : '';
  $('#item-desc').value = it ? it.description : '';

  const incomeAccounts = state.accounts.filter((a) =>
    a.type === 'income' && (a.isActive || (it && a.id === it.incomeAccountId)));
  $('#item-income').innerHTML = incomeAccounts
    .map((a) => `<option value="${a.id}">${esc(a.number)} · ${esc(a.name)}</option>`).join('');
  if (it) $('#item-income').value = String(it.incomeAccountId);
  else {
    const def = incomeAccounts.find((a) => a.number === '4000') || incomeAccounts[0];
    if (def) $('#item-income').value = String(def.id);
  }

  const expenseAccounts = state.accounts.filter((a) =>
    (a.type === 'expense' || a.type === 'asset') && (a.isActive || (it && a.id === it.expenseAccountId)));
  $('#item-expense').innerHTML = '<option value="">— None —</option>' + expenseAccounts
    .map((a) => `<option value="${a.id}">${esc(a.number)} · ${esc(a.name)}</option>`).join('');
  $('#item-expense').value = it && it.expenseAccountId ? String(it.expenseAccountId) : '';

  const taxCodes = state.taxCodes.filter((t) => t.isActive || (it && t.id === it.taxCodeId));
  $('#item-tax').innerHTML = '<option value="">— None —</option>' + taxCodes
    .map((t) => `<option value="${t.id}">${esc(t.name)} (${Number((t.rateBps / 100).toFixed(2))}%)</option>`).join('');
  $('#item-tax').value = it && it.taxCodeId ? String(it.taxCodeId) : '';

  $('#item-active-wrap').style.display = it ? '' : 'none';
  $('#item-active').checked = it ? it.isActive : true;
  $('#item-dialog').showModal();
  setTimeout(() => $('#item-name').focus(), 30);
}

function bindItemDialog() {
  $('#item-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!$('#item-name').value.trim()) return toast('Item name is required', 'error');
    const unitPrice = parseMoney($('#item-price').value);
    const cost = parseMoney($('#item-cost').value);
    if (Number.isNaN(unitPrice) || Number.isNaN(cost) || unitPrice < 0 || cost < 0) {
      return toast('Enter valid non-negative amounts for sales price and cost', 'error');
    }
    const payload = {
      name: $('#item-name').value.trim(),
      type: $('#item-type').value,
      sku: $('#item-sku').value.trim(),
      description: $('#item-desc').value.trim(),
      unitPrice,
      cost,
      incomeAccountId: Number($('#item-income').value),
      expenseAccountId: $('#item-expense').value ? Number($('#item-expense').value) : null,
      taxCodeId: $('#item-tax').value ? Number($('#item-tax').value) : null,
    };
    if (editingItemId) payload.isActive = $('#item-active').checked;
    const btn = $('#item-save');
    btn.disabled = true;
    try {
      if (editingItemId) {
        await api(`/api/items/${editingItemId}`, { method: 'PUT', body: payload });
        toast('Item updated', 'success');
      } else {
        await api('/api/items', { method: 'POST', body: payload });
        toast('Item created', 'success');
      }
      $('#item-dialog').close();
      if (state.tab === 'items') await showTab('items');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

async function renderItems(view) {
  const [res] = await Promise.all([api('/api/items'), loadAccounts(), loadTaxCodes()]);
  const items = res.items;
  state.items = items;
  const activeCount = items.filter((i) => i.isActive).length;
  const itemTypeBadge = (t) => (t === 'product'
    ? '<span class="badge amber">Product</span>'
    : '<span class="badge blue">Service</span>');

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Items</h2>
        <p class="sub">${plural(items.length, 'item')} · ${activeCount} active · products &amp; services you sell</p>
      </div>
      <div class="head-actions">
        <input id="item-search" class="search" placeholder="Search items…" autocomplete="off">
        <button class="btn primary" id="add-item-btn">+ New item</button>
      </div>
    </div>
    <div class="card table-card">
      ${items.length === 0
        ? '<div class="empty">No items yet. Add a product or service to use on invoices and bills.</div>'
        : `<table class="table" id="item-table">
          <thead>
            <tr>
              <th>Item</th><th>Type</th><th>Income account</th><th>Tax</th>
              <th class="num">Sales price</th><th class="num">Cost</th><th>Status</th><th></th>
            </tr>
          </thead>
          <tbody>
            ${items.map((it) => `
              <tr class="${it.isActive ? '' : 'inactive'}" data-search="${esc(`${it.name} ${it.sku} ${it.description}`.toLowerCase())}">
                <td>
                  <strong>${esc(it.name)}</strong>
                  ${it.sku ? `<div class="muted small mono">SKU ${esc(it.sku)}</div>` : ''}
                </td>
                <td>${itemTypeBadge(it.type)}</td>
                <td><span class="mono">${esc(it.incomeAccountNumber)}</span> · ${esc(it.incomeAccountName)}</td>
                <td>${it.taxCodeName
                  ? `${esc(it.taxCodeName)} <span class="muted small">(${Number((it.taxRateBps / 100).toFixed(2))}%)</span>`
                  : '<span class="muted">—</span>'}</td>
                <td class="num">${money(it.unitPrice)}</td>
                <td class="num">${money(it.cost)}</td>
                <td>${it.isActive ? '<span class="badge green">Active</span>' : '<span class="badge grey">Inactive</span>'}</td>
                <td class="actions">
                  <button class="btn link" data-attachments="item:${it.id}" data-attachments-label="Item — ${esc(it.name)}">Files</button>
                  <button class="btn link" data-edit-item="${it.id}">Edit</button>
                  <button class="btn link danger" data-del-item="${it.id}">Delete</button>
                </td>
              </tr>`).join('')}
          </tbody>
        </table>`}
    </div>`;

  $('#add-item-btn').addEventListener('click', () => openItemDialog(null));
  applySearch('item-search', 'item-table');
  $$('[data-edit-item]', view).forEach((b) =>
    b.addEventListener('click', () => openItemDialog(Number(b.dataset.editItem))));
  $$('[data-del-item]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const it = state.items.find((x) => x.id === Number(b.dataset.delItem));
      if (!it || !confirm(`Delete item "${it.name}"?`)) return;
      try {
        await api(`/api/items/${it.id}`, { method: 'DELETE' });
        toast('Item deleted', 'success');
        await showTab('items');
      } catch (err) { toast(err.message, 'error'); }
    }));
}

function bindListDialogs() {
  $$('[data-close-dialog]').forEach((btn) =>
    btn.addEventListener('click', () => $('#' + btn.dataset.closeDialog).close()));
  bindCustomerDialog();
  bindVendorDialog();
  bindItemDialog();
  bindTxDialogs();
}

// --------------------------------------------------- settings: terms & taxes
function parseRateInput(value) {
  const s = String(value ?? '').trim().replace(/%/g, '');
  if (s === '') return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return NaN;
  return Math.round(Number(s) * 100); // basis points
}

function renderTermsRows() {
  const tbody = $('#terms-rows');
  if (!tbody) return;
  tbody.innerHTML = state.terms.map((t) => `
    <tr>
      <td><input class="term-name" value="${esc(t.name)}" maxlength="80" style="width:100%"></td>
      <td><input class="term-days" type="number" min="0" max="365" step="1" value="${t.dueDays}" style="width:80px"></td>
      <td class="actions">
        <button class="btn small" data-term-save="${t.id}">Save</button>
        <button class="btn link danger" data-term-del="${t.id}">Delete</button>
      </td>
    </tr>`).join('') + `
    <tr class="new-row">
      <td><input id="new-term-name" placeholder="e.g. Net 45" maxlength="80" style="width:100%"></td>
      <td><input id="new-term-days" type="number" min="0" max="365" step="1" placeholder="45" style="width:80px"></td>
      <td class="actions"><button class="btn primary small" id="add-term-btn">Add</button></td>
    </tr>`;

  $$('[data-term-save]', tbody).forEach((btn) => btn.addEventListener('click', async () => {
    const tr = btn.closest('tr');
    try {
      await api(`/api/terms/${btn.dataset.termSave}`, {
        method: 'PUT',
        body: { name: $('.term-name', tr).value.trim(), dueDays: Number($('.term-days', tr).value) },
      });
      toast('Payment term saved', 'success');
      await loadTerms();
      renderTermsRows();
    } catch (err) { toast(err.message, 'error'); }
  }));
  $$('[data-term-del]', tbody).forEach((btn) => btn.addEventListener('click', async () => {
    const t = state.terms.find((x) => x.id === Number(btn.dataset.termDel));
    if (!t || !confirm(`Delete payment term "${t.name}"?`)) return;
    try {
      await api(`/api/terms/${t.id}`, { method: 'DELETE' });
      toast('Payment term deleted', 'success');
      await loadTerms();
      renderTermsRows();
    } catch (err) { toast(err.message, 'error'); }
  }));
  $('#add-term-btn', tbody).addEventListener('click', async () => {
    const name = $('#new-term-name').value.trim();
    if (!name) return toast('Enter a name for the new payment term', 'error');
    try {
      await api('/api/terms', {
        method: 'POST',
        body: { name, dueDays: Number($('#new-term-days').value || 0) },
      });
      toast('Payment term added', 'success');
      await loadTerms();
      renderTermsRows();
    } catch (err) { toast(err.message, 'error'); }
  });
}

function renderTaxRows() {
  const tbody = $('#tax-rows');
  if (!tbody) return;
  tbody.innerHTML = (state.taxCodes.length ? state.taxCodes.map((t) => `
    <tr>
      <td><input class="tax-name" value="${esc(t.name)}" maxlength="80" style="width:100%"></td>
      <td><input class="tax-rate" inputmode="decimal" value="${Number((t.rateBps / 100).toFixed(2))}" style="width:80px"></td>
      <td class="actions">
        <button class="btn small" data-tax-save="${t.id}">Save</button>
        <button class="btn link danger" data-tax-del="${t.id}">Delete</button>
      </td>
    </tr>`).join('') : '') + `
    <tr class="new-row">
      <td><input id="new-tax-name" placeholder="e.g. NY Sales Tax" maxlength="80" style="width:100%"></td>
      <td><input id="new-tax-rate" inputmode="decimal" placeholder="8.875" style="width:80px"></td>
      <td class="actions"><button class="btn primary small" id="add-tax-btn">Add</button></td>
    </tr>`;

  $$('[data-tax-save]', tbody).forEach((btn) => btn.addEventListener('click', async () => {
    const tr = btn.closest('tr');
    const rateBps = parseRateInput($('.tax-rate', tr).value);
    if (Number.isNaN(rateBps)) return toast('Enter a valid tax rate, e.g. 8.25', 'error');
    try {
      await api(`/api/tax-codes/${btn.dataset.taxSave}`, {
        method: 'PUT',
        body: { name: $('.tax-name', tr).value.trim(), rateBps },
      });
      toast('Tax code saved', 'success');
      await loadTaxCodes();
      renderTaxRows();
    } catch (err) { toast(err.message, 'error'); }
  }));
  $$('[data-tax-del]', tbody).forEach((btn) => btn.addEventListener('click', async () => {
    const t = state.taxCodes.find((x) => x.id === Number(btn.dataset.taxDel));
    if (!t || !confirm(`Delete tax code "${t.name}"?`)) return;
    try {
      await api(`/api/tax-codes/${t.id}`, { method: 'DELETE' });
      toast('Tax code deleted', 'success');
      await loadTaxCodes();
      renderTaxRows();
    } catch (err) { toast(err.message, 'error'); }
  }));
  $('#add-tax-btn', tbody).addEventListener('click', async () => {
    const name = $('#new-tax-name').value.trim();
    if (!name) return toast('Enter a name for the new tax code', 'error');
    const rateBps = parseRateInput($('#new-tax-rate').value);
    if (Number.isNaN(rateBps)) return toast('Enter a valid tax rate, e.g. 8.25', 'error');
    try {
      await api('/api/tax-codes', { method: 'POST', body: { name, rateBps } });
      toast('Tax code added', 'success');
      await loadTaxCodes();
      renderTaxRows();
    } catch (err) { toast(err.message, 'error'); }
  });
}

// ---------------------------------------------------------------- settings
async function renderSettings(view) {
  const c = state.company;
  await Promise.all([loadTerms(), loadTaxCodes()]);
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Company Settings</h2>
        <p class="sub">Basic company profile used across reports and the interface</p>
      </div>
    </div>
    <div class="card">
      <form id="settings-form">
        <div class="settings-grid">
          <label class="full">Company name
            <input id="set-name" required maxlength="120" value="${esc(c.name)}">
          </label>
          <label class="full">Legal name
            <input id="set-legal" maxlength="160" value="${esc(c.legalName)}" placeholder="Optional">
          </label>
          <label class="full">Address
            <input id="set-address" maxlength="500" value="${esc(c.address)}" placeholder="Street, city, state, ZIP">
          </label>
          <label>Fiscal year starts
            <select id="set-month">
              ${MONTHS.map((m, i) => `<option value="${i + 1}" ${c.fiscalYearStartMonth === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}
            </select>
          </label>
          <label>Base currency (ISO code)
            <input id="set-currency" maxlength="3" value="${esc(c.currency)}" placeholder="USD">
          </label>
        </div>
        <div style="margin-top:18px">
          <button type="submit" class="btn primary" id="set-save">Save settings</button>
        </div>
      </form>
    </div>

    <div class="grid-2" style="margin-top:20px">
      <div class="card">
        <div class="card-head">
          <h3>Payment terms</h3>
          <span class="muted small">Default due dates for customers &amp; vendors</span>
        </div>
        <div class="report-table-wrap">
          <table class="table compact">
            <thead><tr><th>Name</th><th style="width:100px">Due days</th><th style="width:130px"></th></tr></thead>
            <tbody id="terms-rows"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>Sales tax codes</h3>
          <span class="muted small">Tax rates applied to items</span>
        </div>
        <div class="report-table-wrap">
          <table class="table compact">
            <thead><tr><th>Name</th><th style="width:100px">Rate %</th><th style="width:130px"></th></tr></thead>
            <tbody id="tax-rows"></tbody>
          </table>
        </div>
      </div>
    </div>
    ${isAdmin() ? `
    <div class="card" style="margin-top:20px">
      <div class="card-head">
        <h3>Backup &amp; restore</h3>
        <span class="badge purple">Admin only</span>
      </div>
      <p class="muted small">Download a complete JSON backup of the company profile, books, users and audit log — or restore an earlier backup. Restoring replaces <strong>all</strong> current books, users and settings, then signs you back in as the restored administrator.</p>
      <div class="backup-actions">
        <a class="btn" href="/api/backup/export" download id="backup-download">Download backup (.json)</a>
        <label class="btn ghost backup-upload">Restore from backup…
          <input type="file" id="backup-file" accept=".json,application/json" hidden>
        </label>
      </div>
    </div>` : ''}`;

  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#set-save');
    btn.disabled = true;
    try {
      const updated = await api('/api/company', {
        method: 'PUT',
        body: {
          name: $('#set-name').value.trim(),
          legalName: $('#set-legal').value.trim(),
          address: $('#set-address').value.trim(),
          fiscalYearStartMonth: Number($('#set-month').value),
          currency: $('#set-currency').value.trim(),
        },
      });
      state.company = updated;
      renderCompanyName();
      toast('Settings saved', 'success');
      await showTab('settings');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  renderTermsRows();
  renderTaxRows();

  const backupInput = $('#backup-file');
  if (backupInput) {
    backupInput.addEventListener('change', async () => {
      const file = backupInput.files?.[0];
      backupInput.value = '';
      if (!file) return;
      let backup;
      try {
        backup = JSON.parse(await file.text());
      } catch {
        toast(`Could not read "${file.name}" — not a valid JSON backup`, 'error');
        return;
      }
      if (!confirm(`Restore backup "${file.name}"?\n\nThis replaces ALL current books, users and settings with the backup. You will be signed back in as the restored administrator.`)) return;
      try {
        const res = await api('/api/backup/restore', { method: 'POST', body: { backup, confirm: true } });
        state.user = res.user;
        state.hasUsers = true;
        if (res.restored?.company) {
          state.company = res.restored.company;
          renderCompanyName();
        }
        renderUserBox();
        syncNavForRole();
        resetClientCaches();
        const c = res.restored?.counts || {};
        toast(`Backup restored — ${plural(c.customers || 0, 'customer')}, ${plural(c.journal_entries || 0, 'journal entry').replace('entrys', 'entries')}`, 'success');
        await showTab('dashboard');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }
}

// ============================================================ SP3: transactions
// ------------------------------------------------------------- shared helpers
function parseQty(value) {
  const s = String(value ?? '').trim();
  if (s === '') return 1;
  if (!/^\d+(\.\d{1,3})?$/.test(s)) return NaN;
  const n = Number(s);
  return n > 0 && n <= 10000 ? n : NaN;
}

function centsInput(cents) {
  return (Number(cents) / 100).toFixed(2);
}

const ENTRY_SOURCE_LABELS = {
  invoice: 'Invoice',
  credit_memo: 'Credit memo',
  bill: 'Bill',
  payment: 'Payment',
  bill_payment: 'Bill payment',
  reversal: 'Reversal',
};

function entrySourceLabel(source) {
  return ENTRY_SOURCE_LABELS[source] || source;
}

function docStatusBadge(status) {
  const map = {
    open: ['blue', 'Open'],
    partial: ['amber', 'Partial'],
    paid: ['green', 'Paid'],
    applied: ['green', 'Applied'],
  };
  const [cls, label] = map[status] || ['grey', status];
  return `<span class="badge ${cls}">${label}</span>`;
}

function paymentMethodOptionsHtml() {
  return state.meta.paymentMethods
    .map((m) => `<option value="${m.value}">${esc(m.label)}</option>`).join('');
}

const CASH_SUBTYPES = ['bank', 'other_current_asset', 'other_asset'];

function cashAccountOptionsHtml(selectedId) {
  return state.accounts
    .filter((a) => a.type === 'asset' && CASH_SUBTYPES.includes(a.subtype) && a.isActive)
    .map((a) => `<option value="${a.id}" ${Number(selectedId) === a.id ? 'selected' : ''}>${esc(a.number)} · ${esc(a.name)}</option>`)
    .join('');
}

async function loadTxRefs() {
  const [c, v, it] = await Promise.all([
    api('/api/customers'),
    api('/api/vendors'),
    api('/api/items'),
    loadTaxCodes(),
    loadAccounts(),
  ]);
  state.customers = c.customers;
  state.vendors = v.vendors;
  state.items = it.items;
}

async function deleteDoc({ url, question, success }) {
  if (!confirm(question)) return;
  try {
    await api(url, { method: 'DELETE' });
    toast(success, 'success');
    const vd = $('#view-dialog');
    if (vd.open) vd.close();
    await showTab(state.tab);
  } catch (err) { toast(err.message, 'error'); }
}

function showViewDialog(html) {
  const body = $('#view-body');
  body.innerHTML = html;
  const dlg = $('#view-dialog');
  if (!dlg.open) dlg.showModal();
  $$('[data-view-close]', body).forEach((b) => b.addEventListener('click', () => dlg.close()));
}

function journalEntryHtml(je) {
  if (!je) return '';
  return `
    <div class="view-section">
      <h3>Journal entry #${je.entryNo} · ${esc(je.date)} <span class="badge grey">auto-posted</span></h3>
      <table class="table compact">
        <thead><tr><th>Account</th><th>Description</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead>
        <tbody>
          ${je.lines.map((l) => `
            <tr>
              <td><span class="mono">${esc(l.accountNumber)}</span> · ${esc(l.accountName)}</td>
              <td class="muted">${esc(l.description || '—')}</td>
              <td class="num">${l.debit ? money(l.debit) : ''}</td>
              <td class="num">${l.credit ? money(l.credit) : ''}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

function salesLinesTableHtml(lines) {
  return `
    <div class="view-section">
      <h3>Line items</h3>
      <table class="table compact">
        <thead><tr><th>Item / Description</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th><th class="num">Tax</th></tr></thead>
        <tbody>
          ${lines.map((l) => `
            <tr>
              <td><strong>${esc(l.itemName)}</strong><div class="muted small">${esc(l.description || '')}</div></td>
              <td class="num">${Number(l.quantity)}</td>
              <td class="num">${money(l.unitPrice)}</td>
              <td class="num">${money(l.amount)}</td>
              <td class="num">${l.taxAmount ? `${money(l.taxAmount)} <span class="muted small">(${Number((l.taxRateBps / 100).toFixed(2))}%)</span>` : '<span class="muted">—</span>'}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

// ------------------------------------------------- invoices & credit memos tab
function invoicesPanelHtml(invoices) {
  if (!invoices.length) {
    return '<div class="empty">No invoices yet. Create an invoice to bill a customer.</div>';
  }
  return `
    <div class="panel-search"><input id="inv-search" class="search" placeholder="Search invoices…" autocomplete="off"></div>
    <div class="report-table-wrap">
      <table class="table" id="inv-table">
        <thead>
          <tr>
            <th>Invoice</th><th>Customer</th><th>Date</th><th>Due</th>
            <th class="num">Total</th><th class="num">Paid</th><th class="num">Credits</th>
            <th class="num">Balance</th><th>Status</th><th></th>
          </tr>
        </thead>
        <tbody>
          ${invoices.map((i) => `
            <tr data-search="${esc(`${i.number} ${i.customerName} ${i.memo} ${i.date} ${i.status}`.toLowerCase())}">
              <td class="mono">${esc(i.number)}</td>
              <td>
                <strong>${esc(i.customerName)}</strong>
                ${i.memo ? `<div class="muted small">${esc(i.memo)}</div>` : ''}
              </td>
              <td class="mono">${esc(i.date)}</td>
              <td class="mono">${esc(i.dueDate)}</td>
              <td class="num">${money(i.total)}</td>
              <td class="num">${i.paidTotal ? money(i.paidTotal) : '<span class="muted">—</span>'}</td>
              <td class="num">${i.creditTotal ? money(i.creditTotal) : '<span class="muted">—</span>'}</td>
              <td class="num"><strong>${money(i.balance)}</strong></td>
              <td>${docStatusBadge(i.status)}</td>
              <td class="actions">
                <button class="btn link" data-view-invoice="${i.id}">View</button>
                ${i.paidTotal === 0 && i.creditTotal === 0
                  ? `<button class="btn link danger" data-del-invoice="${i.id}">Delete</button>` : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

function creditsPanelHtml(memos) {
  if (!memos.length) {
    return '<div class="empty">No credit memos yet. Issue one to reduce what a customer owes.</div>';
  }
  return `
    <div class="panel-search"><input id="cm-search" class="search" placeholder="Search credit memos…" autocomplete="off"></div>
    <div class="report-table-wrap">
      <table class="table" id="cm-table">
        <thead>
          <tr>
            <th>Credit memo</th><th>Customer</th><th>Date</th>
            <th class="num">Total</th><th class="num">Applied</th><th class="num">Available</th>
            <th>Status</th><th></th>
          </tr>
        </thead>
        <tbody>
          ${memos.map((m) => `
            <tr data-search="${esc(`${m.number} ${m.customerName} ${m.memo} ${m.date} ${m.status}`.toLowerCase())}">
              <td class="mono">${esc(m.number)}</td>
              <td>
                <strong>${esc(m.customerName)}</strong>
                ${m.memo ? `<div class="muted small">${esc(m.memo)}</div>` : ''}
              </td>
              <td class="mono">${esc(m.date)}</td>
              <td class="num">${money(m.total)}</td>
              <td class="num">${m.appliedTotal ? money(m.appliedTotal) : '<span class="muted">—</span>'}</td>
              <td class="num"><strong>${money(m.balance)}</strong></td>
              <td>${docStatusBadge(m.status)}</td>
              <td class="actions">
                <button class="btn link" data-view-credit="${m.id}">View</button>
                ${m.balance > 0 ? `<button class="btn link" data-apply-credit="${m.id}">Apply</button>` : ''}
                <button class="btn link danger" data-del-credit="${m.id}">Delete</button>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

async function renderInvoices(view) {
  const [invRes, cmRes] = await Promise.all([
    api('/api/invoices'),
    api('/api/credit-memos'),
    loadTxRefs(),
  ]);
  const invoices = invRes.invoices;
  const creditMemos = cmRes.creditMemos;
  state.invoices = invoices;
  state.creditMemos = creditMemos;
  const subtab = state.invoicesSubtab || 'invoices';

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Invoices &amp; Credit Memos</h2>
        <p class="sub">${plural(invoices.length, 'invoice')} · ${plural(creditMemos.length, 'credit memo')} · post to Accounts Receivable (1100) automatically</p>
      </div>
      <div class="head-actions">
        <button class="btn" id="new-credit-memo-btn">+ Credit memo</button>
        <button class="btn primary" id="new-invoice-btn">+ New invoice</button>
      </div>
    </div>
    <div class="card tabbed">
      <div class="subtabs" id="inv-subtabs">
        <button data-subtab="invoices" class="${subtab === 'invoices' ? 'active' : ''}">Invoices <span class="count">(${invoices.length})</span></button>
        <button data-subtab="credits" class="${subtab === 'credits' ? 'active' : ''}">Credit memos <span class="count">(${creditMemos.length})</span></button>
      </div>
      ${subtab === 'invoices' ? invoicesPanelHtml(invoices) : creditsPanelHtml(creditMemos)}
    </div>`;

  $('#new-invoice-btn').addEventListener('click', () => openSaleDialog('invoice'));
  $('#new-credit-memo-btn').addEventListener('click', () => openSaleDialog('credit_memo'));
  $$('#inv-subtabs button', view).forEach((b) => b.addEventListener('click', async () => {
    state.invoicesSubtab = b.dataset.subtab;
    await renderInvoices(view);
  }));

  if (subtab === 'invoices') {
    applySearch('inv-search', 'inv-table');
    $$('[data-view-invoice]', view).forEach((b) =>
      b.addEventListener('click', () => openInvoiceView(Number(b.dataset.viewInvoice))));
    $$('[data-del-invoice]', view).forEach((b) => b.addEventListener('click', () => {
      const inv = invoices.find((i) => i.id === Number(b.dataset.delInvoice));
      if (inv) deleteDoc({
        url: `/api/invoices/${inv.id}`,
        question: `Delete invoice ${inv.number}? Its journal entry will be removed and this cannot be undone.`,
        success: 'Invoice deleted',
      });
    }));
  } else {
    applySearch('cm-search', 'cm-table');
    $$('[data-view-credit]', view).forEach((b) =>
      b.addEventListener('click', () => openCreditMemoView(Number(b.dataset.viewCredit))));
    $$('[data-apply-credit]', view).forEach((b) => b.addEventListener('click', () => {
      const cm = creditMemos.find((m) => m.id === Number(b.dataset.applyCredit));
      if (cm) openApplyDialog({ customerId: cm.customerId, source: `credit:${cm.id}` });
    }));
    $$('[data-del-credit]', view).forEach((b) => b.addEventListener('click', () => {
      const cm = creditMemos.find((m) => m.id === Number(b.dataset.delCredit));
      if (cm) deleteDoc({
        url: `/api/credit-memos/${cm.id}`,
        question: `Delete credit memo ${cm.number}?${cm.appliedTotal > 0 ? ' Any invoices it was applied to will reopen.' : ''}`,
        success: 'Credit memo deleted',
      });
    }));
  }
}

// ------------------------------------------- invoice / credit memo entry dialog
let saleMode = 'invoice';

function saleTaxOptionsHtml(selectedId) {
  return '<option value="">No tax</option>' + state.taxCodes
    .filter((t) => t.isActive || t.id === selectedId)
    .map((t) => `<option value="${t.id}" ${Number(selectedId) === t.id ? 'selected' : ''}>${esc(t.name)} · ${Number((t.rateBps / 100).toFixed(2))}%</option>`)
    .join('');
}

function addSaleLine(defaults = {}) {
  const tbody = $('#sale-lines');
  if (!tbody) return;
  const items = state.items.filter((it) => it.isActive);
  const tr = document.createElement('tr');
  tr.className = 'sale-line';
  tr.innerHTML = `
    <td><select class="sl-item"><option value="">— Item —</option>${items.map((it) => `<option value="${it.id}">${esc(it.name)}</option>`).join('')}</select></td>
    <td><input class="sl-desc" placeholder="Description" maxlength="500" autocomplete="off"></td>
    <td><input class="sl-qty num-input" inputmode="decimal" value="1" autocomplete="off"></td>
    <td><input class="sl-rate num-input" inputmode="decimal" placeholder="0.00" autocomplete="off"></td>
    <td><select class="sl-tax">${saleTaxOptionsHtml(null)}</select></td>
    <td class="num line-amount sl-amount">$0.00</td>
    <td><button type="button" class="icon-btn" title="Remove line">×</button></td>`;
  tbody.appendChild(tr);

  const itemSel = $('.sl-item', tr);
  const desc = $('.sl-desc', tr);
  const qty = $('.sl-qty', tr);
  const rate = $('.sl-rate', tr);
  const tax = $('.sl-tax', tr);

  const applyItem = () => {
    const it = state.items.find((x) => x.id === Number(itemSel.value));
    if (!it) return;
    desc.value = it.description || it.name;
    rate.value = centsInput(it.unitPrice);
    const tc = it.taxCodeId ? state.taxCodes.find((t) => t.id === it.taxCodeId && t.isActive) : null;
    tax.innerHTML = saleTaxOptionsHtml(tc ? tc.id : null);
    tax.value = tc ? String(tc.id) : '';
    updateSaleTotals();
  };
  itemSel.addEventListener('change', applyItem);
  [qty, rate].forEach((el) => el.addEventListener('input', updateSaleTotals));
  tax.addEventListener('change', updateSaleTotals);
  $('.icon-btn', tr).addEventListener('click', () => {
    if ($$('#sale-lines tr').length <= 1) return toast('A document needs at least one line', 'error');
    tr.remove();
    updateSaleTotals();
  });

  if (defaults.itemId) {
    itemSel.value = String(defaults.itemId);
    applyItem();
  }
}

function saleRowCalc(tr) {
  const qty = parseQty($('.sl-qty', tr).value);
  const rate = parseMoney($('.sl-rate', tr).value);
  const taxVal = $('.sl-tax', tr).value;
  const tc = taxVal ? state.taxCodes.find((t) => t.id === Number(taxVal)) : null;
  const bps = tc ? tc.rateBps : 0;
  const ok = !Number.isNaN(qty) && !Number.isNaN(rate) && rate >= 0;
  const amount = ok ? Math.round((Math.round(qty * 1000) * rate) / 1000) : 0;
  const taxAmount = ok ? Math.round((amount * bps) / 10000) : 0;
  return { ok, amount, taxAmount };
}

function updateSaleTotals() {
  const rows = $$('#sale-lines tr');
  if (!rows.length) return;
  let subtotal = 0;
  let taxTotal = 0;
  for (const tr of rows) {
    const c = saleRowCalc(tr);
    $('.sl-amount', tr).textContent = c.ok ? money(c.amount) : '—';
    if (c.ok) { subtotal += c.amount; taxTotal += c.taxAmount; }
  }
  $('#sale-subtotal').textContent = money(subtotal);
  $('#sale-tax').textContent = money(taxTotal);
  $('#sale-total').textContent = money(subtotal + taxTotal);
}

function readSaleLines() {
  const rows = $$('#sale-lines tr');
  if (!rows.length) throw new Error('Add at least one line');
  const lines = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows[i];
    const label = `Line ${i + 1}`;
    const itemId = Number($('.sl-item', tr).value);
    if (!itemId) throw new Error(`${label}: choose an item`);
    const qty = parseQty($('.sl-qty', tr).value);
    if (Number.isNaN(qty)) throw new Error(`${label}: enter a quantity greater than 0 (up to 3 decimals)`);
    const rateRaw = $('.sl-rate', tr).value.trim();
    const rate = parseMoney(rateRaw);
    if (rateRaw === '' || Number.isNaN(rate) || rate < 0) {
      throw new Error(`${label}: enter a valid non-negative rate, e.g. 150.00`);
    }
    const taxVal = $('.sl-tax', tr).value;
    lines.push({
      itemId,
      description: $('.sl-desc', tr).value.trim(),
      quantity: qty,
      unitPrice: rate,
      taxCodeId: taxVal ? Number(taxVal) : null,
    });
  }
  return lines;
}

function openSaleDialog(mode) {
  saleMode = mode;
  const isInv = mode === 'invoice';
  const activeCustomers = state.customers.filter((c) => c.isActive);
  $('#sale-dialog-title').textContent = isInv ? 'New Invoice' : 'New Credit Memo';
  $('#sale-save').textContent = isInv ? 'Save invoice' : 'Save credit memo';
  $('#sale-customer').innerHTML = activeCustomers.length
    ? '<option value="">— Select customer —</option>' + activeCustomers
      .map((c) => `<option value="${c.id}">${esc(c.name)}${c.termsName ? ` · ${esc(c.termsName)}` : ''}</option>`).join('')
    : '<option value="">No active customers — add one first</option>';
  $('#sale-customer').value = activeCustomers.length === 1 ? String(activeCustomers[0].id) : '';
  $('#sale-date').value = todayIso();
  $('#sale-due').value = '';
  $('#sale-due-wrap').style.display = isInv ? '' : 'none';
  $('#sale-memo').value = '';
  $('#sale-lines').innerHTML = '';
  addSaleLine();
  updateSaleTotals();
  $('#sale-dialog').showModal();
  setTimeout(() => {
    const cust = $('#sale-customer');
    (cust.value ? $('.sl-item', $('#sale-lines')) : cust).focus();
  }, 30);
}

function bindSaleDialog() {
  $('#sale-add-line').addEventListener('click', () => addSaleLine());
  $('#sale-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const customerId = Number($('#sale-customer').value);
    if (!customerId) return toast('Choose a customer', 'error');
    const date = $('#sale-date').value;
    if (!date) return toast('Choose a date', 'error');
    let lines;
    try { lines = readSaleLines(); } catch (err) { return toast(err.message, 'error'); }
    const payload = {
      customerId,
      date,
      memo: $('#sale-memo').value.trim(),
      lines,
    };
    if (saleMode === 'invoice' && $('#sale-due').value) payload.dueDate = $('#sale-due').value;
    const btn = $('#sale-save');
    btn.disabled = true;
    try {
      const doc = await api(saleMode === 'invoice' ? '/api/invoices' : '/api/credit-memos', {
        method: 'POST',
        body: payload,
      });
      $('#sale-dialog').close();
      state.invoicesSubtab = saleMode === 'invoice' ? 'invoices' : 'credits';
      toast(`${saleMode === 'invoice' ? 'Invoice' : 'Credit memo'} ${doc.number} saved · total ${money(doc.total)}`, 'success');
      if (state.tab === 'invoices') await showTab('invoices');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

// ----------------------------------------------------------- invoice view
async function openInvoiceView(id) {
  try {
    const inv = await api(`/api/invoices/${id}`);
    const canSettle = inv.balance > 0;
    showViewDialog(`
      <div class="view-head">
        <div>
          <h2>Invoice ${esc(inv.number)} ${docStatusBadge(inv.status)}</h2>
          <div class="view-meta">
            <span>Customer: <strong>${esc(inv.customerName)}</strong></span>
            <span>Date: ${esc(inv.date)}</span>
            <span>Due: ${esc(inv.dueDate)}</span>
          </div>
          ${inv.memo ? `<p class="muted small" style="margin-top:6px">${esc(inv.memo)}</p>` : ''}
        </div>
      </div>
      ${salesLinesTableHtml(inv.lines)}
      <div class="view-totals">
        <div class="totals">
          <div><span>Subtotal</span><strong>${money(inv.subtotal)}</strong></div>
          <div><span>Sales tax</span><strong>${money(inv.taxTotal)}</strong></div>
          <div class="grand"><span>Total</span><strong>${money(inv.total)}</strong></div>
          <div><span>Payments applied</span><strong>${money(inv.paidTotal)}</strong></div>
          <div><span>Credits applied</span><strong>${money(inv.creditTotal)}</strong></div>
          <div class="grand"><span>Balance due</span><strong>${money(inv.balance)}</strong></div>
        </div>
      </div>
      ${inv.payments.length ? `
        <div class="view-section">
          <h3>Payments applied</h3>
          <table class="table compact">
            <thead><tr><th>Payment</th><th>Date</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>
            <tbody>${inv.payments.map((p) => `
              <tr><td class="mono">${esc(p.number)}</td><td class="mono">${esc(p.date)}</td><td>${esc(p.methodLabel)}</td><td>${esc(p.reference || '—')}</td><td class="num">${money(p.amount)}</td></tr>`).join('')}</tbody>
          </table>
        </div>` : ''}
      ${inv.credits.length ? `
        <div class="view-section">
          <h3>Credits applied</h3>
          <table class="table compact">
            <thead><tr><th>Credit memo</th><th>Date</th><th class="num">Amount</th></tr></thead>
            <tbody>${inv.credits.map((c) => `
              <tr><td class="mono">${esc(c.number)}</td><td class="mono">${esc(c.date)}</td><td class="num">${money(c.amount)}</td></tr>`).join('')}</tbody>
          </table>
        </div>` : ''}
      ${journalEntryHtml(inv.journalEntry)}
      <div class="dialog-actions">
        <button type="button" class="btn ghost" data-view-close>Close</button>
        <button type="button" class="btn ghost" data-attachments="invoice:${inv.id}" data-attachments-label="Invoice ${esc(inv.number)}">Attachments</button>
        ${canSettle ? '<button type="button" class="btn" id="view-apply-btn">Apply credit / payment</button>' : ''}
        ${canSettle ? '<button type="button" class="btn primary" id="view-pay-btn">Record payment</button>' : ''}
      </div>`);
    const body = $('#view-body');
    const payBtn = $('#view-pay-btn', body);
    if (payBtn) payBtn.addEventListener('click', () => openPaymentDialog({
      customerId: inv.customerId, invoiceId: inv.id, amount: inv.balance,
    }));
    const applyBtn = $('#view-apply-btn', body);
    if (applyBtn) applyBtn.addEventListener('click', () => openApplyDialog({
      customerId: inv.customerId, invoiceId: inv.id, amount: inv.balance,
    }));
  } catch (err) {
    toast(err.message, 'error');
  }
}

// -------------------------------------------------------- credit memo view
async function openCreditMemoView(id) {
  try {
    const cm = await api(`/api/credit-memos/${id}`);
    showViewDialog(`
      <div class="view-head">
        <div>
          <h2>Credit Memo ${esc(cm.number)} ${docStatusBadge(cm.status)}</h2>
          <div class="view-meta">
            <span>Customer: <strong>${esc(cm.customerName)}</strong></span>
            <span>Date: ${esc(cm.date)}</span>
          </div>
          ${cm.memo ? `<p class="muted small" style="margin-top:6px">${esc(cm.memo)}</p>` : ''}
        </div>
      </div>
      ${salesLinesTableHtml(cm.lines)}
      <div class="view-totals">
        <div class="totals">
          <div><span>Subtotal</span><strong>${money(cm.subtotal)}</strong></div>
          <div><span>Sales tax reversed</span><strong>${money(cm.taxTotal)}</strong></div>
          <div class="grand"><span>Total credit</span><strong>${money(cm.total)}</strong></div>
          <div><span>Applied</span><strong>${money(cm.appliedTotal)}</strong></div>
          <div class="grand"><span>Available credit</span><strong>${money(cm.balance)}</strong></div>
        </div>
      </div>
      ${cm.applications.length ? `
        <div class="view-section">
          <h3>Applied to invoices</h3>
          <table class="table compact">
            <thead><tr><th>Invoice</th><th>Invoice date</th><th>Due</th><th class="num">Amount</th></tr></thead>
            <tbody>${cm.applications.map((a) => `
              <tr><td class="mono">${esc(a.number)}</td><td class="mono">${esc(a.date)}</td><td class="mono">${esc(a.dueDate)}</td><td class="num">${money(a.amount)}</td></tr>`).join('')}</tbody>
          </table>
        </div>` : ''}
      ${journalEntryHtml(cm.journalEntry)}
      <div class="dialog-actions">
        <button type="button" class="btn ghost" data-view-close>Close</button>
        <button type="button" class="btn ghost" data-attachments="credit_memo:${cm.id}" data-attachments-label="Credit memo ${esc(cm.number)}">Attachments</button>
        <button type="button" class="btn danger" id="view-delete-btn">Delete credit memo</button>
        ${cm.balance > 0 ? '<button type="button" class="btn primary" id="view-apply-btn">Apply to invoices</button>' : ''}
      </div>`);
    const body = $('#view-body');
    const applyBtn = $('#view-apply-btn', body);
    if (applyBtn) applyBtn.addEventListener('click', () => openApplyDialog({
      customerId: cm.customerId, source: `credit:${cm.id}`,
    }));
    $('#view-delete-btn', body).addEventListener('click', () => deleteDoc({
      url: `/api/credit-memos/${cm.id}`,
      question: `Delete credit memo ${cm.number}?${cm.appliedTotal > 0 ? ' Any invoices it was applied to will reopen.' : ''}`,
      success: 'Credit memo deleted',
    }));
  } catch (err) {
    toast(err.message, 'error');
  }
}

// --------------------------------------------------------------- bills tab
function billsPanelHtml(bills) {
  if (!bills.length) {
    return '<div class="empty">No bills yet. Enter a bill to track what you owe vendors.</div>';
  }
  return `
    <div class="panel-search"><input id="bill-search" class="search" placeholder="Search bills…" autocomplete="off"></div>
    <div class="report-table-wrap">
      <table class="table" id="bill-table">
        <thead>
          <tr>
            <th>Bill</th><th>Vendor</th><th>Date</th><th>Due</th>
            <th class="num">Total</th><th class="num">Paid</th><th class="num">Balance</th>
            <th>Status</th><th></th>
          </tr>
        </thead>
        <tbody>
          ${bills.map((b) => `
            <tr data-search="${esc(`${b.number} ${b.vendorName} ${b.memo} ${b.date} ${b.status}`.toLowerCase())}">
              <td class="mono">${esc(b.number)}</td>
              <td>
                <strong>${esc(b.vendorName)}</strong>
                ${b.memo ? `<div class="muted small">${esc(b.memo)}</div>` : ''}
              </td>
              <td class="mono">${esc(b.date)}</td>
              <td class="mono">${esc(b.dueDate)}</td>
              <td class="num">${money(b.total)}</td>
              <td class="num">${b.paidTotal ? money(b.paidTotal) : '<span class="muted">—</span>'}</td>
              <td class="num"><strong>${money(b.balance)}</strong></td>
              <td>${docStatusBadge(b.status)}</td>
              <td class="actions">
                <button class="btn link" data-view-bill="${b.id}">View</button>
                ${b.paidTotal === 0 ? `<button class="btn link danger" data-del-bill="${b.id}">Delete</button>` : ''}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

async function renderBills(view) {
  const [billRes] = await Promise.all([api('/api/bills'), loadTxRefs()]);
  const bills = billRes.bills;
  state.bills = bills;

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Bills</h2>
        <p class="sub">${plural(bills.length, 'bill')} · post to Accounts Payable (2000) automatically</p>
      </div>
      <div class="head-actions">
        <button class="btn primary" id="new-bill-btn">+ New bill</button>
      </div>
    </div>
    <div class="card tabbed">
      ${billsPanelHtml(bills)}
    </div>`;

  $('#new-bill-btn').addEventListener('click', () => openBillDialog());
  applySearch('bill-search', 'bill-table');
  $$('[data-view-bill]', view).forEach((b) =>
    b.addEventListener('click', () => openBillView(Number(b.dataset.viewBill))));
  $$('[data-del-bill]', view).forEach((b) => b.addEventListener('click', () => {
    const bill = bills.find((x) => x.id === Number(b.dataset.delBill));
    if (bill) deleteDoc({
      url: `/api/bills/${bill.id}`,
      question: `Delete bill ${bill.number}? Its journal entry will be removed and this cannot be undone.`,
      success: 'Bill deleted',
    });
  }));
}

// ---------------------------------------------------------------- bill entry
function billAccountOptionsHtml(selectedId) {
  const groups = [['expense', 'Expenses'], ['asset', 'Assets (non-receivable)']];
  return '<option value="">— Account —</option>' + groups.map(([type, label]) => {
    const list = state.accounts.filter((a) => a.isActive && a.type === type
      && (type !== 'asset' || a.subtype !== 'ar'));
    if (!list.length) return '';
    return `<optgroup label="${label}">${list.map((a) =>
      `<option value="${a.id}" ${Number(selectedId) === a.id ? 'selected' : ''}>${esc(a.number)} · ${esc(a.name)}</option>`).join('')}</optgroup>`;
  }).join('');
}

function addBillLine(defaults = {}) {
  const tbody = $('#bill-lines');
  if (!tbody) return;
  const items = state.items.filter((it) => it.isActive);
  const tr = document.createElement('tr');
  tr.className = 'bill-line';
  tr.innerHTML = `
    <td><select class="bl-item"><option value="">— None —</option>${items.map((it) => `<option value="${it.id}">${esc(it.name)}</option>`).join('')}</select></td>
    <td><select class="bl-account">${billAccountOptionsHtml(null)}</select></td>
    <td><input class="bl-desc" placeholder="Description" maxlength="500" autocomplete="off"></td>
    <td><input class="bl-qty num-input" inputmode="decimal" value="1" autocomplete="off"></td>
    <td><input class="bl-cost num-input" inputmode="decimal" placeholder="0.00" autocomplete="off"></td>
    <td class="num line-amount bl-amount">$0.00</td>
    <td><button type="button" class="icon-btn" title="Remove line">×</button></td>`;
  tbody.appendChild(tr);

  const itemSel = $('.bl-item', tr);
  const accountSel = $('.bl-account', tr);
  const desc = $('.bl-desc', tr);
  const qty = $('.bl-qty', tr);
  const cost = $('.bl-cost', tr);

  itemSel.addEventListener('change', () => {
    const it = state.items.find((x) => x.id === Number(itemSel.value));
    if (!it) return;
    if (it.expenseAccountId) accountSel.value = String(it.expenseAccountId);
    desc.value = it.description || it.name;
    cost.value = centsInput(it.cost);
    updateBillTotals();
  });
  [qty, cost].forEach((el) => el.addEventListener('input', updateBillTotals));
  $('.icon-btn', tr).addEventListener('click', () => {
    if ($$('#bill-lines tr').length <= 1) return toast('A bill needs at least one line', 'error');
    tr.remove();
    updateBillTotals();
  });

  if (defaults.itemId) {
    itemSel.value = String(defaults.itemId);
    itemSel.dispatchEvent(new Event('change'));
  }
}

function billRowCalc(tr) {
  const qty = parseQty($('.bl-qty', tr).value);
  const costRaw = $('.bl-cost', tr).value.trim();
  const cost = parseMoney(costRaw);
  const ok = !Number.isNaN(qty) && costRaw !== '' && !Number.isNaN(cost) && cost >= 0;
  const amount = ok ? Math.round((Math.round(qty * 1000) * cost) / 1000) : 0;
  return { ok, amount };
}

function updateBillTotals() {
  const rows = $$('#bill-lines tr');
  if (!rows.length) return;
  let total = 0;
  for (const tr of rows) {
    const c = billRowCalc(tr);
    $('.bl-amount', tr).textContent = c.ok ? money(c.amount) : '—';
    if (c.ok) total += c.amount;
  }
  $('#bill-total').textContent = money(total);
}

function readBillLines() {
  const rows = $$('#bill-lines tr');
  if (!rows.length) throw new Error('Add at least one line');
  const lines = [];
  for (let i = 0; i < rows.length; i++) {
    const tr = rows[i];
    const label = `Line ${i + 1}`;
    const accountId = Number($('.bl-account', tr).value);
    if (!accountId) throw new Error(`${label}: choose an expense account`);
    const qty = parseQty($('.bl-qty', tr).value);
    if (Number.isNaN(qty)) throw new Error(`${label}: enter a quantity greater than 0 (up to 3 decimals)`);
    const costRaw = $('.bl-cost', tr).value.trim();
    const cost = parseMoney(costRaw);
    if (costRaw === '' || Number.isNaN(cost) || cost < 0) {
      throw new Error(`${label}: enter a valid non-negative unit cost, e.g. 250.00`);
    }
    const itemVal = $('.bl-item', tr).value;
    lines.push({
      itemId: itemVal ? Number(itemVal) : null,
      accountId,
      description: $('.bl-desc', tr).value.trim(),
      quantity: qty,
      unitCost: cost,
    });
  }
  return lines;
}

function openBillDialog() {
  const activeVendors = state.vendors.filter((v) => v.isActive);
  $('#bill-vendor').innerHTML = activeVendors.length
    ? '<option value="">— Select vendor —</option>' + activeVendors
      .map((v) => `<option value="${v.id}">${esc(v.name)}${v.termsName ? ` · ${esc(v.termsName)}` : ''}</option>`).join('')
    : '<option value="">No active vendors — add one first</option>';
  $('#bill-vendor').value = activeVendors.length === 1 ? String(activeVendors[0].id) : '';
  $('#bill-date').value = todayIso();
  $('#bill-due').value = '';
  $('#bill-memo').value = '';
  $('#bill-lines').innerHTML = '';
  addBillLine();
  updateBillTotals();
  $('#bill-dialog').showModal();
  setTimeout(() => {
    const vend = $('#bill-vendor');
    (vend.value ? $('.bl-account', $('#bill-lines')) : vend).focus();
  }, 30);
}

function bindBillDialog() {
  $('#bill-add-line').addEventListener('click', () => addBillLine());
  $('#bill-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const vendorId = Number($('#bill-vendor').value);
    if (!vendorId) return toast('Choose a vendor', 'error');
    const date = $('#bill-date').value;
    if (!date) return toast('Choose a date', 'error');
    let lines;
    try { lines = readBillLines(); } catch (err) { return toast(err.message, 'error'); }
    const payload = { vendorId, date, memo: $('#bill-memo').value.trim(), lines };
    if ($('#bill-due').value) payload.dueDate = $('#bill-due').value;
    const btn = $('#bill-save');
    btn.disabled = true;
    try {
      const bill = await api('/api/bills', { method: 'POST', body: payload });
      $('#bill-dialog').close();
      toast(`Bill ${bill.number} saved · total ${money(bill.total)}`, 'success');
      if (state.tab === 'bills') await showTab('bills');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

async function openBillView(id) {
  try {
    const bill = await api(`/api/bills/${id}`);
    showViewDialog(`
      <div class="view-head">
        <div>
          <h2>Bill ${esc(bill.number)} ${docStatusBadge(bill.status)}</h2>
          <div class="view-meta">
            <span>Vendor: <strong>${esc(bill.vendorName)}</strong></span>
            <span>Date: ${esc(bill.date)}</span>
            <span>Due: ${esc(bill.dueDate)}</span>
          </div>
          ${bill.memo ? `<p class="muted small" style="margin-top:6px">${esc(bill.memo)}</p>` : ''}
        </div>
      </div>
      <div class="view-section">
        <h3>Expense lines</h3>
        <table class="table compact">
          <thead><tr><th>Account / Description</th><th class="num">Qty</th><th class="num">Unit cost</th><th class="num">Amount</th></tr></thead>
          <tbody>
            ${bill.lines.map((l) => `
              <tr>
                <td>
                  <strong><span class="mono">${esc(l.accountNumber)}</span> · ${esc(l.accountName)}</strong>
                  <div class="muted small">${l.itemName ? `${esc(l.itemName)} — ` : ''}${esc(l.description || '')}</div>
                </td>
                <td class="num">${Number(l.quantity)}</td>
                <td class="num">${money(l.unitCost)}</td>
                <td class="num">${money(l.amount)}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div class="view-totals">
        <div class="totals">
          <div class="grand"><span>Total</span><strong>${money(bill.total)}</strong></div>
          <div><span>Paid</span><strong>${money(bill.paidTotal)}</strong></div>
          <div class="grand"><span>Balance due</span><strong>${money(bill.balance)}</strong></div>
        </div>
      </div>
      ${bill.payments.length ? `
        <div class="view-section">
          <h3>Payments applied</h3>
          <table class="table compact">
            <thead><tr><th>Bill payment</th><th>Date</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>
            <tbody>${bill.payments.map((p) => `
              <tr><td class="mono">${esc(p.number)}</td><td class="mono">${esc(p.date)}</td><td>${esc(p.methodLabel)}</td><td>${esc(p.reference || '—')}</td><td class="num">${money(p.amount)}</td></tr>`).join('')}</tbody>
          </table>
        </div>` : ''}
      ${journalEntryHtml(bill.journalEntry)}
      <div class="dialog-actions">
        <button type="button" class="btn ghost" data-view-close>Close</button>
        <button type="button" class="btn ghost" data-attachments="bill:${bill.id}" data-attachments-label="Bill ${esc(bill.number)}">Attachments</button>
        ${bill.paidTotal === 0 ? '<button type="button" class="btn danger" id="view-delete-btn">Delete bill</button>' : ''}
        ${bill.balance > 0 ? '<button type="button" class="btn primary" id="view-pay-btn">Pay bill</button>' : ''}
      </div>`);
    const body = $('#view-body');
    const payBtn = $('#view-pay-btn', body);
    if (payBtn) payBtn.addEventListener('click', () => openBillPaymentDialog({
      vendorId: bill.vendorId, billId: bill.id, amount: bill.balance,
    }));
    const delBtn = $('#view-delete-btn', body);
    if (delBtn) delBtn.addEventListener('click', () => deleteDoc({
      url: `/api/bills/${bill.id}`,
      question: `Delete bill ${bill.number}? Its journal entry will be removed and this cannot be undone.`,
      success: 'Bill deleted',
    }));
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ------------------------------------------------------------- payments tab
function customerPaymentsPanelHtml(payments) {
  if (!payments.length) {
    return '<div class="empty">No customer payments yet. Receive a payment to record money coming in.</div>';
  }
  return `
    <div class="panel-search"><input id="cpay-search" class="search" placeholder="Search customer payments…" autocomplete="off"></div>
    <div class="report-table-wrap">
      <table class="table" id="cpay-table">
        <thead>
          <tr>
            <th>Payment</th><th>Customer</th><th>Date</th><th>Method</th><th>Reference</th>
            <th>Deposit to</th><th class="num">Amount</th><th class="num">Unapplied</th><th></th>
          </tr>
        </thead>
        <tbody>
          ${payments.map((p) => `
            <tr data-search="${esc(`${p.number} ${p.customerName} ${p.methodLabel} ${p.reference} ${p.date}`.toLowerCase())}">
              <td class="mono">${esc(p.number)}</td>
              <td><strong>${esc(p.customerName)}</strong></td>
              <td class="mono">${esc(p.date)}</td>
              <td>${esc(p.methodLabel)}</td>
              <td>${p.reference ? esc(p.reference) : '<span class="muted">—</span>'}</td>
              <td><span class="mono">${esc(p.accountNumber)}</span> · ${esc(p.accountName)}</td>
              <td class="num">${money(p.amount)}</td>
              <td class="num">${p.unapplied > 0
                ? `<span class="badge amber">${money(p.unapplied)}</span>`
                : '<span class="muted">—</span>'}</td>
              <td class="actions">
                <button class="btn link" data-view-payment="${p.id}">View</button>
                ${p.unapplied > 0 ? `<button class="btn link" data-apply-payment="${p.id}">Apply</button>` : ''}
                <button class="btn link danger" data-del-payment="${p.id}">Delete</button>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

function billPaymentsPanelHtml(payments) {
  if (!payments.length) {
    return '<div class="empty">No bill payments yet. Pay vendor bills to record money going out.</div>';
  }
  return `
    <div class="panel-search"><input id="bpay-search" class="search" placeholder="Search bill payments…" autocomplete="off"></div>
    <div class="report-table-wrap">
      <table class="table" id="bpay-table">
        <thead>
          <tr>
            <th>Payment</th><th>Vendor</th><th>Date</th><th>Method</th><th>Reference</th>
            <th>Paid from</th><th class="num">Amount</th><th></th>
          </tr>
        </thead>
        <tbody>
          ${payments.map((p) => `
            <tr data-search="${esc(`${p.number} ${p.vendorName} ${p.methodLabel} ${p.reference} ${p.date}`.toLowerCase())}">
              <td class="mono">${esc(p.number)}</td>
              <td><strong>${esc(p.vendorName)}</strong></td>
              <td class="mono">${esc(p.date)}</td>
              <td>${esc(p.methodLabel)}</td>
              <td>${p.reference ? esc(p.reference) : '<span class="muted">—</span>'}</td>
              <td><span class="mono">${esc(p.accountNumber)}</span> · ${esc(p.accountName)}</td>
              <td class="num">${money(p.amount)}</td>
              <td class="actions">
                <button class="btn link" data-view-billpayment="${p.id}">View</button>
                <button class="btn link danger" data-del-billpayment="${p.id}">Delete</button>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

async function renderPayments(view) {
  const [payRes, bpayRes] = await Promise.all([
    api('/api/payments'),
    api('/api/bill-payments'),
    loadTxRefs(),
  ]);
  const payments = payRes.payments;
  const billPayments = bpayRes.billPayments;
  state.payments = payments;
  state.billPayments = billPayments;
  const subtab = state.paymentsSubtab || 'customer';

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Payments</h2>
        <p class="sub">Customer receipts and vendor bill payments · post to bank and A/R or A/P automatically</p>
      </div>
      <div class="head-actions">
        <button class="btn" id="new-bill-payment-btn">+ Pay bills</button>
        <button class="btn primary" id="new-payment-btn">+ Receive payment</button>
      </div>
    </div>
    <div class="card tabbed">
      <div class="subtabs" id="pay-subtabs">
        <button data-subtab="customer" class="${subtab === 'customer' ? 'active' : ''}">Customer payments <span class="count">(${payments.length})</span></button>
        <button data-subtab="bills" class="${subtab === 'bills' ? 'active' : ''}">Bill payments <span class="count">(${billPayments.length})</span></button>
      </div>
      ${subtab === 'customer' ? customerPaymentsPanelHtml(payments) : billPaymentsPanelHtml(billPayments)}
    </div>`;

  $('#new-payment-btn').addEventListener('click', () => openPaymentDialog());
  $('#new-bill-payment-btn').addEventListener('click', () => openBillPaymentDialog());
  $$('#pay-subtabs button', view).forEach((b) => b.addEventListener('click', async () => {
    state.paymentsSubtab = b.dataset.subtab;
    await renderPayments(view);
  }));

  if (subtab === 'customer') {
    applySearch('cpay-search', 'cpay-table');
    $$('[data-view-payment]', view).forEach((b) =>
      b.addEventListener('click', () => openPaymentView(Number(b.dataset.viewPayment))));
    $$('[data-apply-payment]', view).forEach((b) => b.addEventListener('click', () => {
      const p = payments.find((x) => x.id === Number(b.dataset.applyPayment));
      if (p) openApplyDialog({ customerId: p.customerId, source: `payment:${p.id}` });
    }));
    $$('[data-del-payment]', view).forEach((b) => b.addEventListener('click', () => {
      const p = payments.find((x) => x.id === Number(b.dataset.delPayment));
      if (p) deleteDoc({
        url: `/api/payments/${p.id}`,
        question: `Delete payment ${p.number}?${p.applied > 0 ? ' Any invoices it paid will reopen.' : ''}`,
        success: 'Payment deleted',
      });
    }));
  } else {
    applySearch('bpay-search', 'bpay-table');
    $$('[data-view-billpayment]', view).forEach((b) =>
      b.addEventListener('click', () => openBillPaymentView(Number(b.dataset.viewBillpayment))));
    $$('[data-del-billpayment]', view).forEach((b) => b.addEventListener('click', () => {
      const p = billPayments.find((x) => x.id === Number(b.dataset.delBillpayment));
      if (p) deleteDoc({
        url: `/api/bill-payments/${p.id}`,
        question: `Delete bill payment ${p.number}? Any bills it paid will reopen.`,
        success: 'Bill payment deleted',
      });
    }));
  }
}

async function openPaymentView(id) {
  try {
    const p = await api(`/api/payments/${id}`);
    const status = p.unapplied > 0
      ? `<span class="badge amber">${money(p.unapplied)} unapplied</span>`
      : '<span class="badge green">Fully applied</span>';
    showViewDialog(`
      <div class="view-head">
        <div>
          <h2>Payment ${esc(p.number)} ${status}</h2>
          <div class="view-meta"><span>Customer: <strong>${esc(p.customerName)}</strong></span></div>
        </div>
      </div>
      <div class="detail-grid">
        <div class="kv"><span>Date</span><strong class="mono">${esc(p.date)}</strong></div>
        <div class="kv"><span>Method</span><strong>${esc(p.methodLabel)}</strong></div>
        <div class="kv"><span>Reference</span><strong>${esc(p.reference || '—')}</strong></div>
        <div class="kv"><span>Deposit to</span><strong><span class="mono">${esc(p.accountNumber)}</span> · ${esc(p.accountName)}</strong></div>
      </div>
      <div class="view-totals">
        <div class="totals">
          <div class="grand"><span>Amount received</span><strong>${money(p.amount)}</strong></div>
          <div><span>Applied to invoices</span><strong>${money(p.applied)}</strong></div>
          <div class="grand"><span>Unapplied credit</span><strong>${money(p.unapplied)}</strong></div>
        </div>
      </div>
      ${p.applications.length ? `
        <div class="view-section">
          <h3>Applied to invoices</h3>
          <table class="table compact">
            <thead><tr><th>Invoice</th><th>Invoice date</th><th>Due</th><th class="num">Amount</th></tr></thead>
            <tbody>${p.applications.map((a) => `
              <tr><td class="mono">${esc(a.number)}</td><td class="mono">${esc(a.date)}</td><td class="mono">${esc(a.dueDate)}</td><td class="num">${money(a.amount)}</td></tr>`).join('')}</tbody>
          </table>
        </div>` : ''}
      ${journalEntryHtml(p.journalEntry)}
      <div class="dialog-actions">
        <button type="button" class="btn ghost" data-view-close>Close</button>
        <button type="button" class="btn ghost" data-attachments="payment:${p.id}" data-attachments-label="Payment ${esc(p.number)}">Attachments</button>
        <button type="button" class="btn danger" id="view-delete-btn">Delete payment</button>
        ${p.unapplied > 0 ? '<button type="button" class="btn primary" id="view-apply-btn">Apply to invoices</button>' : ''}
      </div>`);
    const body = $('#view-body');
    const applyBtn = $('#view-apply-btn', body);
    if (applyBtn) applyBtn.addEventListener('click', () => openApplyDialog({
      customerId: p.customerId, source: `payment:${p.id}`,
    }));
    $('#view-delete-btn', body).addEventListener('click', () => deleteDoc({
      url: `/api/payments/${p.id}`,
      question: `Delete payment ${p.number}?${p.applied > 0 ? ' Any invoices it paid will reopen.' : ''}`,
      success: 'Payment deleted',
    }));
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function openBillPaymentView(id) {
  try {
    const p = await api(`/api/bill-payments/${id}`);
    showViewDialog(`
      <div class="view-head">
        <div>
          <h2>Bill Payment ${esc(p.number)} <span class="badge green">Paid</span></h2>
          <div class="view-meta"><span>Vendor: <strong>${esc(p.vendorName)}</strong></span></div>
        </div>
      </div>
      <div class="detail-grid">
        <div class="kv"><span>Date</span><strong class="mono">${esc(p.date)}</strong></div>
        <div class="kv"><span>Method</span><strong>${esc(p.methodLabel)}</strong></div>
        <div class="kv"><span>Reference</span><strong>${esc(p.reference || '—')}</strong></div>
        <div class="kv"><span>Paid from</span><strong><span class="mono">${esc(p.accountNumber)}</span> · ${esc(p.accountName)}</strong></div>
      </div>
      <div class="view-totals">
        <div class="totals">
          <div class="grand"><span>Amount paid</span><strong>${money(p.amount)}</strong></div>
        </div>
      </div>
      <div class="view-section">
        <h3>Bills paid</h3>
        <table class="table compact">
          <thead><tr><th>Bill</th><th>Bill date</th><th>Due</th><th class="num">Amount</th></tr></thead>
          <tbody>${p.applications.map((a) => `
            <tr><td class="mono">${esc(a.number)}</td><td class="mono">${esc(a.date)}</td><td class="mono">${esc(a.dueDate)}</td><td class="num">${money(a.amount)}</td></tr>`).join('')}</tbody>
        </table>
      </div>
      ${journalEntryHtml(p.journalEntry)}
      <div class="dialog-actions">
        <button type="button" class="btn ghost" data-view-close>Close</button>
        <button type="button" class="btn ghost" data-attachments="bill_payment:${p.id}" data-attachments-label="Bill payment ${esc(p.number)}">Attachments</button>
        <button type="button" class="btn danger" id="view-delete-btn">Delete bill payment</button>
      </div>`);
    const body = $('#view-body');
    $('#view-delete-btn', body).addEventListener('click', () => deleteDoc({
      url: `/api/bill-payments/${p.id}`,
      question: `Delete bill payment ${p.number}? Any bills it paid will reopen.`,
      success: 'Bill payment deleted',
    }));
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ------------------------------------------------------ allocation helpers
function distributeAlloc(containerSel, available) {
  const container = $(containerSel);
  if (!container) return;
  let left = Math.max(0, Number(available) || 0);
  $$('.alloc-row', container).forEach((row) => {
    const bal = Number(row.dataset.balance);
    const amt = Math.min(left, bal);
    $('.alloc-amount', row).value = amt > 0 ? centsInput(amt) : '';
    left -= amt;
  });
}

function readAllocInputs(containerSel, idAttr, key, noun = 'invoice') {
  const items = [];
  let error = null;
  $$(`${containerSel} .alloc-row`).forEach((row) => {
    const raw = $('.alloc-amount', row).value.trim();
    if (raw === '') return;
    const label = row.dataset.label || noun;
    const amt = parseMoney(raw);
    if (Number.isNaN(amt) || amt <= 0) {
      error = error || `${label}: enter a positive amount, e.g. 125.00`;
      return;
    }
    const bal = Number(row.dataset.balance);
    if (amt > bal) {
      error = error || `${label}: amount exceeds its open balance of ${money(bal)}`;
      return;
    }
    items.push({ [key]: Number(row.getAttribute(idAttr)), amount: amt });
  });
  return { items, error };
}

// ------------------------------------------------ customer payment dialog
let payAllocSeq = 0;

function updatePaymentSummary() {
  const badge = $('#pay-alloc-summary');
  if (!badge) return;
  const amountRaw = $('#pay-amount').value.trim();
  const amount = parseMoney(amountRaw);
  let applied = 0;
  let invalid = Number.isNaN(amount) || amount < 0 || amountRaw === '';
  $$('#pay-invoices .alloc-row').forEach((row) => {
    const raw = $('.alloc-amount', row).value.trim();
    if (raw === '') return;
    const v = parseMoney(raw);
    if (Number.isNaN(v) || v <= 0 || v > Number(row.dataset.balance)) { invalid = true; return; }
    applied += v;
  });
  if (invalid) {
    badge.className = 'badge red';
    badge.textContent = 'Check the entered amounts';
    return;
  }
  if (amount <= 0) {
    if (applied > 0) {
      badge.className = 'badge amber';
      badge.textContent = `Applied ${money(applied)} — enter the amount received`;
    } else {
      badge.className = 'badge grey';
      badge.textContent = 'No invoices applied';
    }
    return;
  }
  if (applied > amount) {
    badge.className = 'badge red';
    badge.textContent = `Applied ${money(applied)} exceeds the payment of ${money(amount)}`;
    return;
  }
  if (applied === 0) {
    badge.className = 'badge grey';
    badge.textContent = `${money(amount)} will be saved as unapplied credit`;
    return;
  }
  const left = amount - applied;
  badge.className = 'badge green';
  badge.textContent = left > 0
    ? `Applied ${money(applied)} · ${money(left)} left as unapplied credit`
    : `Applied ${money(applied)} in full`;
}

async function renderPaymentAllocations(prefill = null) {
  const seq = ++payAllocSeq;
  const box = $('#pay-invoices');
  const customerId = Number($('#pay-customer').value);
  if (!customerId) {
    box.innerHTML = '<div class="empty">Choose a customer to see their open invoices.</div>';
    updatePaymentSummary();
    return;
  }
  box.innerHTML = '<div class="empty">Loading open invoices…</div>';
  try {
    const { invoices } = await api(`/api/invoices?customerId=${customerId}`);
    if (seq !== payAllocSeq) return;
    const open = invoices
      .filter((i) => i.balance > 0)
      .sort((a, b) => a.date.localeCompare(b.date) || a.invoiceNo - b.invoiceNo);
    if (!open.length) {
      box.innerHTML = '<div class="empty">No open invoices for this customer — the payment will be saved as unapplied credit.</div>';
      updatePaymentSummary();
      return;
    }
    box.innerHTML = open.map((i) => `
      <div class="alloc-row" data-invoice-id="${i.id}" data-balance="${i.balance}" data-label="${esc(i.number)}">
        <div>
          <div class="alloc-title mono">${esc(i.number)}</div>
          <div class="alloc-meta">Dated ${esc(i.date)} · due ${esc(i.dueDate)}</div>
        </div>
        <div class="alloc-balance">Balance ${money(i.balance)}</div>
        <input class="alloc-amount" inputmode="decimal" placeholder="0.00" aria-label="Amount to apply to ${esc(i.number)}" autocomplete="off">
      </div>`).join('');
    $$('.alloc-amount', box).forEach((inp) => inp.addEventListener('input', updatePaymentSummary));
    if (prefill && prefill.invoiceId) {
      const row = $(`.alloc-row[data-invoice-id="${prefill.invoiceId}"]`, box);
      if (row) {
        const bal = Number(row.dataset.balance);
        const want = Math.min(Number(prefill.amount) || bal, bal);
        $('.alloc-amount', row).value = centsInput(want);
      }
    }
    updatePaymentSummary();
  } catch (err) {
    if (seq !== payAllocSeq) return;
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    updatePaymentSummary();
  }
}

async function openPaymentDialog(prefill = {}) {
  const activeCustomers = state.customers.filter((c) => c.isActive || c.id === prefill.customerId);
  $('#pay-customer').innerHTML = activeCustomers.length
    ? '<option value="">— Select customer —</option>' + activeCustomers
      .map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')
    : '<option value="">No active customers — add one first</option>';
  $('#pay-customer').value = prefill.customerId
    ? String(prefill.customerId)
    : (activeCustomers.length === 1 ? String(activeCustomers[0].id) : '');
  $('#pay-date').value = todayIso();
  $('#pay-method').innerHTML = paymentMethodOptionsHtml();
  $('#pay-method').value = 'check';
  $('#pay-reference').value = '';
  const def = state.accounts.find((a) => a.number === '1000' && a.isActive && a.type === 'asset'
    && CASH_SUBTYPES.includes(a.subtype));
  $('#pay-account').innerHTML = cashAccountOptionsHtml(def ? def.id : null);
  $('#pay-amount').value = prefill.amount ? centsInput(prefill.amount) : '';
  $('#pay-invoices').innerHTML = '';
  updatePaymentSummary();
  $('#payment-dialog').showModal();
  await renderPaymentAllocations(prefill);
  setTimeout(() => ($('#pay-customer').value ? $('#pay-amount') : $('#pay-customer')).focus(), 30);
}

// ---------------------------------------------------- bill payment dialog
let billAllocSeq = 0;

function updateBillPaymentSummary() {
  const badge = $('#bpay-alloc-summary');
  if (!badge) return;
  let total = 0;
  let invalid = false;
  $$('#bpay-bills .alloc-row').forEach((row) => {
    const raw = $('.alloc-amount', row).value.trim();
    if (raw === '') return;
    const v = parseMoney(raw);
    if (Number.isNaN(v) || v <= 0 || v > Number(row.dataset.balance)) { invalid = true; return; }
    total += v;
  });
  if (invalid) { badge.className = 'badge red'; badge.textContent = 'Check the entered amounts'; return; }
  if (total === 0) { badge.className = 'badge grey'; badge.textContent = 'Enter amounts to pay'; return; }
  badge.className = 'badge green';
  badge.textContent = `Payment total ${money(total)}`;
}

async function renderBillPaymentBills(prefill = null) {
  const seq = ++billAllocSeq;
  const box = $('#bpay-bills');
  const vendorId = Number($('#bpay-vendor').value);
  if (!vendorId) {
    box.innerHTML = '<div class="empty">Choose a vendor to see their open bills.</div>';
    updateBillPaymentSummary();
    return;
  }
  box.innerHTML = '<div class="empty">Loading open bills…</div>';
  try {
    const { bills } = await api(`/api/bills?vendorId=${vendorId}`);
    if (seq !== billAllocSeq) return;
    const open = bills
      .filter((b) => b.balance > 0)
      .sort((a, b) => a.date.localeCompare(b.date) || a.billNo - b.billNo);
    if (!open.length) {
      box.innerHTML = '<div class="empty">No open bills for this vendor. Create a bill first.</div>';
      updateBillPaymentSummary();
      return;
    }
    box.innerHTML = open.map((b) => `
      <div class="alloc-row" data-bill-id="${b.id}" data-balance="${b.balance}" data-label="${esc(b.number)}">
        <div>
          <div class="alloc-title mono">${esc(b.number)}</div>
          <div class="alloc-meta">Dated ${esc(b.date)} · due ${esc(b.dueDate)}${b.memo ? ` · ${esc(b.memo)}` : ''}</div>
        </div>
        <div class="alloc-balance">Balance ${money(b.balance)}</div>
        <input class="alloc-amount" inputmode="decimal" placeholder="0.00" aria-label="Amount to pay on ${esc(b.number)}" autocomplete="off">
      </div>`).join('');
    $$('.alloc-amount', box).forEach((inp) => inp.addEventListener('input', updateBillPaymentSummary));
    if (prefill && prefill.billId) {
      const row = $(`.alloc-row[data-bill-id="${prefill.billId}"]`, box);
      if (row) {
        const bal = Number(row.dataset.balance);
        const want = Math.min(Number(prefill.amount) || bal, bal);
        $('.alloc-amount', row).value = centsInput(want);
      }
    }
    updateBillPaymentSummary();
  } catch (err) {
    if (seq !== billAllocSeq) return;
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    updateBillPaymentSummary();
  }
}

async function openBillPaymentDialog(prefill = {}) {
  const activeVendors = state.vendors.filter((v) => v.isActive || v.id === prefill.vendorId);
  $('#bpay-vendor').innerHTML = activeVendors.length
    ? '<option value="">— Select vendor —</option>' + activeVendors
      .map((v) => `<option value="${v.id}">${esc(v.name)}</option>`).join('')
    : '<option value="">No active vendors — add one first</option>';
  $('#bpay-vendor').value = prefill.vendorId
    ? String(prefill.vendorId)
    : (activeVendors.length === 1 ? String(activeVendors[0].id) : '');
  $('#bpay-date').value = todayIso();
  $('#bpay-method').innerHTML = paymentMethodOptionsHtml();
  $('#bpay-method').value = 'check';
  $('#bpay-reference').value = '';
  const def = state.accounts.find((a) => a.number === '1000' && a.isActive && a.type === 'asset'
    && CASH_SUBTYPES.includes(a.subtype));
  $('#bpay-account').innerHTML = cashAccountOptionsHtml(def ? def.id : null);
  $('#bpay-bills').innerHTML = '';
  updateBillPaymentSummary();
  $('#bill-payment-dialog').showModal();
  await renderBillPaymentBills(prefill);
  setTimeout(() => ($('#bpay-vendor').value ? $('#bpay-reference') : $('#bpay-vendor')).focus(), 30);
}

// --------------------------------------------------- apply credit dialog
let applyState = null;
let applySeq = 0;

function updateApplySummary() {
  const badge = $('#apply-summary');
  if (!badge || !applyState) return;
  let total = 0;
  let invalid = false;
  $$('#apply-invoices .alloc-row').forEach((row) => {
    const raw = $('.alloc-amount', row).value.trim();
    if (raw === '') return;
    const v = parseMoney(raw);
    if (Number.isNaN(v) || v <= 0 || v > Number(row.dataset.balance)) { invalid = true; return; }
    total += v;
  });
  if (invalid) { badge.className = 'badge red'; badge.textContent = 'Check the entered amounts'; return; }
  if (total === 0) {
    badge.className = 'badge grey';
    badge.textContent = `Available ${money(applyState.available)}`;
    return;
  }
  if (total > applyState.available) {
    badge.className = 'badge red';
    badge.textContent = `Exceeds available by ${money(total - applyState.available)}`;
    return;
  }
  badge.className = 'badge green';
  badge.textContent = `Applying ${money(total)} of ${money(applyState.available)}`;
}

async function refreshApplyDialog() {
  if (!applyState) return;
  const seq = ++applySeq;
  const val = $('#apply-source').value;
  if (!val) return;
  const sep = val.indexOf(':');
  const kind = val.slice(0, sep);
  const id = Number(val.slice(sep + 1));
  const box = $('#apply-invoices');
  try {
    let available;
    let sourceLabel;
    if (kind === 'credit') {
      const memo = await api(`/api/credit-memos/${id}`);
      if (seq !== applySeq || !applyState) return;
      available = memo.balance;
      sourceLabel = `credit memo ${memo.number}`;
    } else {
      const pay = await api(`/api/payments/${id}`);
      if (seq !== applySeq || !applyState) return;
      available = pay.unapplied;
      sourceLabel = `payment ${pay.number}`;
    }
    applyState.kind = kind;
    applyState.id = id;
    applyState.available = available;
    $('#apply-dialog-sub').textContent = `Apply the remaining ${sourceLabel} (${money(available)}) to open invoices. Any unused amount stays available.`;
    const { invoices } = await api(`/api/invoices?customerId=${applyState.customerId}`);
    if (seq !== applySeq) return;
    const open = invoices
      .filter((i) => i.balance > 0)
      .sort((a, b) => a.date.localeCompare(b.date) || a.invoiceNo - b.invoiceNo);
    if (!open.length) {
      box.innerHTML = '<div class="empty">This customer has no open invoices. Create an invoice first, then apply the credit.</div>';
      updateApplySummary();
      return;
    }
    box.innerHTML = open.map((i) => `
      <div class="alloc-row" data-invoice-id="${i.id}" data-balance="${i.balance}" data-label="${esc(i.number)}">
        <div>
          <div class="alloc-title mono">${esc(i.number)}</div>
          <div class="alloc-meta">Dated ${esc(i.date)} · due ${esc(i.dueDate)} · total ${money(i.total)}</div>
        </div>
        <div class="alloc-balance">Balance ${money(i.balance)}</div>
        <input class="alloc-amount" inputmode="decimal" placeholder="0.00" aria-label="Amount to apply to ${esc(i.number)}" autocomplete="off">
      </div>`).join('');
    $$('.alloc-amount', box).forEach((inp) => inp.addEventListener('input', updateApplySummary));
    if (applyState.prefInvoiceId) {
      const row = $(`.alloc-row[data-invoice-id="${applyState.prefInvoiceId}"]`, box);
      if (row) {
        const bal = Number(row.dataset.balance);
        const want = Math.min(available, Number(applyState.prefAmount) || bal, bal);
        $('.alloc-amount', row).value = want > 0 ? centsInput(want) : '';
      }
    }
    updateApplySummary();
  } catch (err) {
    if (seq !== applySeq) return;
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    updateApplySummary();
  }
}

async function openApplyDialog(opts = {}) {
  try {
    const customerId = Number(opts.customerId);
    if (!customerId) return toast('Choose a customer', 'error');
    const [cms, pays] = await Promise.all([api('/api/credit-memos'), api('/api/payments')]);
    const credits = cms.creditMemos.filter((m) => m.customerId === customerId && m.balance > 0);
    const receipts = pays.payments.filter((p) => p.customerId === customerId && p.unapplied > 0);
    if (!credits.length && !receipts.length) {
      return toast('This customer has no open credit memos or unapplied payments', 'info');
    }
    const options = [
      ...credits.map((m) => `<option value="credit:${m.id}">Credit memo ${esc(m.number)} · available ${money(m.balance)}</option>`),
      ...receipts.map((p) => `<option value="payment:${p.id}">Payment ${esc(p.number)} · unapplied ${money(p.unapplied)}</option>`),
    ];
    const sel = $('#apply-source');
    sel.innerHTML = options.join('');
    $('#apply-source-wrap').style.display = options.length > 1 ? '' : 'none';
    if (opts.source && $(`option[value="${opts.source}"]`, sel)) sel.value = opts.source;
    applyState = {
      customerId,
      kind: null,
      id: null,
      available: 0,
      prefInvoiceId: opts.invoiceId || null,
      prefAmount: opts.amount || null,
    };
    $('#apply-invoices').innerHTML = '';
    const badge = $('#apply-summary');
    badge.className = 'badge grey';
    badge.textContent = 'Loading…';
    const dlg = $('#apply-dialog');
    if (!dlg.open) dlg.showModal();
    await refreshApplyDialog();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ------------------------------------------------- bind SP3 dialog events
function bindTxDialogs() {
  bindSaleDialog();
  bindBillDialog();

  // customer payment dialog
  $('#pay-customer').addEventListener('change', () => renderPaymentAllocations());
  $('#pay-amount').addEventListener('input', updatePaymentSummary);
  $('#pay-auto').addEventListener('click', () => {
    const amount = parseMoney($('#pay-amount').value);
    if (Number.isNaN(amount) || amount <= 0) return toast('Enter the amount received first', 'error');
    distributeAlloc('#pay-invoices', amount);
    updatePaymentSummary();
  });
  $('#payment-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const customerId = Number($('#pay-customer').value);
    if (!customerId) return toast('Choose a customer', 'error');
    const date = $('#pay-date').value;
    if (!date) return toast('Choose a date', 'error');
    const amountRaw = $('#pay-amount').value.trim();
    const amount = parseMoney(amountRaw);
    if (amountRaw === '' || Number.isNaN(amount) || amount <= 0) {
      return toast('Enter the amount received, e.g. 1250.00', 'error');
    }
    const accountId = Number($('#pay-account').value);
    if (!accountId) return toast('Choose the deposit account', 'error');
    const { items: allocations, error } = readAllocInputs('#pay-invoices', 'data-invoice-id', 'invoiceId', 'invoice');
    if (error) return toast(error, 'error');
    const applied = allocations.reduce((s, a) => s + a.amount, 0);
    if (applied > amount) {
      return toast(`Applied ${money(applied)} exceeds the payment amount ${money(amount)}`, 'error');
    }
    const btn = $('#pay-save');
    btn.disabled = true;
    try {
      const p = await api('/api/payments', {
        method: 'POST',
        body: {
          customerId,
          date,
          method: $('#pay-method').value,
          reference: $('#pay-reference').value.trim(),
          accountId,
          amount,
          allocations,
        },
      });
      $('#payment-dialog').close();
      $('#view-dialog').close();
      toast(`Payment ${p.number} saved · ${money(p.amount)}${p.unapplied > 0 ? ` (${money(p.unapplied)} unapplied)` : ''}`, 'success');
      if (state.tab === 'payments' || state.tab === 'invoices') await showTab(state.tab);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // bill payment dialog
  $('#bpay-vendor').addEventListener('change', () => renderBillPaymentBills());
  $('#bpay-fill-all').addEventListener('click', () => {
    $$('#bpay-bills .alloc-row').forEach((row) => {
      $('.alloc-amount', row).value = centsInput(Number(row.dataset.balance));
    });
    updateBillPaymentSummary();
  });
  $('#bill-payment-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const vendorId = Number($('#bpay-vendor').value);
    if (!vendorId) return toast('Choose a vendor', 'error');
    const date = $('#bpay-date').value;
    if (!date) return toast('Choose a date', 'error');
    const accountId = Number($('#bpay-account').value);
    if (!accountId) return toast('Choose the account to pay from', 'error');
    const { items: allocations, error } = readAllocInputs('#bpay-bills', 'data-bill-id', 'billId', 'bill');
    if (error) return toast(error, 'error');
    if (!allocations.length) return toast('Enter an amount to pay on at least one bill', 'error');
    const btn = $('#bpay-save');
    btn.disabled = true;
    try {
      const p = await api('/api/bill-payments', {
        method: 'POST',
        body: {
          vendorId,
          date,
          method: $('#bpay-method').value,
          reference: $('#bpay-reference').value.trim(),
          accountId,
          allocations,
        },
      });
      $('#bill-payment-dialog').close();
      $('#view-dialog').close();
      toast(`Bill payment ${p.number} saved · ${money(p.amount)}`, 'success');
      if (state.tab === 'payments' || state.tab === 'bills') await showTab(state.tab);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // apply credit / payment dialog
  $('#apply-source').addEventListener('change', () => refreshApplyDialog());
  $('#apply-auto').addEventListener('click', () => {
    if (!applyState) return;
    distributeAlloc('#apply-invoices', applyState.available);
    updateApplySummary();
  });
  $('#apply-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!applyState) return;
    const { items: allocations, error } = readAllocInputs('#apply-invoices', 'data-invoice-id', 'invoiceId', 'invoice');
    if (error) return toast(error, 'error');
    if (!allocations.length) return toast('Enter an amount to apply to at least one invoice', 'error');
    const total = allocations.reduce((s, a) => s + a.amount, 0);
    if (total > applyState.available) {
      return toast(`Total ${money(total)} exceeds the available ${money(applyState.available)}`, 'error');
    }
    const btn = $('#apply-save');
    btn.disabled = true;
    try {
      const url = applyState.kind === 'credit'
        ? `/api/credit-memos/${applyState.id}/apply`
        : `/api/payments/${applyState.id}/apply`;
      await api(url, { method: 'POST', body: { allocations } });
      $('#apply-dialog').close();
      $('#view-dialog').close();
      toast(`Applied ${money(total)} to ${plural(allocations.length, 'invoice')}`, 'success');
      if (state.tab === 'invoices' || state.tab === 'payments') await showTab(state.tab);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

// ============================================================== SP5: QuickBooks import
const IMPORT_SAMPLE_IIF = [
  '!HDR\tPROD\tVER\tREL\tIIFVER\tDATE\tTIME\tACCNTNT',
  'HDR\t"OpenBooks"\t""\t""\t"1"\t"2026-01-31"\t"12:00:00"\t""',
  '!ACCNT\tNAME\tACCNTTYPE\tDESC\tACCNUM',
  'ACCNT\t"Petty Cash"\t"BANK"\t"Cash on hand"\t"1020"',
  'ACCNT\t"Consulting Income"\t"INC"\t"Consulting revenue"\t"4150"',
  '!TERMS\tNAME\tDUEDAYS',
  'TERMS\t"Net 45"\t45',
  '!CUST\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tTERMS\tBILLADDR1\tBILLADDR2\tSHIPADDR1',
  'CUST\t"Harbor Cafe"\t"Harbor Cafe LLC"\t"ap@harborcafe.example"\t"555-0142"\t"Net 30"\t"12 Dock St"\t"Portland, OR 97201"\t"12 Dock St"',
  '!VEND\tNAME\tCOMPANYNAME\tEMAIL\tPHONE1\tTERMS\tADDR1',
  'VEND\t"Coastal Paper Co"\t""\t"orders@coastalpaper.example"\t"555-0177"\t"Net 15"\t"88 Mill Rd"',
  '!INVITEM\tNAME\tINVITEMTYPE\tPRICE\tCOST\tACCNT\tDESC',
  'INVITEM\t"Bookkeeping - monthly"\t"SERV"\t"450.00"\t"0"\t"Consulting Income"\t"Monthly bookkeeping"',
  '!TRNS\tTRNSID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO',
  '!SPL\tSPLID\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO',
  'TRNS\t"1"\t"GENERAL JOURNAL"\t"01/15/2026"\t"Checking"\t""\t"1,250.00"\t"GJ-101"\t"Opening balance transfer"',
  'SPL\t"2"\t"GENERAL JOURNAL"\t"01/15/2026"\t"Savings"\t""\t"-1,250.00"\t"GJ-101"\t"Opening balance transfer"',
  'ENDTRNS',
  'TRNS\t"3"\t"GENERAL JOURNAL"\t"2026-01-20"\t"Petty Cash"\t""\t"200.00"\t"GJ-102"\t"Petty cash float"',
  'SPL\t"4"\t"GENERAL JOURNAL"\t"2026-01-20"\t"Checking"\t""\t"-200.00"\t"GJ-102"\t"Petty cash float"',
  'ENDTRNS',
].join('\n');

const IMPORT_SAMPLE_CSV = {
  accounts: [
    'Account Name,Account Type,Detail Type,Account Number,Description,Active',
    'Merchant Fees,Expense,Bank Charges,6850,Card processing fees,Yes',
    'Reserve Account,Other Current Asset,Other Current Assets,1150,Short-term reserve,Yes',
    'Gift Card Liability,Other Current Liability,Other Current Liabilities,2350,Outstanding gift cards,Yes',
  ].join('\n'),
  customers: [
    'Customer,Company Name,Email,Phone,Payment Terms,Billing Address 1,Shipping Address 1,Notes',
    '"Sunrise Bakery","Sunrise Bakery Inc","hello@sunrisebakery.example","555-0110","Net 30","9 Baker Lane","9 Baker Lane","Weekly wholesale account"',
    '"Lakeside Diner","","billing@lakesidediner.example","555-0128","Due on receipt","40 Shore Rd","","Walk-in account"',
  ].join('\n'),
  vendors: [
    'Vendor,Company Name,Email,Phone,Payment Terms,Billing Address 1,Notes',
    '"Northwind Supply","Northwind Supply Co","ar@northwindsupply.example","555-0199","Net 30","500 Industrial Way","Packaging and dry goods"',
  ].join('\n'),
  items: [
    'Product/Service Name,Type,SKU,Sales Price,Purchase Cost,Income Account,Expense Account,Description',
    'Advisory Retainer,Service,ADV-01,300.00,0,Services Income,,Monthly advisory retainer',
    'Starter Kit,Product,KIT-01,89.50,41.25,Sales Income,Cost of Goods Sold,Beginner hardware kit',
  ].join('\n'),
  journal: [
    'Journal No.,Journal Date,Account,Debit,Credit,Description,Entry Memo',
    'JE-201,01/31/2026,Checking,850.00,,January bank interest,Interest income',
    'JE-201,01/31/2026,Savings,,850.00,January bank interest,Interest income',
  ].join('\n'),
};

function importSampleFor(format, kind) {
  if (format === 'iif') return { filename: 'sample-quickbooks.iif', content: IMPORT_SAMPLE_IIF };
  const k = kind && kind !== 'auto' ? kind : 'journal';
  return { filename: `sample-${k}.csv`, content: IMPORT_SAMPLE_CSV[k] || IMPORT_SAMPLE_CSV.journal };
}

function newImportState() {
  return {
    format: 'iif', kind: 'auto', filename: '', content: '',
    mapping: null, defaults: { terms: '', incomeAccount: '', expenseAccount: '', taxCode: '' },
    preview: null, error: '', loading: false, busy: false, result: null, batches: null,
  };
}
let importState = newImportState();
let importSeq = 0;

function importOptions(pairs, selected, placeholder) {
  return `<option value="">${esc(placeholder)}</option>` + pairs.map(([value, label]) =>
    `<option value="${esc(value)}" ${selected === value ? 'selected' : ''}>${esc(label)}</option>`).join('');
}

function syncImportControls(view) {
  const imp = importState;
  const formatSel = $('#import-format', view);
  if (formatSel) imp.format = formatSel.value;
  const kindSel = $('#import-kind', view);
  if (kindSel) imp.kind = kindSel.value;
  const filenameInput = $('#import-filename', view);
  if (filenameInput) imp.filename = filenameInput.value.trim();
  const area = $('#import-content', view);
  if (area) imp.content = area.value;
  imp.defaults = {
    terms: $('#import-def-terms', view)?.value || '',
    incomeAccount: $('#import-def-income', view)?.value || '',
    expenseAccount: $('#import-def-expense', view)?.value || '',
    taxCode: $('#import-def-tax', view)?.value || '',
  };
}

function collectImportMapping(view, kind) {
  const fields = state.importMeta?.fields?.[kind] || [];
  const out = {};
  for (const f of fields) {
    const sel = view.querySelector(`[data-map-field="${f.key}"]`);
    if (sel) out[f.key] = sel.value;
  }
  return Object.keys(out).length ? out : null;
}

async function renderImport(view) {
  await Promise.all([loadTerms(), loadTaxCodes(), loadAccounts()]);
  if (!state.importMeta) {
    try {
      state.importMeta = await api('/api/import/meta');
    } catch {
      state.importMeta = { formats: [], kinds: [], fields: {} };
    }
  }
  const imp = importState;
  const meta = state.importMeta;
  const formats = meta.formats?.length ? meta.formats : [
    { value: 'iif', label: 'QuickBooks Desktop (IIF)' },
    { value: 'csv', label: 'QuickBooks Online (CSV)' },
  ];
  const activeAccounts = state.accounts.filter((a) => a.isActive);
  const incomeAccounts = activeAccounts.filter((a) => a.type === 'income')
    .map((a) => [a.number, `${a.number} · ${a.name}`]);
  const expenseAccounts = activeAccounts.filter((a) => a.type === 'expense' || a.type === 'asset')
    .map((a) => [a.number, `${a.number} · ${a.name}`]);
  const termOptions = (state.terms || []).map((t) => [t.name, `${t.name} (${t.dueDays} days)`]);
  const taxOptions = (state.taxCodes || []).map((t) => [t.name, t.name]);
  const anyDefault = Object.values(imp.defaults).some(Boolean);

  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Import from QuickBooks</h2>
        <p class="sub">Bring in lists and journal entries from QuickBooks Desktop (IIF) or QuickBooks Online (CSV). Preview first — nothing is written until you click Import.</p>
      </div>
    </div>

    <div class="card import-card">
      <h3>1 · Choose a file</h3>
      <div class="form-grid import-controls">
        <label>Source format
          <select id="import-format">
            ${formats.map((f) => `<option value="${esc(f.value)}" ${imp.format === f.value ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}
          </select>
        </label>
        <label id="import-kind-wrap" ${imp.format === 'csv' ? '' : 'hidden'}>CSV data type
          <select id="import-kind">
            <option value="auto" ${imp.kind === 'auto' ? 'selected' : ''}>Auto-detect from columns</option>
            ${(meta.kinds || []).map((k) => `<option value="${esc(k.value)}" ${imp.kind === k.value ? 'selected' : ''}>${esc(k.label)}</option>`).join('')}
          </select>
        </label>
        <div class="full import-file-row">
          <label class="grow">File
            <input type="file" id="import-file" accept=".iif,.txt,.csv,text/plain,text/csv">
          </label>
          <button type="button" class="btn ghost" id="import-sample-btn">Load sample file</button>
        </div>
        <label class="full">File name (shown in import history)
          <input type="text" id="import-filename" maxlength="255" placeholder="e.g. customers-export.csv" value="${esc(imp.filename)}" autocomplete="off">
        </label>
        <label class="full">Or paste the file contents
          <textarea id="import-content" class="import-content" rows="7" spellcheck="false" placeholder="Paste IIF or CSV text here…">${esc(imp.content)}</textarea>
        </label>
      </div>

      <details class="import-defaults" ${anyDefault ? 'open' : ''}>
        <summary>2 · Fallback values for blank fields (optional)</summary>
        <div class="form-grid">
          <label>Default payment terms
            <select id="import-def-terms">${importOptions(termOptions, imp.defaults.terms, '— None —')}</select>
            <span class="hint">Used for customers &amp; vendors whose terms are blank or not found</span>
          </label>
          <label>Default income account (items)
            <select id="import-def-income">${importOptions(incomeAccounts, imp.defaults.incomeAccount, '— None —')}</select>
            <span class="hint">Used for items that have no income account column</span>
          </label>
          <label>Default expense / COGS account (items)
            <select id="import-def-expense">${importOptions(expenseAccounts, imp.defaults.expenseAccount, '— None —')}</select>
          </label>
          <label>Default tax code (items)
            <select id="import-def-tax">${importOptions(taxOptions, imp.defaults.taxCode, '— None —')}</select>
          </label>
        </div>
      </details>

      <div class="import-actions">
        <button type="button" class="btn" id="import-preview-btn">Preview import</button>
        <button type="button" class="btn primary" id="import-commit-btn" disabled>Import now</button>
        <span class="muted small" id="import-action-hint"></span>
      </div>
    </div>

    <div id="import-result-panel"></div>
    <div id="import-preview-panel"></div>

    <div class="card import-history-card">
      <h3>Recent imports</h3>
      <div id="import-history-panel"><div class="empty">Loading…</div></div>
    </div>`;

  bindImportControls(view);
  renderImportPanels(view);
  await refreshImportBatches(view);
}

function bindImportControls(view) {
  const imp = importState;
  const invalidatePreview = () => {
    imp.preview = null;
    imp.error = '';
    imp.mapping = null;
    renderImportPanels(view);
  };

  $('#import-format', view).addEventListener('change', () => {
    syncImportControls(view);
    imp.kind = 'auto';
    const kindSel = $('#import-kind', view);
    if (kindSel) kindSel.value = 'auto';
    const wrap = $('#import-kind-wrap', view);
    if (wrap) wrap.hidden = imp.format !== 'csv';
    invalidatePreview();
  });

  $('#import-kind', view).addEventListener('change', () => {
    syncImportControls(view);
    invalidatePreview();
  });

  $('#import-file', view).addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const max = state.importMeta?.maxFileBytes || 5_000_000;
    if (file.size > max) {
      imp.error = `"${file.name}" is ${(file.size / 1024 / 1024).toFixed(1)} MB — the import limit is 5 MB. Split the file and import in parts.`;
      imp.preview = null;
      renderImportPanels(view);
      e.target.value = '';
      return;
    }
    try {
      const text = await file.text();
      imp.content = text;
      imp.filename = file.name;
      imp.preview = null;
      imp.error = '';
      imp.mapping = null;
      const area = $('#import-content', view);
      if (area) area.value = text;
      const nameInput = $('#import-filename', view);
      if (nameInput) nameInput.value = file.name;
      renderImportPanels(view);
      toast(`Loaded ${file.name} (${(file.size / 1024).toFixed(1)} KB) — click Preview import`, 'info');
    } catch (err) {
      imp.error = `Could not read "${file.name}": ${err.message}`;
      imp.preview = null;
      renderImportPanels(view);
    }
  });

  $('#import-content', view).addEventListener('input', () => {
    syncImportControls(view);
    invalidatePreview();
  });

  $('#import-filename', view).addEventListener('input', () => {
    importState.filename = $('#import-filename', view).value.trim();
  });

  for (const id of ['#import-def-terms', '#import-def-income', '#import-def-expense', '#import-def-tax']) {
    $(id, view).addEventListener('change', () => {
      syncImportControls(view);
      invalidatePreview();
    });
  }

  $('#import-sample-btn', view).addEventListener('click', () => {
    syncImportControls(view);
    const sample = importSampleFor(imp.format, imp.kind);
    imp.content = sample.content;
    imp.filename = sample.filename;
    imp.preview = null;
    imp.error = '';
    imp.mapping = null;
    const area = $('#import-content', view);
    if (area) area.value = sample.content;
    const nameInput = $('#import-filename', view);
    if (nameInput) nameInput.value = sample.filename;
    renderImportPanels(view);
    toast(`Loaded ${sample.filename} — click Preview import`, 'info');
  });

  $('#import-preview-btn', view).addEventListener('click', () => runImportPreview(view));
  $('#import-commit-btn', view).addEventListener('click', () => runImportCommit(view));
}

function buildImportBody(view, includeMapping) {
  const imp = importState;
  syncImportControls(view);
  const body = {
    format: imp.format,
    content: imp.content,
    filename: imp.filename,
    defaults: { ...imp.defaults },
  };
  if (imp.format === 'csv') {
    body.kind = imp.kind;
    if (includeMapping) {
      const m = collectImportMapping(view, imp.kind);
      if (m) body.mapping = m;
    }
  }
  return body;
}

async function runImportPreview(view, { applyingMapping = false } = {}) {
  const imp = importState;
  if (imp.busy) return;
  syncImportControls(view);
  if (!imp.content.trim()) {
    imp.preview = null;
    imp.error = 'Choose a file or paste its contents first.';
    renderImportPanels(view);
    return;
  }
  if (!imp.content.length) return;
  const seq = ++importSeq;
  imp.loading = true;
  imp.error = '';
  if (!applyingMapping) imp.preview = null;
  renderImportPanels(view);
  try {
    const body = buildImportBody(view, applyingMapping);
    const plan = await api('/api/import/preview', { method: 'POST', body });
    if (seq !== importSeq) return;
    imp.preview = plan;
    imp.error = '';
    if (plan.format === 'csv' && plan.detected) {
      imp.kind = plan.detected.kind;
      imp.mapping = { ...plan.detected.mapping };
      const kindSel = $('#import-kind', view);
      if (kindSel) kindSel.value = imp.kind;
    } else {
      imp.mapping = null;
    }
  } catch (err) {
    if (seq !== importSeq) return;
    imp.error = err.message;
    if (!applyingMapping) imp.preview = null;
  } finally {
    if (seq === importSeq) {
      imp.loading = false;
      renderImportPanels(view);
    }
  }
}

async function runImportCommit(view) {
  const imp = importState;
  if (imp.busy || imp.loading || !imp.preview || imp.error) return;
  imp.busy = true;
  imp.result = null;
  renderImportPanels(view);
  let result = null;
  try {
    const body = buildImportBody(view, true);
    result = await api('/api/import/commit', { method: 'POST', body });
    importState.result = result;
    toast(`Imported ${result.summary.imported} of ${result.summary.total} rows into OpenBooks`, 'success');
  } catch (err) {
    importState.result = { error: err.message };
    toast(err.message, 'error');
  } finally {
    importState.busy = false;
  }
  // Refresh the preview so imported rows now show as skipped (re-imports are safe).
  if (result) await runImportPreview(view, { applyingMapping: true });
  else renderImportPanels(view);
  await refreshImportBatches(view);
}

async function refreshImportBatches(view) {
  try {
    const { batches } = await api('/api/import/batches');
    importState.batches = batches;
  } catch {
    importState.batches = [];
  }
  if (view.isConnected) renderImportHistory(view);
}

function renderImportHistory(view) {
  const el = $('#import-history-panel', view);
  if (!el) return;
  const batches = importState.batches;
  if (!batches) { el.innerHTML = '<div class="empty">Loading…</div>'; return; }
  if (!batches.length) {
    el.innerHTML = '<div class="empty">No imports yet. Preview a file above and click Import to create the first batch.</div>';
    return;
  }
  const kindNames = { terms: 'terms', accounts: 'accounts', customers: 'customers', vendors: 'vendors', items: 'items', journal: 'journal entries' };
  el.innerHTML = `<div class="report-table-wrap"><table class="table compact">
    <thead><tr><th>When</th><th>Source</th><th>File</th><th class="num">Imported</th><th class="num">Skipped</th><th class="num">Errors</th><th>Breakdown</th></tr></thead>
    <tbody>${batches.map((b) => {
      const s = b.summary || {};
      const c = s.created || {};
      const detail = Object.keys(kindNames).filter((k) => (c[k] || 0) > 0)
        .map((k) => `${c[k]} ${kindNames[k]}`).join(', ') || '—';
      return `<tr>
        <td class="mono small">${esc(b.createdAt || '')}</td>
        <td>${b.format === 'iif' ? 'IIF' : 'CSV'}</td>
        <td>${esc(b.filename || '—')}</td>
        <td class="num">${s.imported ?? 0}</td>
        <td class="num">${s.skip ?? 0}</td>
        <td class="num">${s.error ?? 0}</td>
        <td class="muted small">${esc(detail)}</td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>`;
}

function renderImportPanels(view) {
  if (!view.isConnected) return;
  const imp = importState;
  renderImportPreview(view);
  renderImportResult(view);

  const previewBtn = $('#import-preview-btn', view);
  const commitBtn = $('#import-commit-btn', view);
  const hint = $('#import-action-hint', view);
  if (previewBtn) {
    previewBtn.disabled = imp.loading || imp.busy;
    previewBtn.textContent = imp.loading ? 'Checking…' : (imp.preview ? 'Preview again' : 'Preview import');
  }
  if (commitBtn) {
    const n = imp.preview?.summary?.create || 0;
    commitBtn.disabled = imp.loading || imp.busy || !imp.preview || !!imp.error || n === 0;
    commitBtn.textContent = imp.busy ? 'Importing…' : (n > 0 ? `Import ${plural(n, 'record')}` : 'Import now');
  }
  if (hint) {
    if (imp.busy) hint.textContent = 'Writing records to MySQL — journal entries are posted one at a time, please wait.';
    else if (imp.loading) hint.textContent = 'Validating rows against your chart of accounts, lists and existing data…';
    else if (imp.error) hint.textContent = 'Fix the problem above, then preview again.';
    else if (imp.preview && imp.preview.summary.create === 0) {
      hint.textContent = imp.preview.summary.total === 0
        ? 'The file has no data rows.'
        : 'Nothing new to import — every row is already in OpenBooks, skipped as a duplicate, or needs fixing.';
    } else if (imp.preview) {
      const s = imp.preview.summary;
      hint.textContent = `Nothing is written until you click Import.${s.error ? ' Rows with errors are skipped — fix them and re-import later.' : ''}${s.skip ? ' Duplicate rows are skipped automatically.' : ''}`;
    } else {
      hint.textContent = 'Nothing is written until you import. CSV columns are auto-mapped; adjust them in the preview.';
    }
  }
}

function renderImportPreview(view) {
  const el = $('#import-preview-panel', view);
  if (!el) return;
  const imp = importState;
  const plan = imp.preview;

  if (!plan) {
    el.innerHTML = imp.error
      ? `<div class="card error-card"><strong>Could not preview this import</strong><p style="margin-top:6px">${esc(imp.error)}</p></div>`
      : '';
    return;
  }

  const s = plan.summary;
  const fmtLabel = plan.format === 'iif' ? 'QuickBooks Desktop (IIF)' : 'QuickBooks Online (CSV)';
  const kindLabel = plan.detected?.kind
    ? ((state.importMeta?.kinds || []).find((k) => k.value === plan.detected.kind)?.label || plan.detected.kind)
    : '';
  const refreshing = imp.loading ? '<span class="badge blue">Refreshing…</span>' : '';
  const errorBanner = imp.error ? `<div class="import-banner error">${esc(imp.error)}</div>` : '';
  const warnings = (plan.warnings || []).length
    ? `<div class="import-warnings"><strong>Notes about this file</strong><ul>${plan.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>`
    : '';
  const mappingHtml = plan.format === 'csv' ? renderImportMapping(plan) : '';

  const sectionsHtml = plan.sections.map((sec) => {
    const c = sec.counts;
    const rows = sec.rows.length
      ? sec.rows.map((r) => {
        const badge = r.status === 'create' ? '<span class="badge green">Create</span>'
          : r.status === 'skip' ? '<span class="badge amber">Skip</span>'
            : '<span class="badge red">Error</span>';
        const msgs = r.messages.length
          ? r.messages.map(esc).join('<br>')
          : (r.status === 'create' ? '<span class="muted">Ready to import</span>' : '');
        return `<tr class="import-row ${r.status}">
          <td class="num mono">${r.line ?? ''}</td>
          <td>${badge}</td>
          <td>${r.label ? `<strong>${esc(r.label)}</strong>` : '<span class="muted">—</span>'}</td>
          <td class="import-msg">${msgs}</td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="4" class="empty">No rows in this section.</td></tr>';
    return `<div class="card table-card import-section">
      <div class="import-section-head">
        <h3>${esc(sec.label)} <span class="muted small">· ${plural(sec.totalRows, 'row')}</span></h3>
        <div class="import-sec-counts">
          <span class="badge green">${c.create} to create</span>
          <span class="badge amber">${c.skip} skipped</span>
          <span class="badge red">${c.error} errors</span>
        </div>
      </div>
      <table class="table compact import-table">
        <thead><tr>
          <th style="width:64px">Line</th>
          <th style="width:88px">Action</th>
          <th style="width:30%">${sec.kind === 'journal' ? 'Journal entry' : 'Record'}</th>
          <th>Details</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${sec.rowsTruncated ? `<p class="import-truncated">Showing the first ${plan.previewRowLimit || 200} of ${sec.totalRows} rows — all ${sec.totalRows} rows were validated and will be processed.</p>` : ''}
    </div>`;
  }).join('');

  el.innerHTML = `<div class="card import-summary ${imp.loading ? 'is-loading' : ''}">
    <div class="import-summary-head">
      <div>
        <h3>Dry-run preview ${refreshing}</h3>
        <p class="muted small">${esc(fmtLabel)}${plan.filename ? ` · ${esc(plan.filename)}` : ''}${kindLabel ? ` · ${esc(kindLabel)}` : ''}</p>
      </div>
      <div class="report-summary">
        <div class="summary-item"><span>Rows checked</span><strong>${s.total}</strong></div>
        <div class="summary-item good"><span>To create</span><strong>${s.create}</strong></div>
        <div class="summary-item warn"><span>Duplicates skipped</span><strong>${s.skip}</strong></div>
        <div class="summary-item bad"><span>Errors</span><strong>${s.error}</strong></div>
      </div>
    </div>
    ${errorBanner}
    ${warnings}
    ${mappingHtml}
    <div class="import-sections">${sectionsHtml || '<div class="empty">No rows to show.</div>'}</div>
  </div>`;

  $$('[data-map-field]', el).forEach((sel) => sel.addEventListener('change', () => {
    importState.mapping = collectImportMapping(view, plan.detected?.kind);
    runImportPreview(view, { applyingMapping: true });
  }));
}

function renderImportMapping(plan) {
  const kind = plan.detected?.kind;
  const fields = state.importMeta?.fields?.[kind] || [];
  if (!fields.length) return '';
  const headers = plan.headers || [];
  const mapping = importState.mapping || plan.mapping || {};
  const selects = fields.map((f) => {
    const current = mapping[f.key] ?? '';
    const opts = ['<option value="">— Not mapped —</option>']
      .concat(headers.map((h) => `<option value="${esc(h)}" ${current === h ? 'selected' : ''}>${esc(h)}</option>`))
      .join('');
    const missing = f.required && !current;
    return `<label class="import-map-field ${missing ? 'missing' : ''}">
      <span>${esc(f.label)}${f.required ? ' *' : ''}${missing ? ' <em>· required</em>' : ''}</span>
      <select data-map-field="${esc(f.key)}">${opts}</select>
    </label>`;
  }).join('');
  return `<div class="import-mapping">
    <div class="import-mapping-head">
      <strong>Column mapping</strong>
      <span class="muted small">Auto-mapped from the CSV header — change a dropdown to remap a field; the preview refreshes automatically.</span>
    </div>
    <div class="mapping-grid">${selects}</div>
  </div>`;
}

function renderImportResult(view) {
  const el = $('#import-result-panel', view);
  if (!el) return;
  const res = importState.result;
  if (!res) { el.innerHTML = ''; return; }
  if (res.error) {
    el.innerHTML = `<div class="card import-result-card failed">
      <h3>Import did not complete</h3>
      <p>${esc(res.error)}</p>
    </div>`;
    return;
  }
  const c = res.created || {};
  const parts = [
    ['Payment terms', c.terms], ['Accounts', c.accounts], ['Customers', c.customers],
    ['Vendors', c.vendors], ['Items', c.items], ['Journal entries', c.journal],
  ].filter(([, n]) => (n || 0) > 0);
  const breakdown = parts.length
    ? `<div class="import-created-list">${parts.map(([label, n]) => `<span class="badge green">${esc(label)}: +${n}</span>`).join('')}</div>`
    : '<p class="muted">Nothing new was created — every valid row already existed in OpenBooks.</p>';
  const failures = (res.failures || []).length
    ? `<div class="import-warnings error"><strong>${plural(res.failures.length, 'row')} could not be written</strong><ul>${res.failures.map((f) => `<li>${esc(f.label || f.kind)} (line ${f.line}): ${esc(f.error)}</li>`).join('')}</ul></div>`
    : '';
  const s = res.summary || {};
  el.innerHTML = `<div class="card import-result-card">
    <div class="import-result-head">
      <h3>Import complete — ${plural(s.imported || 0, 'record')} added</h3>
      <span class="badge grey">Batch #${res.batchId}</span>
    </div>
    ${breakdown}
    <p class="muted small">Checked ${s.total ?? 0} rows: ${s.create ?? 0} ready to create, ${s.skip ?? 0} skipped as duplicates, ${s.error ?? 0} with errors.${s.error ? ' Rows with errors were not imported — fix them and run the import again; already-imported rows are skipped automatically.' : ''}</p>
    ${failures}
  </div>`;
}

// ======================================= Start page & new-company setup wizard
const WIZARD_STEPS = [
  { n: 1, label: 'Company' },
  { n: 2, label: 'Administrator' },
  { n: 3, label: 'Accounting' },
  { n: 4, label: 'Opening balances' },
  { n: 5, label: 'Review' },
];
const WIZARD_CURRENCIES = ['USD', 'CAD', 'EUR', 'GBP', 'AUD', 'NZD', 'JPY', 'INR', 'MXN', 'SGD', 'ZAR', 'CHF', 'SEK', 'BRL', 'AED'];
const OPENING_ACCOUNTS = [
  { number: '1000', name: 'Checking' },
  { number: '1010', name: 'Savings' },
];
let wizardState = null;
let authState = null;
let editingUserId = null;

function formatMoney(cents, currency) {
  let fmt;
  try {
    fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency || 'USD').toUpperCase() });
  } catch {
    fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  }
  return fmt.format((Number(cents) || 0) / 100);
}

function pluralPair(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// Landing screen: the only two ways in — set up a new company, or import QuickBooks data.
function showLanding() {
  state.tab = 'landing';
  wizardState = null;
  $('#nav').hidden = true;
  $$('#nav button').forEach((b) => b.classList.remove('active'));
  const view = $('#view');
  view.innerHTML = `
    <section class="landing">
      <h2>Welcome to OpenBooks</h2>
      <p class="sub">Open-source double-entry bookkeeping. How would you like to get started?</p>
      <div class="landing-links">
        <button type="button" class="landing-link" id="landing-new-company">
          <span class="landing-icon" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16"/><path d="M15 9h2a2 2 0 0 1 2 2v10"/><path d="M9 7h2M9 11h2M9 15h2"/></svg>
          </span>
          <h3>Set up a new company</h3>
          <p>Start fresh with a guided wizard: company details, fiscal year, currency and optional opening bank balances.</p>
          <span class="landing-cta">Start the setup wizard <span aria-hidden="true">→</span></span>
        </button>
        <button type="button" class="landing-link" id="landing-import">
          <span class="landing-icon" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
          </span>
          <h3>Import existing QuickBooks data</h3>
          <p>Bring in lists and journal entries from QuickBooks Desktop (IIF) or QuickBooks Online (CSV exports). Preview every row before it is written.</p>
          <span class="landing-cta">Go to the importer <span aria-hidden="true">→</span></span>
        </button>
      </div>
    </section>`;
  $('#landing-new-company').addEventListener('click', handleNewCompanyClick);
  $('#landing-import').addEventListener('click', handleImportClick);
}

function handleNewCompanyClick() {
  if (state.user) {
    if (!isAdmin()) {
      toast('Only an administrator can set up a new company. Sign out and sign in as an admin first.', 'error');
      return;
    }
    startCompanyWizard();
    return;
  }
  if (state.hasUsers) {
    showLogin({ next: 'wizard', message: 'Sign in as an administrator to set up a new company. The existing books will be replaced.' });
    return;
  }
  startCompanyWizard();
}

function handleImportClick() {
  if (state.user) { showTab('import'); return; }
  if (state.hasUsers) { showLogin({ next: 'import' }); return; }
  showBootstrapAdmin({ next: 'import' });
}

function newWizardState() {
  return {
    step: 1,
    busy: false,
    submitting: false,
    error: '',
    info: null,
    infoError: '',
    data: {
      name: '',
      legalName: '',
      address: '',
      adminName: '',
      adminEmail: '',
      adminPassword: '',
      adminConfirm: '',
      fiscalYearStartMonth: 1,
      currency: 'USD',
      openingEnabled: false,
      openingAccountNumber: '1000',
      openingBalance: '',
      openingDate: todayIso(),
      confirmReplace: false,
    },
  };
}

function startCompanyWizard() {
  state.tab = 'wizard';
  wizardState = newWizardState();
  $('#nav').hidden = true;
  $$('#nav button').forEach((b) => b.classList.remove('active'));
  renderWizard();
}

function wizardStepsHtml(step) {
  return `<ol class="wizard-steps" aria-label="Setup progress">${WIZARD_STEPS.map((s) => {
    const cls = s.n === step ? 'current' : s.n < step ? 'done' : '';
    return `<li class="${cls}" ${s.n === step ? 'aria-current="step"' : ''}><span class="num">${s.n < step ? '✓' : s.n}</span>${esc(s.label)}</li>`;
  }).join('')}</ol>`;
}

function wizardExistingItems(c = {}) {
  const rows = [
    [c.entries, 'journal entry', 'journal entries'],
    [c.customers, 'customer', 'customers'],
    [c.vendors, 'vendor', 'vendors'],
    [c.items, 'item', 'items'],
    [c.invoices, 'invoice', 'invoices'],
    [c.creditMemos, 'credit memo', 'credit memos'],
    [c.bills, 'bill', 'bills'],
    [c.payments, 'customer payment', 'customer payments'],
    [c.billPayments, 'bill payment', 'bill payments'],
    [c.importBatches, 'QuickBooks import batch', 'QuickBooks import batches'],
    [c.taxCodes, 'sales tax code', 'sales tax codes'],
    [c.changedAccounts, 'account differing from the default chart', 'accounts differing from the default chart'],
    [c.changedTerms, 'payment term differing from the defaults', 'payment terms differing from the defaults'],
    [c.extraUsers, 'additional user account', 'additional user accounts'],
  ];
  return rows.filter(([n]) => Number(n) > 0).map(([n, one, many]) => pluralPair(Number(n), one, many));
}

function wizardBodyHtml(w) {
  const d = w.data;
  if (w.step === 1) {
    return `
      <div class="wizard-grid">
        <label class="full">Company name *
          <input id="wiz-name" maxlength="120" required autocomplete="organization" placeholder="e.g. Harbor Coffee LLC" value="${esc(d.name)}">
        </label>
        <label class="full">Legal name
          <input id="wiz-legal" maxlength="160" autocomplete="off" placeholder="Optional — name used on tax filings" value="${esc(d.legalName)}">
        </label>
        <label class="full">Business address
          <textarea id="wiz-address" rows="2" maxlength="500" placeholder="Street, city, state, ZIP (optional)">${esc(d.address)}</textarea>
        </label>
      </div>
      <p class="wizard-note">You can change any of these later in <strong>Settings</strong>.</p>`;
  }
  if (w.step === 2) {
    return `
      <div class="wizard-grid">
        <label class="full">Administrator name *
          <input id="wiz-admin-name" maxlength="120" required autocomplete="name" placeholder="e.g. Dana Rivera" value="${esc(d.adminName)}">
        </label>
        <label class="full">Administrator email *
          <input id="wiz-admin-email" type="email" maxlength="190" required autocomplete="username" placeholder="you@company.com" value="${esc(d.adminEmail)}">
        </label>
        <label>Password *
          <input id="wiz-admin-password" type="password" maxlength="200" required autocomplete="new-password" placeholder="At least 8 characters" value="${esc(d.adminPassword)}">
          <span class="hint">At least 8 characters</span>
        </label>
        <label>Confirm password *
          <input id="wiz-admin-confirm" type="password" maxlength="200" required autocomplete="new-password" value="${esc(d.adminConfirm)}">
        </label>
      </div>
      <p class="wizard-note">This account becomes the new company's <strong>Admin</strong>. After setup you'll be signed in with it, and you can create more users with different roles (Accountant, Bookkeeper, Viewer) from the <strong>Users</strong> tab.</p>`;
  }
  if (w.step === 3) {
    return `
      <div class="wizard-grid">
        <label>Fiscal year starts
          <select id="wiz-month">
            ${MONTHS.map((m, i) => `<option value="${i + 1}" ${d.fiscalYearStartMonth === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
        </label>
        <label>Base currency (ISO code)
          <input id="wiz-currency" maxlength="3" required autocomplete="off" spellcheck="false" list="wiz-currency-list" placeholder="USD" value="${esc(d.currency)}" style="text-transform:uppercase">
          <datalist id="wiz-currency-list">${WIZARD_CURRENCIES.map((c) => `<option value="${c}"></option>`).join('')}</datalist>
        </label>
      </div>
      <p class="wizard-note">Every amount is kept in this base currency and shown with its symbol across the app and reports. The fiscal year start month drives report date presets.</p>`;
  }
  if (w.step === 4) {
    return `
      <label class="checkbox wizard-check">
        <input type="checkbox" id="wiz-opening-enabled" ${d.openingEnabled ? 'checked' : ''}> Record an opening balance in the bank
      </label>
      <div class="wizard-opening" id="wiz-opening-fields" ${d.openingEnabled ? '' : 'hidden'}>
        <div class="wizard-grid">
          <label>Deposit into
            <select id="wiz-opening-account">
              ${OPENING_ACCOUNTS.map((a) => `<option value="${a.number}" ${d.openingAccountNumber === a.number ? 'selected' : ''}>${a.number} · ${esc(a.name)}</option>`).join('')}
            </select>
          </label>
          <label>Opening balance
            <input id="wiz-opening-amount" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(d.openingBalance)}">
          </label>
          <label>As of date
            <input type="date" id="wiz-opening-date" value="${esc(d.openingDate)}">
          </label>
        </div>
      </div>
      <p class="wizard-note">When enabled, OpenBooks posts a balanced journal entry dated that day: <strong>debit</strong> Checking or Savings and <strong>credit</strong> Owner's Equity (3000) for the same amount. Leave it unticked to start with empty books and add bank balances later.</p>`;
  }

  // Step 5 — review
  const cur = (d.currency || 'USD').toUpperCase();
  const cents = parseMoney(d.openingBalance);
  const bankName = OPENING_ACCOUNTS.find((a) => a.number === d.openingAccountNumber)?.name || 'Checking';
  const opening = d.openingEnabled
    ? `${formatMoney(Number.isFinite(cents) ? cents : 0, cur)} into ${esc(bankName)} (${esc(d.openingAccountNumber)}) on ${esc(d.openingDate)}`
    : 'None — start with empty books';
  const acctCount = w.info?.defaultAccountCount ?? 30;
  const termCount = w.info?.defaultTermCount ?? 4;
  let warning = '';
  if (w.info?.hasExistingData) {
    const items = wizardExistingItems(w.info.counts);
    warning = `<div class="wizard-warning">
      <strong>This will permanently replace the existing books</strong>
      <p>The current company and these records will be deleted before the new company is created:</p>
      <ul>${items.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      <label class="checkbox">
        <input type="checkbox" id="wiz-confirm-replace" ${d.confirmReplace ? 'checked' : ''}> I understand — replace the existing books with this new company
      </label>
    </div>`;
  } else if (w.infoError) {
    warning = `<div class="wizard-warning">
      <strong>Existing books could not be checked</strong>
      <p>The server will still refuse to replace non-empty books unless you confirm, so nothing is deleted without warning.</p>
    </div>`;
  }
  return `
    <dl class="wizard-summary">
      <dt>Company name</dt><dd><strong>${esc(d.name)}</strong></dd>
      <dt>Legal name</dt><dd>${d.legalName ? esc(d.legalName) : '<span class="muted">—</span>'}</dd>
      <dt>Address</dt><dd class="pre">${d.address ? esc(d.address) : '<span class="muted">—</span>'}</dd>
      <dt>Administrator</dt><dd>${esc(d.adminName)} · ${esc(d.adminEmail)} <span class="badge purple">Admin</span></dd>
      <dt>Fiscal year starts</dt><dd>${MONTHS[d.fiscalYearStartMonth - 1]}</dd>
      <dt>Base currency</dt><dd>${esc(cur)}</dd>
      <dt>Opening balance</dt><dd>${opening}</dd>
    </dl>
    <p class="wizard-note">Creating the company wipes any existing books and users, then seeds a fresh standard chart of accounts (${acctCount} accounts), ${termCount} payment terms and document numbering starting at 1001, and creates the administrator account above. You can tailor everything afterwards.</p>
    ${warning}`;
}

function renderWizard() {
  const w = wizardState;
  if (!w) return;
  const view = $('#view');
  const titles = {
    1: ['Company details', 'Tell us about the business these books belong to.'],
    2: ['Administrator account', 'Create the first Admin user for the new company. You will be signed in as this user.'],
    3: ['Accounting settings', 'Choose how the fiscal year is organized and which currency the books use.'],
    4: ['Opening balances', 'Optional — enter what the business keeps in the bank so your balance sheet starts out accurate.'],
    5: ['Review & create', 'Check the details below, then create the company and its fresh books.'],
  };
  const [title, sub] = titles[w.step];
  const isLast = w.step === WIZARD_STEPS.length;
  const hasExisting = !!w.info?.hasExistingData;
  const primaryLabel = w.submitting
    ? 'Creating company…'
    : w.busy ? 'Checking existing books…'
      : isLast ? (hasExisting ? 'Replace books & create company' : 'Create company') : 'Continue';
  view.innerHTML = `
    <section class="wizard">
      <div class="wizard-top">
        <button type="button" class="btn link" id="wiz-cancel">← Back to start</button>
      </div>
      <div class="card wizard-card">
        <h2>Set up a new company</h2>
        ${wizardStepsHtml(w.step)}
        <h3 class="wizard-step-title">${esc(title)}</h3>
        <p class="muted wizard-step-sub">${esc(sub)}</p>
        <form id="wizard-form" novalidate>
          ${w.error ? `<div class="wizard-error" role="alert">${esc(w.error)}</div>` : ''}
          ${wizardBodyHtml(w)}
          <div class="wizard-actions">
            ${w.step > 1 ? '<button type="button" class="btn ghost" id="wiz-back" ' + (w.busy || w.submitting ? 'disabled' : '') + '>← Back</button>' : ''}
            <div class="right">
              <button type="submit" class="btn primary" id="wiz-primary" ${w.busy || w.submitting ? 'disabled' : ''}>${esc(primaryLabel)}</button>
            </div>
          </div>
        </form>
      </div>
    </section>`;

  $('#wiz-cancel').addEventListener('click', showLanding);
  $('#wiz-back')?.addEventListener('click', wizardStepBack);
  $('#wiz-opening-enabled', view)?.addEventListener('change', (e) => {
    const fields = $('#wiz-opening-fields', view);
    if (fields) fields.hidden = !e.target.checked;
  });
  $('#wizard-form', view).addEventListener('submit', (e) => {
    e.preventDefault();
    wizardNext();
  });
}

function collectWizardStep() {
  const w = wizardState;
  const d = w.data;
  const val = (id) => $('#' + id)?.value ?? '';
  if (w.step === 1) {
    d.name = val('wiz-name').trim();
    d.legalName = val('wiz-legal').trim();
    d.address = val('wiz-address').trim();
  } else if (w.step === 2) {
    d.adminName = val('wiz-admin-name').trim();
    d.adminEmail = val('wiz-admin-email').trim();
    d.adminPassword = val('wiz-admin-password');
    d.adminConfirm = val('wiz-admin-confirm');
  } else if (w.step === 3) {
    d.fiscalYearStartMonth = Number(val('wiz-month')) || 1;
    d.currency = val('wiz-currency').trim().toUpperCase();
  } else if (w.step === 4) {
    d.openingEnabled = !!$('#wiz-opening-enabled')?.checked;
    d.openingAccountNumber = val('wiz-opening-account') || '1000';
    d.openingBalance = val('wiz-opening-amount').trim();
    d.openingDate = val('wiz-opening-date');
  } else if (w.step === 5) {
    d.confirmReplace = !!$('#wiz-confirm-replace')?.checked;
  }
}

function validateWizardStep() {
  const w = wizardState;
  const d = w.data;
  if (w.step === 1) {
    if (!d.name) return 'Enter a company name to continue.';
    if (d.name.length > 120) return 'Company name must be 120 characters or fewer.';
  } else if (w.step === 2) {
    if (!d.adminName) return 'Enter the administrator\'s full name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.adminEmail) || d.adminEmail.length > 190) {
      return 'Enter a valid administrator email address.';
    }
    if (d.adminPassword.length < 8) return 'Administrator password must be at least 8 characters.';
    if (d.adminPassword.length > 200) return 'Administrator password must be at most 200 characters.';
    if (d.adminPassword !== d.adminConfirm) return 'The administrator passwords do not match.';
  } else if (w.step === 3) {
    if (!Number.isInteger(d.fiscalYearStartMonth) || d.fiscalYearStartMonth < 1 || d.fiscalYearStartMonth > 12) {
      return 'Choose the month your fiscal year starts.';
    }
    if (!/^[A-Z]{3}$/.test(d.currency)) return 'Base currency must be a 3-letter ISO code such as USD.';
  } else if (w.step === 4) {
    if (d.openingEnabled) {
      const cents = parseMoney(d.openingBalance);
      if (!Number.isFinite(cents) || cents <= 0) {
        return 'Enter an opening balance greater than zero, or untick the box to skip it.';
      }
      if (cents > 1_000_000_000_000) return 'Opening balance is too large.';
      const dt = new Date(`${d.openingDate}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d.openingDate || '') || Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d.openingDate) {
        return 'Choose a valid date for the opening balance.';
      }
    }
  } else if (w.step === 5) {
    if (w.info?.hasExistingData && !d.confirmReplace) {
      return 'Tick the confirmation box to replace the existing books, or go back to review your changes.';
    }
  }
  return '';
}

async function refreshWizardInfo() {
  const w = wizardState;
  if (!w) return;
  try {
    const info = await api('/api/company/setup');
    if (wizardState !== w) return;
    w.info = info;
    w.infoError = '';
  } catch (err) {
    if (wizardState !== w) return;
    w.info = null;
    w.infoError = err.message;
  }
}

async function wizardNext() {
  const w = wizardState;
  if (!w || w.busy || w.submitting) return;
  collectWizardStep();
  const problem = validateWizardStep();
  if (problem) {
    w.error = problem;
    renderWizard();
    return;
  }
  w.error = '';
  if (w.step === 5) {
    await submitWizard();
    return;
  }
  const next = w.step + 1;
  if (next === 5) {
    w.busy = true;
    renderWizard();
    await refreshWizardInfo();
    if (wizardState !== w) return;
    w.busy = false;
  }
  w.data.confirmReplace = false;
  w.step = next;
  renderWizard();
}

function wizardStepBack() {
  const w = wizardState;
  if (!w || w.busy || w.submitting || w.step <= 1) return;
  collectWizardStep();
  w.step -= 1;
  w.error = '';
  w.data.confirmReplace = false;
  renderWizard();
}

function resetClientCaches() {
  state.accounts = [];
  state.accountsById = new Map();
  state.terms = [];
  state.taxCodes = [];
  state.customers = [];
  state.vendors = [];
  state.items = [];
  state.invoices = [];
  state.creditMemos = [];
  state.bills = [];
  state.payments = [];
  state.billPayments = [];
  state.users = [];
  importState = newImportState();
  importSeq += 1;
}

async function submitWizard() {
  const w = wizardState;
  const d = w.data;
  w.submitting = true;
  w.error = '';
  renderWizard();
  const payload = {
    name: d.name,
    legalName: d.legalName,
    address: d.address,
    adminName: d.adminName,
    adminEmail: d.adminEmail,
    adminPassword: d.adminPassword,
    fiscalYearStartMonth: Number(d.fiscalYearStartMonth),
    currency: d.currency,
    confirmReplace: !!d.confirmReplace,
  };
  if (d.openingEnabled) {
    payload.openingBalance = parseMoney(d.openingBalance);
    payload.openingAccountNumber = d.openingAccountNumber;
    payload.openingDate = d.openingDate;
  }
  try {
    const res = await api('/api/company/setup', { method: 'POST', body: payload });
    if (wizardState !== w) return;
    state.company = res.company;
    state.user = res.admin;
    state.hasUsers = true;
    renderCompanyName();
    renderUserBox();
    syncNavForRole();
    resetClientCaches();
    wizardState = null;
    toast(`${res.company.name} is ready — you're signed in as ${res.admin.email}`, 'success');
    await showTab('dashboard');
  } catch (err) {
    if (wizardState !== w) return;
    w.submitting = false;
    w.error = err.message;
    if (err.status === 409) {
      w.data.confirmReplace = false;
      await refreshWizardInfo();
    }
    renderWizard();
  }
}

// ================================================================ Auth screens
function showLogin({ next = 'dashboard', message = '' } = {}) {
  state.tab = 'auth';
  wizardState = null;
  authState = { mode: 'login', next, message, error: '', busy: false };
  $('#nav').hidden = true;
  $$('#nav button').forEach((b) => b.classList.remove('active'));
  renderAuthScreen();
}

function showBootstrapAdmin({ next = 'dashboard' } = {}) {
  state.tab = 'auth';
  wizardState = null;
  authState = { mode: 'bootstrap', next, error: '', busy: false };
  $('#nav').hidden = true;
  $$('#nav button').forEach((b) => b.classList.remove('active'));
  renderAuthScreen();
}

function renderAuthScreen() {
  const a = authState;
  if (!a) return;
  const view = $('#view');
  const company = state.company?.name || 'your company';
  if (a.mode === 'login') {
    view.innerHTML = `
      <section class="auth">
        <div class="auth-top"><button type="button" class="btn link" id="auth-back">← Back to start</button></div>
        <div class="card auth-card">
          <div class="auth-logo" aria-hidden="true">O</div>
          <h2>Sign in to OpenBooks</h2>
          <p class="muted auth-sub">${a.message ? esc(a.message) : `Enter your credentials to open the books for ${esc(company)}.`}</p>
          ${a.error ? `<div class="wizard-error" role="alert">${esc(a.error)}</div>` : ''}
          <form id="auth-form" novalidate>
            <div class="auth-fields">
              <label>Email
                <input id="auth-email" type="email" maxlength="190" autocomplete="username" required>
              </label>
              <label>Password
                <input id="auth-password" type="password" maxlength="200" autocomplete="current-password" required>
              </label>
            </div>
            <div class="auth-actions">
              <button type="submit" class="btn primary" id="auth-submit" ${a.busy ? 'disabled' : ''}>${a.busy ? 'Signing in…' : 'Sign in'}</button>
            </div>
          </form>
          <p class="muted small auth-note">No account? Ask an administrator of ${esc(company)} to add you, or go back and set up a new company.</p>
        </div>
      </section>`;
  } else {
    view.innerHTML = `
      <section class="auth">
        <div class="auth-top"><button type="button" class="btn link" id="auth-back">← Back to start</button></div>
        <div class="card auth-card">
          <div class="auth-logo" aria-hidden="true">O</div>
          <h2>Create the administrator account</h2>
          <p class="muted auth-sub">The existing books for <strong>${esc(company)}</strong> don't have any users yet. Create the first administrator to manage them — more users with different roles can be added afterwards.</p>
          ${a.error ? `<div class="wizard-error" role="alert">${esc(a.error)}</div>` : ''}
          <form id="auth-form" novalidate>
            <div class="auth-fields">
              <label>Full name
                <input id="auth-name" maxlength="120" autocomplete="name" required>
              </label>
              <label>Email
                <input id="auth-email" type="email" maxlength="190" autocomplete="username" required>
              </label>
              <label>Password (at least 8 characters)
                <input id="auth-password" type="password" maxlength="200" autocomplete="new-password" required>
              </label>
              <label>Confirm password
                <input id="auth-password2" type="password" maxlength="200" autocomplete="new-password" required>
              </label>
            </div>
            <div class="auth-actions">
              <button type="submit" class="btn primary" id="auth-submit" ${a.busy ? 'disabled' : ''}>${a.busy ? 'Creating…' : 'Create admin & continue'}</button>
            </div>
          </form>
        </div>
      </section>`;
  }
  $('#auth-back').addEventListener('click', () => { authState = null; showLanding(); });
  $('#auth-form').addEventListener('submit', submitAuthForm);
}

async function submitAuthForm(e) {
  e.preventDefault();
  const a = authState;
  if (!a || a.busy) return;
  const val = (id) => $('#' + id)?.value ?? '';
  a.error = '';
  let payload;
  if (a.mode === 'login') {
    payload = { email: val('auth-email').trim(), password: val('auth-password') };
    if (!payload.email || !payload.password) {
      a.error = 'Enter your email and password.';
      renderAuthScreen();
      return;
    }
  } else {
    payload = { name: val('auth-name').trim(), email: val('auth-email').trim(), password: val('auth-password') };
    if (!payload.name) {
      a.error = 'Enter the administrator\'s full name.';
      renderAuthScreen();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email) || payload.email.length > 190) {
      a.error = 'Enter a valid email address.';
      renderAuthScreen();
      return;
    }
    if (payload.password.length < 8) {
      a.error = 'Password must be at least 8 characters.';
      renderAuthScreen();
      return;
    }
    if (payload.password !== val('auth-password2')) {
      a.error = 'Passwords do not match.';
      renderAuthScreen();
      return;
    }
  }
  a.busy = true;
  renderAuthScreen();
  try {
    const endpoint = a.mode === 'login' ? '/api/auth/login' : '/api/auth/bootstrap';
    const res = await api(endpoint, { method: 'POST', body: payload });
    state.user = res.user;
    state.hasUsers = true;
    renderUserBox();
    syncNavForRole();
    const next = a.next;
    authState = null;
    toast(`Welcome, ${res.user.name}`, 'success');
    if (next === 'import') {
      await showTab('import');
    } else if (next === 'wizard') {
      if (isAdmin()) startCompanyWizard();
      else { toast('Only an administrator can set up a new company.', 'error'); await showTab('dashboard'); }
    } else {
      await showTab(next || 'dashboard');
    }
  } catch (err) {
    if (authState !== a) return;
    a.busy = false;
    if (a.mode === 'bootstrap' && err.status === 409) {
      showLogin({ next: a.next, message: 'Users already exist for these books. Please sign in.' });
      return;
    }
    a.error = err.message;
    renderAuthScreen();
  }
}

function bindAuthControls() {
  $('#logout-btn').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    state.user = null;
    state.hasUsers = true;
    authState = null;
    renderUserBox();
    syncNavForRole();
    showLanding();
    toast('Signed out', 'info');
  });
  $('#change-password-btn').addEventListener('click', () => {
    $('#password-form').reset();
    $('#password-dialog').showModal();
  });
  $('#password-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const currentPassword = $('#pw-current').value;
    const newPassword = $('#pw-new').value;
    const confirm = $('#pw-confirm').value;
    if (!currentPassword) { toast('Enter your current password', 'error'); return; }
    if (newPassword.length < 8) { toast('New password must be at least 8 characters', 'error'); return; }
    if (newPassword !== confirm) { toast('New passwords do not match', 'error'); return; }
    const btn = $('#pw-save');
    btn.disabled = true;
    try {
      await api('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
      $('#password-dialog').close();
      toast('Password updated', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

// ============================================================ Users & roles
function userRowHtml(u) {
  const self = state.user && u.id === state.user.id;
  const badge = ROLE_BADGE[u.role] || 'grey';
  return `<tr class="${u.isActive ? '' : 'inactive'}">
    <td><strong>${esc(u.name)}</strong>${self ? ' <span class="badge blue">You</span>' : ''}</td>
    <td class="mono small">${esc(u.email)}</td>
    <td><span class="badge ${badge}">${esc(roleLabel(u.role))}</span></td>
    <td>${u.isActive ? '<span class="badge green">Active</span>' : '<span class="badge grey">Inactive</span>'}</td>
    <td class="muted small">${u.lastLoginAt ? esc(u.lastLoginAt) : 'Never'}</td>
    <td class="actions">
      <button type="button" class="btn link small" data-user-edit="${u.id}">Edit</button>
      ${self ? '' : `<button type="button" class="btn link small" data-user-toggle="${u.id}">${u.isActive ? 'Deactivate' : 'Activate'}</button>`}
      ${self ? '' : `<button type="button" class="btn link small danger" data-user-del="${u.id}">Delete</button>`}
    </td>
  </tr>`;
}

async function renderUsers(view) {
  if (!isAdmin()) { await showTab('dashboard'); return; }
  const { users } = await api('/api/users');
  state.users = users;
  const roles = state.meta?.roles || [];
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Users &amp; Roles</h2>
        <p class="sub">People who can sign in to ${esc(state.company?.name || 'this company')} — add users and choose what each role can do.</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn primary" id="users-add">+ Add user</button>
      </div>
    </div>
    <div class="card">
      <div class="card-head">
        <h3>Users</h3>
        <span class="muted small">${plural(users.length, 'user')} · ${users.filter((u) => u.isActive).length} active</span>
      </div>
      <div class="report-table-wrap">
        <table class="table compact" id="users-table">
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th class="actions">Actions</th></tr></thead>
          <tbody>${users.map(userRowHtml).join('')}</tbody>
        </table>
      </div>
    </div>
    <div class="card">
      <h3 style="margin-bottom:10px">Role permissions</h3>
      <div class="role-matrix">
        ${roles.map((r) => `<div class="role-row">
          <span class="badge ${ROLE_BADGE[r.value] || 'grey'}">${esc(r.label)}</span>
          <span class="muted">${esc(r.description || '')}</span>
        </div>`).join('')}
      </div>
    </div>`;
  $('#users-add').addEventListener('click', () => openUserDialog(null));
  $$('[data-user-edit]', view).forEach((b) => b.addEventListener('click', () => openUserDialog(Number(b.dataset.userEdit))));
  $$('[data-user-toggle]', view).forEach((b) => b.addEventListener('click', () => toggleUserActive(Number(b.dataset.userToggle))));
  $$('[data-user-del]', view).forEach((b) => b.addEventListener('click', () => removeUser(Number(b.dataset.userDel))));
}

function updateRoleHint() {
  const role = $('#user-role').value;
  const info = roleInfo(role);
  const hint = $('#user-role-hint');
  if (hint) hint.textContent = info?.description || '';
}

function openUserDialog(userId) {
  if (!isAdmin()) return;
  editingUserId = userId || null;
  const user = userId ? state.users.find((u) => u.id === userId) : null;
  const self = !!(user && state.user && user.id === state.user.id);
  $('#user-dialog-title').textContent = user ? `Edit user — ${user.name}` : 'Add user';
  const roles = state.meta?.roles || [];
  $('#user-role').innerHTML = roles
    .map((r) => `<option value="${esc(r.value)}" ${user && user.role === r.value ? 'selected' : ''}>${esc(r.label)}</option>`)
    .join('');
  if (!user) $('#user-role').value = 'viewer';
  updateRoleHint();
  $('#user-name').value = user ? user.name : '';
  $('#user-email').value = user ? user.email : '';
  $('#user-active').checked = user ? user.isActive : true;
  $('#user-active').disabled = self;
  $('#user-active-wrap').hidden = !user;
  $('#user-password').value = '';
  $('#user-password2').value = '';
  $('#user-password-label').textContent = user ? '(leave blank to keep current)' : '*';
  $('#user-form-hint').textContent = user
    ? (self ? 'Use "Change password" in the top bar to change your own password.' : 'Set a new password to reset it; the user will be signed out everywhere.')
    : 'The new user can sign in immediately with this email and password.';
  $('#user-dialog').showModal();
}

async function submitUserForm(e) {
  e.preventDefault();
  if (!isAdmin()) return;
  const name = $('#user-name').value.trim();
  const email = $('#user-email').value.trim();
  const role = $('#user-role').value;
  const password = $('#user-password').value;
  const password2 = $('#user-password2').value;
  const isActive = $('#user-active').checked;
  const isNew = !editingUserId;
  if (!name) { toast('Enter the user\'s full name', 'error'); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Enter a valid email address', 'error'); return; }
  if (isNew && !password) { toast('Enter a password for the new user', 'error'); return; }
  if (password) {
    if (password.length < 8) { toast('Password must be at least 8 characters', 'error'); return; }
    if (password !== password2) { toast('Passwords do not match', 'error'); return; }
  }
  const btn = $('#user-save');
  btn.disabled = true;
  try {
    if (isNew) {
      await api('/api/users', { method: 'POST', body: { name, email, password, role } });
      toast(`User ${name} created`, 'success');
    } else {
      const body = { name, email, role, isActive };
      if (password) body.password = password;
      const res = await api(`/api/users/${editingUserId}`, { method: 'PUT', body });
      toast(`User ${res.name} updated`, 'success');
      if (editingUserId === state.user.id) {
        state.user = res;
        renderUserBox();
      }
      if (editingUserId === state.user.id && password) {
        $('#user-dialog').close();
        state.user = null;
        state.hasUsers = true;
        renderUserBox();
        syncNavForRole();
        showLogin({ next: 'dashboard', message: 'Your password was changed. Please sign in again.' });
        return;
      }
    }
    $('#user-dialog').close();
    await showTab('users');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function toggleUserActive(id) {
  const user = state.users.find((u) => u.id === id);
  if (!user) return;
  try {
    await api(`/api/users/${id}`, { method: 'PUT', body: { isActive: !user.isActive } });
    toast(`${user.name} ${user.isActive ? 'deactivated' : 'activated'}`, 'success');
    await showTab('users');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function removeUser(id) {
  const user = state.users.find((u) => u.id === id);
  if (!user) return;
  if (!confirm(`Delete user ${user.name} (${user.email})? They will be signed out immediately.`)) return;
  try {
    await api(`/api/users/${id}`, { method: 'DELETE' });
    toast(`User ${user.name} deleted`, 'success');
    await showTab('users');
  } catch (err) {
    toast(err.message, 'error');
  }
}

function bindUserDialogs() {
  $('#user-form').addEventListener('submit', submitUserForm);
  $('#user-role').addEventListener('change', updateRoleHint);
}

// ================================================= SP6: bank reconciliation UI
const AUDIT_ACTION_BADGE = {
  setup: 'purple', restore: 'amber', reconcile: 'green', import: 'blue', apply: 'blue',
  login: 'grey', logout: 'grey', change_password: 'amber', update: 'blue', create: 'green',
  delete: 'red', void: 'red',
};

let reconcileState = {
  selected: new Set(),
  preview: null,
  history: [],
  form: { accountId: '', statementDate: todayIso(), statementBalance: '' },
  error: '',
  busy: false,
};

function reconcileTotals() {
  const p = reconcileState.preview;
  if (!p) return null;
  let selectedTotal = 0;
  let selectedCount = 0;
  for (const line of p.lines) {
    line.selected = reconcileState.selected.has(line.id);
    if (line.selected) {
      selectedTotal += line.effect;
      selectedCount += 1;
    }
  }
  const clearedBalance = p.beginningBalance + selectedTotal;
  const difference = p.statementBalance - clearedBalance;
  return {
    selectedTotal,
    selectedCount,
    clearedBalance,
    difference,
    balanced: difference === 0,
    outstandingTotal: p.bookBalance - clearedBalance,
  };
}

function updateReconcileSummary(view) {
  const p = reconcileState.preview;
  if (!p) return;
  const t = reconcileTotals();
  const set = (sel, text) => { const el = $(sel, view); if (el) el.textContent = text; };
  set('#recon-selected', money(t.selectedTotal));
  set('#recon-cleared', money(t.clearedBalance));
  set('#recon-outstanding', money(t.outstandingTotal));
  const badge = $('#recon-diff-badge', view);
  if (badge) {
    badge.className = `badge ${t.balanced ? 'green' : 'red'}`;
    badge.textContent = t.balanced ? 'Balanced' : `Off by ${money(Math.abs(t.difference))}`;
  }
  set('#recon-actions-hint', `${t.selectedCount} of ${p.lines.length} uncleared items selected`);
  const hint = $('#recon-hint', view);
  if (hint && canWrite()) {
    hint.textContent = t.balanced
      ? 'Cleared balance matches the statement ending balance. Click Complete reconciliation to record it.'
      : 'Tick the transactions that appear on the bank statement. The reconciliation can be completed when the cleared balance equals the statement ending balance.';
  }
  const btn = $('#recon-complete', view);
  if (btn) btn.disabled = !t.balanced || reconcileState.busy;
  $$('[data-recon-line]', view).forEach((cb) => {
    const row = cb.closest('tr');
    if (row) row.classList.toggle('recon-selected', cb.checked);
  });
}

function reconcilePreviewHtml(p, writable) {
  const t = reconcileTotals();
  const rows = p.lines.length
    ? p.lines.map((l) => `<tr class="${l.selected ? 'recon-selected' : ''}">
        <td><input type="checkbox" data-recon-line="${l.id}" ${l.selected ? 'checked' : ''} ${writable ? '' : 'disabled'} aria-label="Clear line ${l.id}"></td>
        <td class="mono">${esc(l.date)}</td>
        <td class="muted">#${l.entryNo}</td>
        <td><strong>${esc(l.memo || l.description || '(no memo)')}</strong>${l.reference ? ` <span class="muted small">· ${esc(l.reference)}</span>` : ''}${l.voided ? ' <span class="badge red">Voided</span>' : ''}</td>
        <td class="num">${l.debit ? money(l.debit) : ''}</td>
        <td class="num">${l.credit ? money(l.credit) : ''}</td>
      </tr>`).join('')
    : '<tr><td colspan="6" class="empty">All bank transactions up to this statement date are already cleared.</td></tr>';
  return `<div class="card recon-preview" id="recon-preview">
    <div class="card-head">
      <h3>${esc(p.account.number)} · ${esc(p.account.name)} — statement ${esc(p.statementDate)}</h3>
      <span class="badge ${t.balanced ? 'green' : 'red'}" id="recon-diff-badge">${t.balanced ? 'Balanced' : `Off by ${money(Math.abs(t.difference))}`}</span>
    </div>
    <div class="report-summary recon-summary">
      <div class="summary-item"><span>Book balance (as of date)</span><strong>${money(p.bookBalance)}</strong></div>
      <div class="summary-item"><span>Beginning cleared balance</span><strong>${money(p.beginningBalance)}</strong></div>
      <div class="summary-item"><span>Selected items</span><strong id="recon-selected">${money(t.selectedTotal)}</strong></div>
      <div class="summary-item"><span>Cleared balance</span><strong id="recon-cleared">${money(t.clearedBalance)}</strong></div>
      <div class="summary-item"><span>Statement ending balance</span><strong>${money(p.statementBalance)}</strong></div>
      <div class="summary-item"><span>Outstanding (book − cleared)</span><strong id="recon-outstanding">${money(t.outstandingTotal)}</strong></div>
    </div>
    <p class="muted small recon-help" id="recon-hint">${writable
      ? (t.balanced
        ? 'Cleared balance matches the statement ending balance. Click Complete reconciliation to record it.'
        : 'Tick the transactions that appear on the bank statement. The reconciliation can be completed when the cleared balance equals the statement ending balance.')
      : 'Read-only role: you can preview the reconciliation, but only an Admin, Accountant or Bookkeeper can complete it.'}</p>
    <div class="report-table-wrap">
      <table class="table compact recon-table">
        <thead><tr><th style="width:36px"></th><th style="width:96px">Date</th><th style="width:66px">Entry</th><th>Description / memo</th><th class="num" style="width:110px">Deposit</th><th class="num" style="width:110px">Withdrawal</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="recon-actions">
      <span class="muted small" id="recon-actions-hint">${t.selectedCount} of ${p.lines.length} uncleared items selected</span>
      ${writable ? `<button type="button" class="btn primary" id="recon-complete" ${t.balanced ? '' : 'disabled'}>Complete reconciliation</button>` : ''}
    </div>
  </div>`;
}

async function renderReconcile(view) {
  await loadAccounts();
  const bankAccounts = state.accounts.filter((a) => a.isActive && a.type === 'asset' && a.subtype === 'bank');
  const { reconciliations } = await api('/api/reconciliations');
  if (!view.isConnected) return;
  const st = reconcileState;
  st.history = reconciliations;
  if (st.form.accountId && !bankAccounts.some((a) => String(a.id) === String(st.form.accountId))) st.form.accountId = '';
  if (!st.form.accountId && bankAccounts.length) st.form.accountId = String(bankAccounts[0].id);
  const writable = canWrite();
  const p = st.preview;
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Bank Reconciliation</h2>
        <p class="sub">Match bank statement ending balances against cleared transactions in your books</p>
      </div>
    </div>
    ${st.error ? `<div class="card error-card"><strong>Reconciliation problem</strong><p style="margin-top:6px">${esc(st.error)}</p></div>` : ''}
    ${!bankAccounts.length ? '<div class="card empty">No active bank accounts. Add an asset account with detail type Bank in Chart of Accounts first.</div>' : `
    <div class="card">
      <div class="card-head">
        <h3>Start a reconciliation</h3>
        <span class="muted small">Enter the ending balance shown on the bank statement</span>
      </div>
      <form id="recon-form" novalidate>
        <div class="form-grid recon-form-grid">
          <label>Bank account
            <select id="recon-account">
              ${bankAccounts.map((a) => `<option value="${a.id}" ${String(a.id) === String(st.form.accountId) ? 'selected' : ''}>${esc(a.number)} · ${esc(a.name)}</option>`).join('')}
            </select>
          </label>
          <label>Statement date
            <input type="date" id="recon-date" value="${esc(st.form.statementDate)}">
          </label>
          <label>Statement ending balance
            <input id="recon-balance" inputmode="decimal" placeholder="0.00" autocomplete="off" value="${esc(st.form.statementBalance)}">
          </label>
          <div class="recon-form-actions">
            <button type="submit" class="btn primary" id="recon-load" ${st.busy ? 'disabled' : ''}>${st.busy ? 'Loading…' : (p ? 'Reload statement' : 'Load statement')}</button>
          </div>
        </div>
      </form>
    </div>
    ${p ? reconcilePreviewHtml(p, writable) : ''}`}
    <div class="card">
      <div class="card-head">
        <h3>Reconciliation history</h3>
        <span class="muted small">${plural(st.history.length, 'completed reconciliation')}</span>
      </div>
      ${st.history.length ? `<div class="report-table-wrap"><table class="table compact">
        <thead><tr><th>Statement date</th><th>Account</th><th class="num">Statement balance</th><th class="num">Cleared items</th><th>Completed</th><th class="actions"></th></tr></thead>
        <tbody>${st.history.map((r) => `<tr>
          <td class="mono">${esc(r.statementDate)}</td>
          <td><span class="mono">${esc(r.accountNumber)}</span> · ${esc(r.accountName)}</td>
          <td class="num">${money(r.statementBalance)}</td>
          <td class="num">${r.clearedCount ?? '—'}</td>
          <td class="muted small">${esc(r.completedAt || '')}${r.completedByName ? ` · ${esc(r.completedByName)}` : ''}</td>
          <td class="actions">${writable ? `<button type="button" class="btn link small danger" data-del-recon="${r.id}" data-recon-date="${esc(r.statementDate)}">Delete</button>` : ''}</td>
        </tr>`).join('')}</tbody>
      </table></div>` : '<div class="empty">No bank reconciliations completed yet.</div>'}
    </div>`;

  const form = $('#recon-form', view);
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const accountId = Number($('#recon-account', view).value);
      const statementDate = $('#recon-date', view).value;
      const raw = $('#recon-balance', view).value.trim();
      st.form = { accountId: String(accountId || ''), statementDate, statementBalance: raw };
      const cents = parseMoney(raw);
      if (!raw || !Number.isFinite(cents)) {
        st.error = 'Enter a valid statement ending balance (e.g. 2500.00).';
        st.preview = null;
        st.selected = new Set();
        await renderReconcile(view);
        return;
      }
      st.busy = true;
      st.error = '';
      await renderReconcile(view);
      try {
        const preview = await api('/api/reconciliations/preview', {
          method: 'POST',
          body: { accountId, statementDate, statementBalance: cents, clearedLineIds: [] },
        });
        st.preview = preview;
        st.selected = new Set(preview.selectedLineIds || []);
      } catch (err) {
        st.error = err.message;
        st.preview = null;
        st.selected = new Set();
      } finally {
        st.busy = false;
      }
      if (view.isConnected) await renderReconcile(view);
    });
  }

  $$('[data-recon-line]', view).forEach((cb) => cb.addEventListener('change', () => {
    const id = Number(cb.dataset.reconLine);
    if (cb.checked) st.selected.add(id); else st.selected.delete(id);
    updateReconcileSummary(view);
  }));

  $('#recon-complete', view)?.addEventListener('click', async () => {
    const current = st.preview;
    if (!current || st.busy) return;
    const t = reconcileTotals();
    if (!t.balanced) return;
    st.busy = true;
    st.error = '';
    const btn = $('#recon-complete', view);
    if (btn) { btn.disabled = true; btn.textContent = 'Completing…'; }
    try {
      const res = await api('/api/reconciliations', {
        method: 'POST',
        body: {
          accountId: current.account.id,
          statementDate: current.statementDate,
          statementBalance: current.statementBalance,
          clearedLineIds: [...st.selected],
        },
      });
      const r = res.reconciliation;
      toast(`Reconciliation completed — ${r.accountNumber} ${r.accountName}, statement ${r.statementDate} (${money(r.statementBalance)})`, 'success');
      st.preview = null;
      st.selected = new Set();
      st.form.statementBalance = '';
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      st.busy = false;
    }
    if (view.isConnected) await renderReconcile(view);
  });

  $$('[data-del-recon]', view).forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm(`Delete the reconciliation for statement date ${btn.dataset.reconDate}? Its cleared items become uncleared again.`)) return;
    try {
      await api(`/api/reconciliations/${btn.dataset.delRecon}`, { method: 'DELETE' });
      toast('Reconciliation deleted', 'success');
      st.preview = null;
      st.selected = new Set();
    } catch (err) {
      toast(err.message, 'error');
    }
    if (view.isConnected) await renderReconcile(view);
  }));
}

// ============================================================== SP6: audit log
async function renderAudit(view) {
  if (!['admin', 'accountant'].includes(state.user?.role)) { await showTab('dashboard'); return; }
  const data = await api('/api/audit-log?limit=300');
  if (!view.isConnected) return;
  const entries = data.entries || [];
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Audit Log</h2>
        <p class="sub">Chronological record of changes — who did what and when. Showing the latest ${entries.length} of ${data.total} entries.</p>
      </div>
      <div class="head-actions">
        <input id="audit-search" class="search" placeholder="Search audit log…" autocomplete="off">
      </div>
    </div>
    <div class="card table-card">
      ${entries.length === 0 ? '<div class="empty">No audit entries yet.</div>' : `
      <table class="table compact" id="audit-table">
        <thead><tr><th style="width:150px">When</th><th>User</th><th style="width:120px">Action</th><th style="width:150px">Entity</th><th>Summary</th></tr></thead>
        <tbody>${entries.map((e) => `<tr data-search="${esc(`${e.userName} ${e.userEmail} ${e.action} ${e.entityType} ${e.summary}`.toLowerCase())}">
          <td class="mono small">${esc(e.createdAt || '')}</td>
          <td><strong>${esc(e.userName || 'System')}</strong>${e.userEmail ? `<br><span class="muted small">${esc(e.userEmail)}</span>` : ''}</td>
          <td><span class="badge ${AUDIT_ACTION_BADGE[e.action] || 'grey'}">${esc(e.action)}</span></td>
          <td>${e.entityType ? `<span class="mono small">${esc(e.entityType)}${e.entityId ? ` #${esc(e.entityId)}` : ''}</span>` : '—'}</td>
          <td>${esc(e.summary)}</td>
        </tr>`).join('')}</tbody>
      </table>`}
    </div>`;
  applySearch('audit-search', 'audit-table');
}

// ============================================================ SP6: attachments
const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_ENTITY_LABELS = {
  journal_entry: 'Journal entry', invoice: 'Invoice', credit_memo: 'Credit memo', bill: 'Bill',
  payment: 'Payment', bill_payment: 'Bill payment', customer: 'Customer', vendor: 'Vendor', item: 'Item',
};

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`Could not read "${file.name}"`));
    reader.readAsDataURL(file);
  });
}

function bindAttachments() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-attachments]');
    if (!btn) return;
    const [entityType, rawId] = String(btn.dataset.attachments || '').split(':');
    const entityId = Number(rawId);
    if (!entityType || !entityId) return;
    e.preventDefault();
    openAttachmentsDialog(entityType, entityId, btn.dataset.attachmentsLabel || '');
  });
}

async function openAttachmentsDialog(entityType, entityId, label) {
  const dlg = $('#view-dialog');
  if (dlg?.open) dlg.close();
  const title = label || `${ATTACHMENT_ENTITY_LABELS[entityType] || entityType} #${entityId}`;
  showViewDialog(`
    <div class="view-head">
      <div>
        <h2>Attachments</h2>
        <div class="view-meta"><span>${esc(title)}</span></div>
      </div>
    </div>
    <div id="attach-area"><div class="loading">Loading…</div></div>
    <div class="dialog-actions">
      <button type="button" class="btn ghost" data-view-close>Close</button>
    </div>`);
  const body = $('#view-body');
  const writable = canWrite();

  async function refresh() {
    const area = $('#attach-area', body);
    if (!area) return;
    try {
      const data = await api(`/api/attachments?entityType=${encodeURIComponent(entityType)}&entityId=${encodeURIComponent(entityId)}`);
      const list = data.attachments || [];
      area.innerHTML = `
        <div class="attach-list">
          ${list.length ? list.map((a) => `<div class="attach-row">
            <div class="attach-info">
              <a class="attach-name" href="${esc(a.downloadUrl)}" download="${esc(a.filename)}">${esc(a.filename)}</a>
              <div class="muted small">${formatBytes(a.sizeBytes)}${a.uploadedByName ? ` · uploaded by ${esc(a.uploadedByName)}` : ''}${a.createdAt ? ` · ${esc(a.createdAt)}` : ''}</div>
            </div>
            ${writable ? `<button type="button" class="btn link danger" data-del-attachment="${a.id}" data-attachment-name="${esc(a.filename)}">Remove</button>` : ''}
          </div>`).join('') : '<div class="empty">No attachments yet.</div>'}
        </div>
        ${writable ? `
        <div class="attach-upload">
          <input type="file" id="attach-input" multiple>
          <button type="button" class="btn primary" id="attach-upload-btn">Upload files</button>
          <span class="muted small">Up to 5 MB per file · 20 attachments per item</span>
        </div>` : '<p class="muted small">Read-only role — you can view and download attachments, but not upload or remove them.</p>'}`;

      $$('[data-del-attachment]', area).forEach((btn) => btn.addEventListener('click', async () => {
        if (!confirm(`Remove attachment "${btn.dataset.attachmentName}"? This cannot be undone.`)) return;
        try {
          await api(`/api/attachments/${btn.dataset.delAttachment}`, { method: 'DELETE' });
          toast('Attachment removed', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
        await refresh();
      }));

      const input = $('#attach-input', area);
      const uploadBtn = $('#attach-upload-btn', area);
      if (uploadBtn) uploadBtn.addEventListener('click', async () => {
        const files = [...(input?.files || [])];
        if (!files.length) { toast('Choose one or more files first', 'error'); return; }
        uploadBtn.disabled = true;
        uploadBtn.textContent = 'Uploading…';
        let ok = 0;
        let failed = '';
        for (const file of files) {
          if (file.size === 0) { failed = `"${file.name}" is empty`; continue; }
          if (file.size > ATTACHMENT_MAX_BYTES) { failed = `"${file.name}" is larger than 5 MB`; continue; }
          try {
            const dataBase64 = await fileToBase64(file);
            await api('/api/attachments', {
              method: 'POST',
              body: {
                entityType, entityId, filename: file.name,
                mimeType: file.type || 'application/octet-stream', dataBase64,
              },
            });
            ok += 1;
          } catch (err) {
            failed = err.message;
            break;
          }
        }
        if (ok) toast(`${plural(ok, 'attachment')} uploaded`, 'success');
        if (failed) toast(failed, 'error');
        await refresh();
      });
    } catch (err) {
      area.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
    }
  }
  await refresh();
}

init();
