import { UploadSummary, ReviewProgress } from './workflow.js';
import { html, useState, useRef, api, useData, money, shortDate, today, go, href, plural, Icon, toast, guard, Modal, Field, confirmDialog, CategorySelect, CatChip, Empty, Segmented, RangeMenu, TYPE_ORDER } from './lib.js';

const ACCOUNT_TYPES = { checking: 'Checking', savings: 'Savings', credit_card: 'Credit card', cash: 'Cash', loan: 'Loan' };
const acct = (a) => `${a.name}${a.last4 ? ' ••' + a.last4 : ''}`;

// =====================================================================
// Accounts
// =====================================================================
export function AccountModal({ bid, account, canDelete = false, onClose, onSaved }) {
  const [f, setF] = useState(account ? { ...account, opening_balance: account.opening_manual ? (account.opening_balance / 100).toFixed(2) : '' } : { name: '', institution: '', type: 'checking', last4: '', opening_balance: '', opening_date: '' });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    setBusy(true);
    const r = await guard(() => (account ? api(`/b/${bid}/accounts/${account.id}`, { method: 'PATCH', body: f }) : api(`/b/${bid}/accounts`, { method: 'POST', body: f })));
    setBusy(false);
    if (r) { toast(account ? 'Account updated' : 'Account added'); onSaved(); onClose(); }
  };
  const del = async () => {
    if (!(await confirmDialog({ title: `Delete ${account.name}?`, body: `This removes the account, its ${plural(account.txnCount, 'transaction')} and its statements from these books. A backup is saved first.`, confirmLabel: 'Delete account', danger: true, typeToConfirm: account.txnCount ? account.name : undefined }))) return;
    const r = await guard(() => api(`/b/${bid}/accounts/${account.id}`, { method: 'DELETE' }));
    if (r) { toast('Account deleted'); onSaved(); onClose(); }
  };
  return html`<${Modal} title=${account ? 'Edit account' : 'Add account'} onClose=${onClose}>
    <div class="modal-body">
      <${Field} label="Account name"><input data-autofocus value=${f.name} onInput=${set('name')} placeholder="Business Checking" /><//>
      <div class="row2">
        <${Field} label="Bank"><input value=${f.institution} onInput=${set('institution')} placeholder="Chase" /><//>
        <${Field} label="Last 4 digits" hint="Matches statements to this account"><input value=${f.last4} onInput=${set('last4')} maxlength="4" inputmode="numeric" placeholder="1234" /><//>
      </div>
      <${Field} label="Type" hint=${f.type === 'credit_card' || f.type === 'loan' ? 'Shown under Liabilities. A balance you owe is negative.' : undefined}><select value=${f.type} onChange=${set('type')}>${Object.entries(ACCOUNT_TYPES).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
      <div class="row2">
        <${Field} label="Opening balance" hint="Empty = the first statement's beginning balance"><input value=${f.opening_balance} onInput=${set('opening_balance')} placeholder="Automatic" inputmode="decimal" /><//>
        <${Field} label="At the start of" hint="The balance before that day's activity"><input type="date" value=${f.opening_date || ''} onInput=${set('opening_date')} /><//>
      </div>
    </div>
    <div class="modal-foot">
      ${account && canDelete && html`<button class="btn danger-text" onClick=${del}>Delete account</button>`}
      <span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !f.name.trim()} onClick=${save}>${account ? 'Save' : 'Add account'}</button>
    </div>
  <//>`;
}

export function Accounts({ ctx }) {
  const { bid, biz, businesses, reloadAll } = ctx;
  const [edit, setEdit] = useState(null);
  return html`
    <div class="toolbar">
      <div class="stat"><span class="muted">Total balance</span><b>${money(biz.balance)}</b></div>
      <span class="spacer" />
      ${ctx.can('upload_documents') && html`<button class="btn" onClick=${() => go(bid, 'documents')}><${Icon} name="upload" size=${14} />Upload statements</button>`}
      ${ctx.can('manage_accounts') && html`<button class="btn" onClick=${() => setEdit({})}><${Icon} name="plus" size=${14} />Add account</button>`}
    </div>
    ${biz.accounts.length === 0 ? html`<${Empty} icon="wallet" title="No accounts yet">Upload a bank statement and its account is created for you, or add one by hand (for example “Cash”).<//>` : html`
    <div class="table-wrap"><table class="table">
      <thead><tr><th>Account</th><th>Bank</th><th>Type</th><th>Last activity</th><th class="num">Transactions</th><th class="num">Balance</th></tr></thead>
      <tbody>${biz.accounts.map((a) => html`<tr key=${a.id} class=${ctx.can('manage_accounts') ? 'click' : ''} onClick=${ctx.can('manage_accounts') ? () => setEdit(a) : undefined}>
        <td><b>${a.name}</b>${a.last4 && html` <span class="muted">••${a.last4}</span>`}</td>
        <td>${a.institution || '—'}</td><td>${ACCOUNT_TYPES[a.type] || a.type}</td>
        <td>${a.lastDate ? shortDate(a.lastDate) : '—'}</td>
        <td class="num"><a href=${href(bid, 'transactions', { account: a.id })} onClick=${(e) => e.stopPropagation()}>${a.txnCount}</a></td>
        <td class="num amt">${money(a.balance)}</td>
      </tr>`)}</tbody>
    </table></div>`}
    ${businesses.length > 1 && html`
      <h3 class="section-title">All businesses</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>Business</th><th class="num">Accounts</th><th class="num">Transactions</th><th class="num">Needs review</th><th class="num">Balance</th></tr></thead>
        <tbody>${businesses.map((b) => html`<tr key=${b.id} class="click" onClick=${() => go(b.id, 'accounts')}>
          <td><span class="avatar sm" style=${{ background: b.color }}>${b.name[0]}</span> <b>${b.name}</b>${b.id === bid && html` <span class="badge">Current</span>`}</td>
          <td class="num">${b.accounts.length}</td><td class="num">${b.txnCount}</td><td class="num">${b.reviewCount || '—'}</td><td class="num amt">${money(b.balance)}</td>
        </tr>`)}</tbody>
      </table></div>`}
    ${edit && html`<${AccountModal} bid=${bid} account=${edit.id ? edit : null} canDelete=${(!edit.txnCount || ctx.can('edit_transactions')) && (!edit.statementCount || ctx.can('delete_documents'))} onClose=${() => setEdit(null)} onSaved=${reloadAll} />`}`;
}

// =====================================================================
// Categories
// =====================================================================
function CategoryModal({ ctx, init, onClose }) {
  const { bid, types, cats, reloadAll } = ctx;
  const [f, setF] = useState({ name: init.name || '', description: init.description || '', type: init.type || 'expense', parent_id: init.parent_id || '' });
  const [busy, setBusy] = useState(false);
  const editing = !!init.id;
  const tops = cats.filter((c) => !c.parent_id && c.type === f.type && !c.system);
  const save = async () => {
    setBusy(true);
    const r = await guard(() => (editing ? api(`/b/${bid}/categories/${init.id}`, { method: 'PATCH', body: f }) : api(`/b/${bid}/categories`, { method: 'POST', body: { ...f, parent_id: f.parent_id || null } })));
    setBusy(false);
    if (r) { toast(editing ? 'Category updated' : 'Category added'); reloadAll(); onClose(); }
  };
  return html`<${Modal} title=${editing ? 'Edit category' : 'Add category'} onClose=${onClose}>
    <div class="modal-body">
      <${Field} label="Name"><input data-autofocus value=${f.name} onInput=${(e) => setF({ ...f, name: e.target.value })} onKeyDown=${(e) => e.key === 'Enter' && f.name.trim() && save()} /><//>
      ${!editing && html`<div class="row2">
        <${Field} label="Report section" hint="Where it shows up in the reports"><select value=${f.type} onChange=${(e) => setF({ ...f, type: e.target.value, parent_id: '' })}>${TYPE_ORDER.map((t) => html`<option value=${t}>${types[t]}</option>`)}</select><//>
        <${Field} label="Inside"><select value=${f.parent_id} onChange=${(e) => setF({ ...f, parent_id: e.target.value })}><option value="">Top level</option>${tops.map((c) => html`<option value=${c.id}>${c.name}</option>`)}</select><//>
      </div>`}
      <${Field} label="Description"><input value=${f.description} onInput=${(e) => setF({ ...f, description: e.target.value })} placeholder="What belongs here?" /><//>
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !f.name.trim()} onClick=${save}>${editing ? 'Save' : 'Add category'}</button></div>
  <//>`;
}

export function Categories({ ctx }) {
  const { bid, cats, types, reloadAll, uncategorized } = ctx;
  const [modal, setModal] = useState(null);
  const [q, setQ] = useState('');
  const total = cats.reduce((s, c) => s + c.count, 0) + (uncategorized?.n || 0);
  const del = async (c) => {
    let force = '';
    if (c.count) {
      if (!(await confirmDialog({ title: `Delete “${c.name}”?`, body: `${plural(c.count, 'transaction')} use this category. They will become uncategorized, and any rule that points to it will be deleted.`, confirmLabel: 'Delete category', danger: true }))) return;
      force = '?force=1';
    }
    const attempt = (suffix) => api(`/b/${bid}/categories/${c.id}${suffix}`, { method: 'DELETE' });
    const r = await guard(async () => {
      try { return await attempt(force); }
      catch (e) {
        if (e.status !== 409 || force) throw e;
        if (!(await confirmDialog({ title: `Delete “${c.name}”?`, body: e.message, confirmLabel: 'Delete category', danger: true }))) return null;
        return attempt('?force=1');
      }
    });
    if (r) { toast('Category deleted'); reloadAll(); }
  };
  const match = (c) => !q || c.name.toLowerCase().includes(q.toLowerCase()) || (c.description || '').toLowerCase().includes(q.toLowerCase());
  const row = (c, sub) => html`<tr key=${c.id} class="hover-actions">
    <td class=${sub ? 'indent' : ''}>${sub ? c.name : html`<b>${c.name}</b>`}${c.system ? html` <span class="badge">Automatic</span>` : ''}</td>
    <td class="muted desc-col">${c.description}</td>
    <td class="num muted">${total && c.count ? ((c.count / total) * 100).toFixed(1) + '%' : '—'}</td>
    <td class="num">${c.count ? html`<a href=${href(bid, 'transactions', { exact_category: c.id })}>${c.count}</a>` : html`<span class="muted">0</span>`}</td>
    <td class="num amt">${c.total ? money(c.total) : html`<span class="muted">—</span>`}</td>
    <td class="actions">
      ${ctx.can('manage_categories') && !sub && !c.system && html`<button class="iconbtn" title="Add a subcategory" aria-label=${`Add a subcategory to ${c.name}`} onClick=${() => setModal({ type: c.type, parent_id: c.id })}><${Icon} name="plus" size=${14} /></button>`}
      ${ctx.can('manage_categories') && !c.system && html`<button class="iconbtn" title="Rename" aria-label=${`Rename ${c.name}`} onClick=${() => setModal(c)}><${Icon} name="pencil" size=${14} /></button>`}
      ${ctx.can('manage_categories') && !c.system && c.key !== 'transfer' && (!c.hasTxnDependencies || ctx.can('edit_transactions')) && (!c.hasRuleDependencies || ctx.can('manage_rules')) && html`<button class="iconbtn" title="Delete" aria-label=${`Delete ${c.name}`} onClick=${() => del(c)}><${Icon} name="trash" size=${14} /></button>`}
    </td>
  </tr>`;
  const sections = TYPE_ORDER.map((type) => {
    const body = cats.filter((c) => c.type === type && !c.parent_id).flatMap((t) => { const kids = cats.filter((c) => c.parent_id === t.id && (match(c) || match(t))); return match(t) || kids.length ? [row(t, false), ...kids.map((k) => row(k, true))] : []; });
    return body.length ? html`<tbody key=${type}><tr class="group-row"><td colspan="6">${types[type]}</td></tr>${body}</tbody>` : null;
  });
  return html`
    <div class="toolbar">
      <div class="search"><${Icon} name="search" size=${14} /><input placeholder="Search categories" aria-label="Search categories" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
      <span class="spacer" />${ctx.can('manage_categories') && html`<button class="btn" onClick=${() => setModal({})}><${Icon} name="plus" size=${14} />Add category</button>`}
    </div>
    <div class="table-wrap fill"><table class="table cats">
      <thead><tr><th>Transaction category</th><th>Description</th><th class="num">%</th><th class="num">Transactions</th><th class="num">Net amount</th><th /></tr></thead>
      ${sections}
      ${uncategorized?.n > 0 && !q && html`<tbody><tr class="group-row"><td colspan="6">Not categorized</td></tr><tr><td><b>Uncategorized</b></td><td class="muted">Transactions waiting for a category</td><td class="num muted">${((uncategorized.n / total) * 100).toFixed(1)}%</td><td class="num"><a href=${href(bid, 'transactions', { category: 'none' })}>${uncategorized.n}</a></td><td class="num amt">${money(uncategorized.s)}</td><td /></tr></tbody>`}
    </table></div>
    ${sections.every((x) => !x) && html`<${Empty} icon="tag" title="No category matches">Try another word, or add the category you need.<//>`}
    ${modal && html`<${CategoryModal} ctx=${ctx} init=${modal} onClose=${() => setModal(null)} />`}`;
}

// =====================================================================
// Documents
// =====================================================================
export async function uploadFiles(bid, files, accountId, flip, reviewAll = true) {
  const results = [];
  for (const f of files) {
    try {
      const q = new URLSearchParams({ filename: f.name }); if (accountId) q.set('account', accountId); if (flip) q.set('flip', '1'); if (reviewAll) q.set('reviewAll', '1');
      results.push(await api(`/b/${bid}/documents?${q}`, { method: 'POST', raw: f }));
    } catch (e) { results.push({ filename: f.name, error: e.message }); }
  }
  return results;
}

export function UploadResults({ results }) {
  return html`<div class="upload-results" role="status">${results.map((r, i) => html`<div key=${i} class=${'upload-result ' + (r.error ? 'err' : r.reconciled !== true || r.warnings?.length ? 'warn' : 'ok')}>
    <${Icon} name=${r.error || r.reconciled === false ? 'alert' : 'check'} />
    <div><b>${r.filename}</b>
      ${r.error ? html`<div>${r.error}</div>` : html`<div>${plural(r.added, 'transaction')} added to ${acct(r.account)} · ${shortDate(r.periodStart)} – ${shortDate(r.periodEnd)}${r.skipped ? ` · ${plural(r.skipped, 'duplicate')} skipped` : ''}
        · ${r.reconciled === true ? 'Matches the bank totals to the cent' : r.reconciled === false ? 'Does NOT match the bank totals' : 'Could not be checked against bank totals'}</div>
        ${(r.checks || []).filter((c) => c.ok === false).map((c) => html`<div class="small">${c.name}: ${c.detail}</div>`)}
        ${(r.warnings || []).map((w) => html`<div class="small">${w}</div>`)}`}
    </div>
  </div>`)}</div>`;
}

export function Dropzone({ ctx, onDone }) {
  const { bid, biz } = ctx;
  const [busy, setBusy] = useState(null);
  const [over, setOver] = useState(false);
  const [account, setAccount] = useState('');
  const [flip, setFlip] = useState(false);
  const [reviewAll, setReviewAll] = useState(true);
  const input = useRef();
  const handle = async (list) => {
    const files = [...list]; if (!files.length || busy) return;
    setBusy(files.length);
    const r = await uploadFiles(bid, files, account, flip, reviewAll);
    setBusy(null); ctx.uploadComplete(r, bid);
  };
  if (!ctx.can('upload_documents')) return null;
  return html`<div>
    <div class=${'dropzone' + (over ? ' over' : '') + (busy ? ' busy' : '')} onDragOver=${(e) => { e.preventDefault(); setOver(true); }} onDragLeave=${() => setOver(false)}
      onDrop=${(e) => { e.preventDefault(); setOver(false); handle(e.dataTransfer.files); }} onClick=${() => !busy && input.current.click()} onKeyDown=${(e) => (e.key === 'Enter' || e.key === ' ') && !busy && (e.preventDefault(), input.current.click())} role="button" tabindex="0" aria-label="Upload bank statements">
      <input ref=${input} type="file" multiple accept=".pdf,.csv,.txt,.tsv" hidden onChange=${(e) => { handle(e.target.files); e.target.value = ''; }} />
      <div class="dropzone-icon"><${Icon} name="upload" size=${20} /></div>
      <div><b>${busy ? `Reading ${plural(busy, 'file')}…` : 'Drop bank statements here, or click to choose'}</b>
      <div class="muted">PDF statements or CSV exports, several at once. Chase PDFs are checked to the cent; CSV files are checked when they include a balance column.</div></div>
    </div>
    <div class="dropzone-opts">
      <label class="check inline"><input type="checkbox" checked=${reviewAll} onChange=${(e) => setReviewAll(e.target.checked)} />Review every imported transaction (recommended)</label>
      ${biz.accounts.length > 1 && html`<label>For files that do not name their account, use <select value=${account} onChange=${(e) => setAccount(e.target.value)}><option value="">(ask me)</option>${biz.accounts.map((a) => html`<option value=${a.id}>${acct(a)}</option>`)}</select></label>`}
      <label class="check inline" title="Some card exports (American Express, Discover, Capital One) list purchases as positive amounts. Tick this for those CSV files so purchases come in as money out."><input type="checkbox" checked=${flip} onChange=${(e) => setFlip(e.target.checked)} />Reverse the signs in CSV files (card exports that show purchases as positive)</label>
    </div>

  </div>`;
}

export function Documents({ ctx }) {
  const { bid, reloadAll } = ctx;
  const [docs, reload] = useData(() => api(`/b/${bid}/documents`), [bid, ctx.version]);
  const [detail, setDetail] = useState(null);
  const del = async (d) => {
    if (!(await confirmDialog({ title: `Delete ${d.filename}?`, body: `Its ${plural(d.txn_count, 'transaction')} leave the books too, along with any categories and notes you set on them.`, confirmLabel: 'Delete document', danger: true }))) return;
    const r = await guard(() => api(`/b/${bid}/documents/${d.id}`, { method: 'DELETE' }));
    if (r) { toast('Document deleted'); reload(); reloadAll(); }
  };
  const status = (d) => (d.reconciled === 1 ? html`<span class="badge ok"><${Icon} name="check" size=${12} />Reconciled</span>` : d.reconciled === 0 ? html`<span class="badge err"><${Icon} name="alert" size=${12} />Does not match</span>` : html`<span class="badge">Not verified</span>`);
  return html`
    <div class="pad"><${UploadSummary} ctx=${ctx} /><${Dropzone} ctx=${ctx} onDone=${() => { reload(); reloadAll(); }} /><${ReviewProgress} ctx=${ctx} /></div>
    ${!docs ? html`<div class="loading">Loading…</div>` : docs.length === 0 ? html`<${Empty} icon="folder" title="No documents yet">Imported statements appear here alongside their transactions.<//>` : html`
    <div class="table-wrap"><table class="table">
      <thead><tr><th>Document</th><th>Account</th><th>Period</th><th class="num">Beginning</th><th class="num">Ending</th><th class="num">Transactions</th><th>Checked against bank</th><th /></tr></thead>
      <tbody>${docs.map((d) => html`<tr key=${d.id} class="hover-actions">
        <td><a class="doc" href=${`/api/b/${bid}/documents/${d.id}/file`} target="_blank" rel="noopener"><${Icon} name="file" size=${15} />${d.filename}</a>${d.gap && html`<div class="warn-text small"><${Icon} name="alert" size=${12} />${d.gap}</div>`}</td>
        <td class="nowrap">${d.account_name}${d.account_last4 ? html` <span class="muted">••${d.account_last4}</span>` : ''}</td>
        <td class="nowrap">${shortDate(d.period_start)} – ${shortDate(d.period_end)}</td>
        <td class="num">${d.beginning_balance == null ? '—' : money(d.beginning_balance)}</td>
        <td class="num">${d.ending_balance == null ? '—' : money(d.ending_balance)}</td>
        <td class="num"><a href=${href(bid, 'transactions', { statement: d.id })}>${d.txn_count}</a></td>
        <td><button class="linkbtn" title="See the checks" onClick=${() => setDetail(d)}>${status(d)}</button></td>
        <td class="actions">${ctx.can('delete_documents') && html`<button class="iconbtn" title="Delete" aria-label=${`Delete ${d.filename}`} onClick=${() => del(d)}><${Icon} name="trash" size=${14} /></button>`}</td>
      </tr>`)}</tbody>
    </table></div>`}
    ${detail && html`<${Modal} title="How this statement was checked" onClose=${() => setDetail(null)}>
      <div class="modal-body">
        <p class="muted">${detail.filename} · ${shortDate(detail.period_start)} – ${shortDate(detail.period_end)}</p>
        <ul class="checks">${detail.checks.map((c) => html`<li class=${c.ok ? 'ok' : c.ok === false ? 'err' : ''}><${Icon} name=${c.ok ? 'check' : c.ok === false ? 'alert' : 'info'} size=${15} /><div><b>${c.name}</b><div class="muted">${c.detail}</div></div></li>`)}</ul>
      </div>
      <div class="modal-foot"><span class="spacer" /><button class="btn primary" onClick=${() => setDetail(null)}>Done</button></div>
    <//>`}`;
}

// =====================================================================
// Rules
// =====================================================================
const FIELD_LABEL = { payee: 'Payee', description: 'Bank description', method: 'Payment method' };
const OP_LABEL = { contains: 'contains', equals: 'is exactly', starts: 'starts with', regex: 'matches pattern' };
const DIR_LABEL = { any: 'In or out', in: 'Money in', out: 'Money out' };

function RuleModal({ ctx, rule, onClose, onSaved }) {
  const { bid, cats, types } = ctx;
  const [f, setF] = useState(rule ? { field: rule.field, op: rule.op, pattern: rule.pattern, direction: rule.direction, category_id: rule.category_id, needs_review: !!rule.needs_review, note: rule.note || '' } : { field: 'payee', op: 'contains', pattern: '', direction: 'any', category_id: '', needs_review: false, note: '' });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const save = async () => {
    setBusy(true);
    const r = await guard(() => (rule ? api(`/b/${bid}/rules/${rule.id}`, { method: 'PATCH', body: f }) : api(`/b/${bid}/rules`, { method: 'POST', body: f })));
    setBusy(false);
    if (r) { toast(`Rule saved · ${plural(r.changed, 'transaction')} updated`); onSaved(); onClose(); }
  };
  return html`<${Modal} title=${rule ? 'Edit rule' : 'Add rule'} onClose=${onClose}>
    <div class="modal-body">
      <div class="row2">
        <${Field} label="When the"><select value=${f.field} onChange=${set('field')}>${Object.entries(FIELD_LABEL).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
        <${Field} label=" "><select aria-label="Comparison" value=${f.op} onChange=${set('op')}>${Object.entries(OP_LABEL).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
      </div>
      <${Field} label="Text to match" hint="Upper and lower case do not matter"><input data-autofocus value=${f.pattern} onInput=${set('pattern')} placeholder="For example: Home Depot" /><//>
      <div class="row2">
        <${Field} label="Direction"><select value=${f.direction} onChange=${set('direction')}>${Object.entries(DIR_LABEL).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
        <${Field} label="Categorize as"><${CategorySelect} cats=${cats} types=${types} value=${f.category_id} onChange=${(v) => setF({ ...f, category_id: v })} /><//>
      </div>
      <${Field} label="Note" hint="Shown next to transactions this rule flags"><input value=${f.note} onInput=${set('note')} placeholder="Optional" /><//>
      <label class="check"><input type="checkbox" checked=${f.needs_review} onChange=${set('needs_review')} />Still flag these for review</label>
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !f.pattern.trim() || !f.category_id} onClick=${save}>${rule ? 'Save rule' : 'Add rule'}</button></div>
  <//>`;
}

export function Rules({ ctx }) {
  const { bid, byId, reloadAll } = ctx;
  const [rules, reload] = useData(() => api(`/b/${bid}/rules`), [bid, ctx.version]);
  const [modal, setModal] = useState(null);
  const del = async (r) => {
    if (!(await confirmDialog({ title: 'Delete this rule?', body: `${FIELD_LABEL[r.field]} ${OP_LABEL[r.op]} “${r.pattern}”. Transactions it categorized automatically are re-evaluated; categories you confirmed by hand stay.`, confirmLabel: 'Delete rule', danger: true }))) return;
    const res = await guard(() => api(`/b/${bid}/rules/${r.id}`, { method: 'DELETE' }));
    if (res) { toast(`Rule deleted · ${plural(res.changed, 'transaction')} updated`); reload(); reloadAll(); }
  };
  const apply = () => guard(async () => { const r = await api(`/b/${bid}/rules/apply`, { method: 'POST' }); toast(`${plural(r.changed, 'transaction')} updated`); reloadAll(); reload(); });
  return html`
    <div class="toolbar">
      <span class="muted toolbar-text">Rules categorize transactions as statements come in, top rule first. A category you set by hand is never overwritten.</span>
      <span class="spacer" />${ctx.can('manage_rules') && ctx.can('edit_transactions') && html`<button class="btn" onClick=${apply}><${Icon} name="refresh" size=${14} />Re-apply rules</button>`}${ctx.can('manage_rules') && html`<button class="btn" onClick=${() => setModal({})}><${Icon} name="plus" size=${14} />Add rule</button>`}
    </div>
    ${!rules ? html`<div class="loading">Loading…</div>` : rules.length === 0 ? html`<${Empty} icon="zap" title="No rules yet">Answer a group in Review, or tick “Remember” on a transaction, and the next statement categorizes itself.<//>` : html`
    <div class="table-wrap fill"><table class="table">
      <thead><tr><th>When</th><th>Direction</th><th>Categorize as</th><th class="num">Transactions</th><th>Note</th><th /></tr></thead>
      <tbody>${rules.map((r) => html`<tr key=${r.id} class=${ctx.can('manage_rules') ? 'hover-actions click' : ''} onClick=${ctx.can('manage_rules') ? () => setModal(r) : undefined}>
        <td>${FIELD_LABEL[r.field]} ${OP_LABEL[r.op]} <b class="mono">${r.pattern}</b></td>
        <td class="nowrap">${DIR_LABEL[r.direction]}</td>
        <td><${CatChip} cat=${byId.get(r.category_id)} />${r.needs_review ? html` <span class="badge warn">Flags for review</span>` : ''}</td>
        <td class="num">${r.hits || html`<span class="muted">0</span>`}</td>
        <td class="muted desc-col">${r.note}</td>
        <td class="actions" onClick=${(e) => e.stopPropagation()}>${ctx.can('manage_rules') && html`<button class="iconbtn" title="Delete" aria-label="Delete rule" onClick=${() => del(r)}><${Icon} name="trash" size=${14} /></button>`}</td>
      </tr>`)}</tbody>
    </table></div>`}
    ${modal && html`<${RuleModal} ctx=${ctx} rule=${modal.id ? modal : null} onClose=${() => setModal(null)} onSaved=${() => { reload(); reloadAll(); }} />`}`;
}

// =====================================================================
// Payees
// =====================================================================
function RenamePayeeModal({ ctx, payee, all, onClose, onSaved }) {
  const [to, setTo] = useState(payee.payee);
  const [busy, setBusy] = useState(false);
  const merge = all.find((p) => p.payee.toLowerCase() === to.trim().toLowerCase() && p.payee !== payee.payee);
  const save = async () => {
    setBusy(true);
    const r = await guard(() => api(`/b/${ctx.bid}/payees/rename`, { method: 'POST', body: { from: payee.payee, to: to.trim() } }));
    setBusy(false);
    if (r) { toast(`${plural(r.renamed, 'transaction')} renamed`); onSaved(); onClose(); }
  };
  return html`<${Modal} title="Rename payee" onClose=${onClose}>
    <div class="modal-body">
      <p class="muted">Banks spell the same company several ways. Give it one name and its ${plural(payee.n, 'transaction')}, and future ones, will use it. To merge two payees, type the name of the other one.</p>
      <${Field} label="Name"><input data-autofocus list="payee-names" value=${to} onInput=${(e) => setTo(e.target.value)} onKeyDown=${(e) => e.key === 'Enter' && to.trim() && to.trim() !== payee.payee && save()} /><//>
      <datalist id="payee-names">${all.slice(0, 500).map((p) => html`<option value=${p.payee} />`)}</datalist>
      ${merge && html`<div class="flag-note"><${Icon} name="info" size=${14} /><span>This merges it into “${merge.payee}” (${plural(merge.n, 'transaction')}).</span></div>`}
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !to.trim() || to.trim() === payee.payee} onClick=${save}>${merge ? 'Merge' : 'Rename'}</button></div>
  <//>`;
}

export function Payees({ ctx, query }) {
  const { bid, biz } = ctx;
  const from = query.get('from') || ''; const to = query.get('to') || ''; const dir = query.get('dir') || ''; const min = query.get('min') || '';
  const [q, setQ] = useState('');
  const [rename, setRename] = useState(null);
  const set = (patch) => go(bid, 'payees', { from, to, dir, min, ...patch });
  const [rows, reload] = useData(() => api(`/b/${bid}/payees?from=${from}&to=${to}`), [bid, from, to, ctx.version]);
  const list = (rows || []).filter((p) => (!q || p.payee.toLowerCase().includes(q.toLowerCase())) && (dir === 'in' ? p.received > 0 : dir === 'out' ? p.paid > 0 : true) && (!min || p.paid >= 60000));
  return html`
    <div class="toolbar">
      <div class="search"><${Icon} name="search" size=${14} /><input placeholder="Search payees" aria-label="Search payees" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
      <${RangeMenu} biz=${biz} from=${from} to=${to} allowAll onChange=${(r) => set(r)} />
      <${Segmented} label="Direction" value=${dir} options=${[{ value: '', label: 'All' }, { value: 'in', label: 'Paid us' }, { value: 'out', label: 'We paid' }]} onChange=${(v) => set({ dir: v })} />
      <button class=${'btn' + (min ? ' active' : '')} aria-pressed=${!!min} title="Payees you paid $600 or more, the usual 1099 threshold" onClick=${() => set({ min: min ? '' : '1' })}>Paid $600+</button>
      <span class="spacer" />
      <a class="btn icon-only" href=${`/api/b/${bid}/payees?from=${from}&to=${to}&format=csv`} title="Download as CSV" aria-label="Download CSV"><${Icon} name="download" /></a>
    </div>
    ${!rows ? html`<div class="loading">Loading…</div>` : list.length === 0 ? html`<${Empty} icon="users" title=${rows.length ? 'No payee matches' : 'No payees yet'}>${rows.length ? 'Try another search or clear the filters.' : 'Payees appear here as soon as statements are imported.'}<//>` : html`
    <div class="table-wrap fill"><table class="table">
      <thead><tr><th>Payee</th><th class="num">Transactions</th><th class="num">Received</th><th class="num">Paid</th><th>Usual category</th><th>Last activity</th><th /></tr></thead>
      <tbody>${list.slice(0, 1000).map((p) => html`<tr key=${p.payee} class="hover-actions click" onClick=${() => go(bid, 'transactions', { payee: p.payee, from, to })}>
        <td><b>${p.payee || '(no name)'}</b>${p.review ? html` <span class="badge warn">${p.review} to review</span>` : ''}</td>
        <td class="num">${p.n}</td>
        <td class="num">${p.received ? html`<span class="pos">${money(p.received)}</span>` : html`<span class="muted">—</span>`}</td>
        <td class="num">${p.paid ? money(p.paid) : html`<span class="muted">—</span>`}</td>
        <td class="muted">${p.category || 'Uncategorized'}</td>
        <td class="nowrap">${shortDate(p.last)}</td>
        <td class="actions" onClick=${(e) => e.stopPropagation()}>${ctx.can('manage_payees') && html`<button class="iconbtn" title="Rename or merge" aria-label=${`Rename ${p.payee}`} onClick=${() => setRename(p)}><${Icon} name="pencil" size=${14} /></button>`}</td>
      </tr>`)}</tbody>
    </table></div>
    <div class="pager"><span class="muted">${plural(list.length, 'payee')}</span><span class="spacer" /><span class="pager-sums"><span>Received <b>${money(list.reduce((s, p) => s + p.received, 0))}</b></span><span>Paid <b>${money(list.reduce((s, p) => s + p.paid, 0))}</b></span></span></div>`}
    ${rename && html`<${RenamePayeeModal} ctx=${ctx} payee=${rename} all=${rows} onClose=${() => setRename(null)} onSaved=${() => { reload(); ctx.reloadAll(); }} />`}`;
}

// =====================================================================
// Journal entries
// =====================================================================
export function JournalModal({ ctx, onClose, onSaved }) {
  const { bid, biz, cats, types } = ctx;
  const [date, setDate] = useState(biz.lastDate || today());
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState([{ ref: '', debit: '', credit: '' }, { ref: '', debit: '', credit: '' }]);
  const [busy, setBusy] = useState(false);
  const upd = (i, k, v) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v, ...(k === 'debit' && v ? { credit: '' } : k === 'credit' && v ? { debit: '' } : {}) } : l)));
  const sum = (k) => lines.reduce((s, l) => s + Math.round((Number(l[k]) || 0) * 100), 0);
  const d = sum('debit'); const c = sum('credit');
  const save = async () => {
    setBusy(true);
    const r = await guard(() => api(`/b/${bid}/journal`, { method: 'POST', body: { date, memo, lines: lines.filter((l) => l.ref).map((l) => { const [kind, ref_id] = l.ref.split(':'); return { kind, ref_id, debit: l.debit, credit: l.credit }; }) } }));
    setBusy(false);
    if (r) { toast('Journal entry saved'); onSaved?.(); onClose(); }
  };
  return html`<${Modal} title="New journal entry" onClose=${onClose} wide>
    <div class="modal-body">
      <p class="muted">For adjustments the bank never sees: depreciation, a loan balance, correcting an opening balance. Debits must equal credits.</p>
      <div class="row2"><${Field} label="Date"><input type="date" value=${date} onInput=${(e) => setDate(e.target.value)} /><//><${Field} label="Memo"><input data-autofocus value=${memo} onInput=${(e) => setMemo(e.target.value)} placeholder="What is this for?" /><//></div>
      <table class="table lines"><thead><tr><th>Account</th><th class="num">Debit</th><th class="num">Credit</th><th /></tr></thead>
        <tbody>${lines.map((l, i) => html`<tr key=${i}>
          <td><${CategorySelect} cats=${cats} types=${types} accounts=${biz.accounts} value=${l.ref} onChange=${(v) => upd(i, 'ref', v)} /></td>
          <td class="num"><input class="num" inputmode="decimal" aria-label="Debit" value=${l.debit} onInput=${(e) => upd(i, 'debit', e.target.value)} placeholder="0.00" /></td>
          <td class="num"><input class="num" inputmode="decimal" aria-label="Credit" value=${l.credit} onInput=${(e) => upd(i, 'credit', e.target.value)} placeholder="0.00" /></td>
          <td>${lines.length > 2 && html`<button class="iconbtn" onClick=${() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove line"><${Icon} name="x" size=${14} /></button>`}</td>
        </tr>`)}</tbody>
        <tfoot><tr><td><button class="btn ghost" onClick=${() => setLines([...lines, { ref: '', debit: '', credit: '' }])}><${Icon} name="plus" size=${14} />Add line</button></td><td class="num"><b>${(d / 100).toFixed(2)}</b></td><td class="num"><b>${(c / 100).toFixed(2)}</b></td><td /></tr></tfoot>
      </table>
      ${d !== c && html`<div class="warn-text small">Out of balance by ${(Math.abs(d - c) / 100).toFixed(2)}</div>`}
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || d !== c || d === 0} onClick=${save}>Save entry</button></div>
  <//>`;
}

export function Journal({ ctx }) {
  const { bid, reloadAll } = ctx;
  const [entries, reload] = useData(() => api(`/b/${bid}/journal`), [bid, ctx.version]);
  const [modal, setModal] = useState(false);
  const del = async (e) => {
    if (!(await confirmDialog({ title: 'Delete this journal entry?', body: `${shortDate(e.date)}${e.memo ? ` · ${e.memo}` : ''}. The reports change immediately.`, confirmLabel: 'Delete entry', danger: true }))) return;
    const r = await guard(() => api(`/b/${bid}/journal/${e.id}`, { method: 'DELETE' }));
    if (r) { toast('Journal entry deleted'); reload(); reloadAll(); }
  };
  return html`
    <div class="toolbar"><span class="muted toolbar-text">Manual adjustments that are not bank transactions.</span><span class="spacer" />${ctx.can('manage_journal') && html`<button class="btn" onClick=${() => setModal(true)}><${Icon} name="plus" size=${14} />New journal entry</button>`}</div>
    ${!entries ? html`<div class="loading">Loading…</div>` : entries.length === 0 ? html`<${Empty} icon="book" title="No journal entries">Most small businesses never need one. Use them for things the bank never sees, like depreciation or the balance of a loan.<//>` : html`
    <div class="table-wrap"><table class="table">
      <thead><tr><th>Date</th><th>Memo</th><th>Account</th><th class="num">Debit</th><th class="num">Credit</th><th /></tr></thead>
      ${entries.map((e) => html`<tbody key=${e.id} class="entry">${e.lines.map((l, i) => html`<tr class="hover-actions">
        <td class="nowrap">${i === 0 ? shortDate(e.date) : ''}</td><td>${i === 0 ? e.memo : ''}</td><td>${l.name || html`<span class="muted">(deleted)</span>`}</td>
        <td class="num">${l.debit ? money(l.debit) : ''}</td><td class="num">${l.credit ? money(l.credit) : ''}</td>
        <td class="actions">${ctx.can('manage_journal') && i === 0 && html`<button class="iconbtn" title="Delete" aria-label="Delete journal entry" onClick=${() => del(e)}><${Icon} name="trash" size=${14} /></button>`}</td>
      </tr>`)}</tbody>`)}
    </table></div>`}
    ${modal && html`<${JournalModal} ctx=${ctx} onClose=${() => setModal(false)} onSaved=${() => { reload(); reloadAll(); }} />`}`;
}
