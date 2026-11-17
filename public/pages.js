import { html, useState, useEffect, useRef, api, money, shortDate, go, href, Icon, toast, guard, Modal, Field, Popover, CategoryPicker, CatChip, Empty, Segmented, TYPE_ORDER, catLabel, presets, today } from './lib.js';

const ACCOUNT_TYPES = { checking: 'Checking', savings: 'Savings', credit_card: 'Credit card', cash: 'Cash', loan: 'Loan' };

export async function uploadFiles(bid, files, accountId) {
  const results = [];
  for (const f of files) {
    try {
      const q = new URLSearchParams({ filename: f.name }); if (accountId) q.set('account', accountId);
      results.push(await api(`/b/${bid}/documents?${q}`, { method: 'POST', raw: f }));
    } catch (e) { results.push({ filename: f.name, error: e.message }); }
  }
  return results;
}

export function NativeCatSelect({ cats, types, value, onChange, accounts }) {
  const byId = new Map(cats.map((c) => [c.id, c]));
  return html`<select value=${value ?? ''} onChange=${(e) => onChange(e.target.value)}>
    <option value="">Choose…</option>
    ${accounts && html`<optgroup label="Bank accounts">${accounts.map((a) => html`<option key=${'a' + a.id} value=${'account:' + a.id}>${a.name}${a.last4 ? ' ••' + a.last4 : ''}</option>`)}</optgroup>`}
    ${TYPE_ORDER.map((t) => { const items = cats.filter((c) => c.type === t && (accounts || !c.system)); return items.length ? html`<optgroup key=${t} label=${types[t]}>${items.map((c) => html`<option key=${c.id} value=${accounts ? 'category:' + c.id : c.id}>${catLabel(c, byId)}</option>`)}</optgroup>` : null; })}
  </select>`;
}

// =====================================================================
// Accounts
// =====================================================================
export function AccountModal({ bid, account, onClose, onSaved }) {
  const [f, setF] = useState(account ? { ...account, opening_balance: account.opening_manual ? (account.opening_balance / 100).toFixed(2) : '' } : { name: '', institution: '', type: 'checking', last4: '', opening_balance: '', opening_date: '' });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = () => guard(async () => {
    if (account) await api(`/b/${bid}/accounts/${account.id}`, { method: 'PATCH', body: f });
    else await api(`/b/${bid}/accounts`, { method: 'POST', body: f });
    toast(account ? 'Account updated' : 'Account added'); onSaved(); onClose();
  });
  const del = () => guard(async () => {
    if (!confirm(`Delete "${account.name}" and its ${account.txnCount} transactions? This cannot be undone.`)) return;
    await api(`/b/${bid}/accounts/${account.id}`, { method: 'DELETE' }); toast('Account deleted'); onSaved(); onClose();
  });
  return html`<${Modal} title=${account ? 'Edit account' : 'Add account'} onClose=${onClose}>
    <div class="modal-body">
      <${Field} label="Account name"><input value=${f.name} onInput=${set('name')} placeholder="Business Checking" autofocus /><//>
      <div class="row2">
        <${Field} label="Bank"><input value=${f.institution} onInput=${set('institution')} placeholder="Chase" /><//>
        <${Field} label="Last 4 digits" hint="Used to match statements to this account"><input value=${f.last4} onInput=${set('last4')} maxlength="4" placeholder="1234" /><//>
      </div>
      <${Field} label="Type"><select value=${f.type} onChange=${set('type')}>${Object.entries(ACCOUNT_TYPES).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
      <div class="row2">
        <${Field} label="Opening balance" hint="Leave empty to use the first statement's beginning balance"><input value=${f.opening_balance} onInput=${set('opening_balance')} placeholder="Automatic" inputmode="decimal" /><//>
        <${Field} label="As of"><input type="date" value=${f.opening_date || ''} onInput=${set('opening_date')} /><//>
      </div>
    </div>
    <div class="modal-foot">
      ${account && html`<button class="btn danger-text" onClick=${del}>Delete account</button>`}
      <span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" onClick=${save}>${account ? 'Save' : 'Add account'}</button>
    </div>
  <//>`;
}

export function Accounts({ ctx }) {
  const { bid, biz, businesses, reloadAll } = ctx;
  const [edit, setEdit] = useState(null);
  return html`
    <div class="toolbar">
      <div class="stat"><span class="muted">Total balance</span> <b class=${biz.balance < 0 ? 'neg' : ''}>${money(biz.balance)}</b></div>
      <span class="spacer" />
      <button class="btn" onClick=${() => go(bid, 'documents')}><${Icon} name="upload" />Upload statements</button>
      <button class="btn" onClick=${() => setEdit({})}>Add account</button>
    </div>
    ${biz.accounts.length === 0 ? html`<${Empty} icon="wallet" title="No accounts yet">Upload a bank statement and the account is created for you, or add one by hand.<//>` : html`
    <table class="table">
      <thead><tr><th>Account</th><th>Bank</th><th>Type</th><th>Last activity</th><th class="num">Transactions</th><th class="num">Balance</th></tr></thead>
      <tbody>${biz.accounts.map((a) => html`<tr key=${a.id} class="click" onClick=${() => setEdit(a)}>
        <td><b>${a.name}</b>${a.last4 && html` <span class="muted">••${a.last4}</span>`}</td>
        <td>${a.institution || '—'}</td><td>${ACCOUNT_TYPES[a.type] || a.type}</td>
        <td>${a.lastDate ? shortDate(a.lastDate) : '—'}</td>
        <td class="num"><a href=${href(bid, 'transactions', { account: a.id })} onClick=${(e) => e.stopPropagation()}>${a.txnCount}</a></td>
        <td class=${'num amt' + (a.balance < 0 ? ' neg' : '')}>${money(a.balance)}</td>
      </tr>`)}</tbody>
    </table>`}
    ${businesses.length > 1 && html`
      <h3 class="section-title">All businesses</h3>
      <table class="table">
        <thead><tr><th>Business</th><th class="num">Accounts</th><th class="num">Transactions</th><th class="num">Needs review</th><th class="num">Balance</th></tr></thead>
        <tbody>${businesses.map((b) => html`<tr key=${b.id} class="click" onClick=${() => go(b.id, 'accounts')}>
          <td><span class="avatar sm" style=${{ background: b.color }}>${b.name[0]}</span> <b>${b.name}</b>${b.id === bid && html` <span class="badge">Current</span>`}</td>
          <td class="num">${b.accounts.length}</td><td class="num">${b.txnCount}</td><td class="num">${b.reviewCount || '—'}</td><td class="num amt">${money(b.balance)}</td>
        </tr>`)}</tbody>
      </table>`}
    ${edit && html`<${AccountModal} bid=${bid} account=${edit.id ? edit : null} onClose=${() => setEdit(null)} onSaved=${reloadAll} />`}`;
}

// =====================================================================
// Transactions
// =====================================================================
function TxnDrawer({ ctx, id, onClose, onChanged }) {
  const { bid, cats, byId, types } = ctx;
  const [t, setT] = useState(null);
  const [applyAll, setApplyAll] = useState(false);
  const load = () => guard(async () => setT(await api(`/b/${bid}/transactions/${id}`)));
  useEffect(() => { setT(null); setApplyAll(false); load(); }, [id]);
  useEffect(() => { const f = (e) => e.key === 'Escape' && onClose(); addEventListener('keydown', f); return () => removeEventListener('keydown', f); }, []);
  if (!t) return html`<aside class="drawer"><div class="drawer-loading">Loading…</div></aside>`;
  const patch = (body) => guard(async () => { await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body }); await load(); onChanged(); });
  const setCategory = (category_id) => guard(async () => {
    if (applyAll && category_id) {
      const r = await api(`/b/${bid}/transactions/bulk`, { method: 'POST', body: { ids: [id], category_id, create_rule: true } });
      toast(r.rule ? `Rule saved for “${t.payee}” and applied to matching transactions` : 'Category updated');
    } else await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body: { category_id } });
    await load(); onChanged(true);
  });
  const cat = byId.get(t.category_id);
  return html`<aside class="drawer">
    <div class="drawer-head">
      ${t.needs_review ? html`<span class="badge warn">Needs review</span>` : html`<span class="badge ok">Reviewed</span>`}
      <span class="spacer" /><button class="iconbtn" onClick=${onClose} aria-label="Close"><${Icon} name="x" /></button>
    </div>
    <div class="drawer-body">
      <h2 class="drawer-title">${t.payee || t.description}</h2>
      <div class=${'drawer-amount' + (t.amount < 0 ? ' neg' : '')}>${money(t.amount)}</div>
      <div class="drawer-section">
        <div class="field-label">Category</div>
        <${CategoryPicker} cats=${cats} types=${types} value=${t.category_id} onChange=${setCategory}>
          <button class="btn block"><${CatChip} cat=${cat} /><span class="spacer" /><${Icon} name="down" size=${14} /></button>
        <//>
        ${cat && html`<div class="field-hint">${types[cat.type]}${cat.description ? ` · ${cat.description}` : ''}</div>`}
        ${t.similar > 0 && html`<label class="check"><input type="checkbox" checked=${applyAll} onChange=${(e) => setApplyAll(e.target.checked)} />Apply my next choice to all ${t.similar + 1} from “${t.payee}” and remember it as a rule</label>`}
        ${t.needs_review ? html`<button class="btn block" onClick=${() => patch({ needs_review: false })}><${Icon} name="check" />Looks right — mark as reviewed</button>` : null}
      </div>
      <div class="drawer-section">
        <h4>Transaction details</h4>
        <dl class="details">
          <dt>Date</dt><dd>${shortDate(t.date)}</dd>
          <dt>Account</dt><dd>${t.institution ? t.institution + ' · ' : ''}${t.account_name}${t.account_last4 ? ' ••' + t.account_last4 : ''}</dd>
          <dt>Method</dt><dd>${t.method || '—'}</dd>
          <dt>Bank description</dt><dd class="mono">${t.description}</dd>
          ${t.similar > 0 && html`<dt>Same payee</dt><dd><a href=${href(bid, 'transactions', { payee: t.payee })}>${t.similar} other transaction${t.similar === 1 ? '' : 's'}</a></dd>`}
          ${t.statement_id && html`<dt>Source</dt><dd><a href=${`/api/b/${bid}/documents/${t.statement_id}/file`} target="_blank" rel="noopener">Open statement</a></dd>`}
        </dl>
      </div>
      <div class="drawer-section">
        <h4>Note</h4>
        <textarea rows="3" placeholder="Add a note for your accountant…" value=${t.note} onBlur=${(e) => e.target.value !== t.note && patch({ note: e.target.value })}></textarea>
      </div>
    </div>
  </aside>`;
}

export function Transactions({ ctx, query }) {
  const { bid, biz, cats, byId, types, reloadAll } = ctx;
  const params = Object.fromEntries(query);
  const PAGE = 100; const page = Math.max(1, +(params.page || 1));
  const [data, setData] = useState(null);
  const [sel, setSel] = useState(new Set());
  const [open, setOpen] = useState(null);
  const [tick, setTick] = useState(0);
  const [search, setSearch] = useState(params.search || '');
  const qs = query.toString();
  const setParam = (patch) => go(bid, 'transactions', { ...params, page: '', ...patch });

  useEffect(() => { setSearch(params.search || ''); setSel(new Set()); }, [qs, bid]);
  useEffect(() => {
    let live = true;
    const q = new URLSearchParams(params); q.delete('page'); q.set('limit', PAGE); q.set('offset', (page - 1) * PAGE);
    api(`/b/${bid}/transactions?${q}`).then((d) => live && setData(d)).catch((e) => toast(e.message, 'error'));
    return () => { live = false; };
  }, [bid, qs, tick]);
  useEffect(() => {
    if (search === (params.search || '')) return;
    const h = setTimeout(() => setParam({ search }), 300);
    return () => clearTimeout(h);
  }, [search]);

  const refresh = () => { setTick((x) => x + 1); reloadAll(); };
  const setCat = (id, category_id) => guard(async () => { await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body: { category_id } }); refresh(); });
  const bulk = (body) => guard(async () => { await api(`/b/${bid}/transactions/bulk`, { method: 'POST', body: { ids: [...sel], ...body } }); toast(`${sel.size} transaction${sel.size === 1 ? '' : 's'} updated`); setSel(new Set()); refresh(); });
  const toggle = (id) => { const s = new Set(sel); s.has(id) ? s.delete(id) : s.add(id); setSel(s); };
  const rows = data?.rows || [];
  const allSel = rows.length > 0 && rows.every((r) => sel.has(r.id));
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  const filterCat = params.category && !String(params.category).startsWith('none') ? byId.get(+params.category) : null;
  const ps = presets(biz);
  const activePreset = ps.find((p) => p.from === params.from && p.to === params.to);
  const hasFilters = ['search', 'category', 'account', 'from', 'to', 'review', 'dir', 'payee', 'statement'].some((k) => params[k]);
  const sortBy = (k) => setParam({ sort: k, order: params.sort === k && params.order !== 'asc' ? 'asc' : params.sort === k ? '' : 'desc' });
  const arrow = (k) => (params.sort === k || (!params.sort && k === 'date') ? (params.order === 'asc' ? ' ↑' : ' ↓') : '');
  const exportQ = new URLSearchParams(params); exportQ.delete('page');

  return html`<div class=${'split' + (open ? ' with-drawer' : '')}>
    <div class="split-main">
      <div class="toolbar">
        <div class="search"><${Icon} name="search" size=${14} /><input placeholder="Search payee, description or amount…" value=${search} onInput=${(e) => setSearch(e.target.value)} /></div>
        <${CategoryPicker} cats=${cats} types=${types} value=${filterCat?.id} allowNone=${false} onChange=${(id) => setParam({ category: id })}>
          <button class=${'btn' + (params.category ? ' active' : '')}><${Icon} name="tag" size=${14} />${params.category ? (filterCat ? filterCat.name : 'Uncategorized') : 'Category'}</button>
        <//>
        <${Popover} width=${250} button=${html`<button class=${'btn' + (params.from || params.to ? ' active' : '')}>${activePreset ? activePreset.label : params.from || params.to ? `${params.from ? shortDate(params.from) : '…'} – ${params.to ? shortDate(params.to) : '…'}` : 'All dates'}<${Icon} name="down" size=${14} /></button>`}>
          ${(close) => html`<div class="menu">
            <button class="menu-item" onClick=${() => { close(); setParam({ from: '', to: '' }); }}>All dates</button>
            ${ps.slice(1).map((p) => html`<button key=${p.key} class="menu-item" onClick=${() => { close(); setParam({ from: p.from, to: p.to }); }}>${p.label}</button>`)}
            <div class="menu-sep" />
            <div class="menu-form"><label>From<input type="date" value=${params.from || ''} onChange=${(e) => setParam({ from: e.target.value })} /></label><label>To<input type="date" value=${params.to || ''} onChange=${(e) => setParam({ to: e.target.value })} /></label></div>
          </div>`}
        <//>
        ${biz.accounts.length > 1 && html`<select class="btn" value=${params.account || ''} onChange=${(e) => setParam({ account: e.target.value })}><option value="">All accounts</option>${biz.accounts.map((a) => html`<option value=${a.id}>${a.name}${a.last4 ? ' ••' + a.last4 : ''}</option>`)}</select>`}
        <${Segmented} value=${params.dir || ''} options=${[{ value: '', label: 'All' }, { value: 'in', label: 'Money in' }, { value: 'out', label: 'Money out' }]} onChange=${(v) => setParam({ dir: v })} />
        <button class=${'btn' + (params.review ? ' active warn' : '')} onClick=${() => setParam({ review: params.review ? '' : '1' })}>Needs review${biz.reviewCount ? html`<span class="count">${biz.reviewCount}</span>` : ''}</button>
        ${hasFilters && html`<button class="btn ghost" onClick=${() => go(bid, 'transactions')}>Clear</button>`}
        <span class="spacer" />
        <a class="btn icon-only" href=${`/api/b/${bid}/export/transactions.csv?${exportQ}`} title="Export these transactions as CSV" aria-label="Export CSV"><${Icon} name="download" /></a>
      </div>
      ${params.payee && html`<div class="notice">Showing transactions with payee “${params.payee}”. <a href=${href(bid, 'transactions', { ...params, payee: '' })}>Show all</a></div>`}
      ${sel.size > 0 && html`<div class="bulkbar">
        <b>${sel.size} selected</b>
        <${CategoryPicker} cats=${cats} types=${types} onChange=${(id) => bulk({ category_id: id })}><button class="btn"><${Icon} name="tag" size=${14} />Set category</button><//>
        <button class="btn" onClick=${() => bulk({ needs_review: false })}><${Icon} name="check" size=${14} />Mark reviewed</button>
        <button class="btn ghost" onClick=${() => setSel(new Set())}>Cancel</button>
      </div>`}
      ${!data ? html`<div class="loading">Loading…</div>` : rows.length === 0 ? html`<${Empty} icon="list" title=${biz.txnCount ? 'Nothing matches these filters' : 'No transactions yet'}>${biz.txnCount ? 'Try a different search or clear the filters.' : 'Upload a bank statement (PDF or CSV) from Documents to get started.'}<//>` : html`
      <div class="table-wrap"><table class="table txns">
        <thead><tr>
          <th class="chk"><input type="checkbox" checked=${allSel} onChange=${() => setSel(allSel ? new Set() : new Set(rows.map((r) => r.id)))} aria-label="Select all" /></th>
          <th class="sortable" onClick=${() => sortBy('date')}>Date${arrow('date')}</th>
          <th class="sortable" onClick=${() => sortBy('payee')}>Description${arrow('payee')}</th>
          <th class="sortable" onClick=${() => sortBy('category')}>Category${arrow('category')}</th>
          <th>Account</th>
          <th class="num sortable" onClick=${() => sortBy('amount')}>Amount${arrow('amount')}</th>
        </tr></thead>
        <tbody>${rows.map((t) => html`<tr key=${t.id} class=${'click' + (open === t.id ? ' selected' : '')} onClick=${() => setOpen(t.id)}>
          <td class="chk" onClick=${(e) => e.stopPropagation()}><input type="checkbox" checked=${sel.has(t.id)} onChange=${() => toggle(t.id)} aria-label="Select" /></td>
          <td class="date">${shortDate(t.date)}</td>
          <td class="desc"><span class="payee">${t.payee || t.description}</span>${t.method && t.method !== 'Other' ? html`<span class="method">${t.method}</span>` : ''}${t.needs_review ? html`<span class="badge warn">Review</span>` : ''}${t.note ? html`<span class="note-dot" title=${t.note}>✎</span>` : ''}</td>
          <td class="cat" onClick=${(e) => e.stopPropagation()}>
            <${CategoryPicker} cats=${cats} types=${types} value=${t.category_id} onChange=${(id) => setCat(t.id, id)}><button class="cellbtn"><${CatChip} cat=${byId.get(t.category_id)} /></button><//>
          </td>
          <td class="acct muted">${t.account_last4 ? '••' + t.account_last4 : t.account_name}</td>
          <td class=${'num amt' + (t.amount < 0 ? ' neg' : ' pos')}>${money(t.amount)}</td>
        </tr>`)}</tbody>
      </table></div>
      <div class="pager">
        <button class="btn icon-only" disabled=${page <= 1} onClick=${() => go(bid, 'transactions', { ...params, page: page - 1 })} aria-label="Previous page">‹</button>
        <span>${page} of ${pages}</span>
        <button class="btn icon-only" disabled=${page >= pages} onClick=${() => go(bid, 'transactions', { ...params, page: page + 1 })} aria-label="Next page">›</button>
        <span class="spacer" />
        <span class="muted">${data.total} transaction${data.total === 1 ? '' : 's'}</span>
        <span>In <b>${money(data.in)}</b></span><span>Out <b>${money(data.out)}</b></span><span>Net <b class=${data.sum < 0 ? 'neg' : ''}>${money(data.sum)}</b></span>
      </div>`}
    </div>
    ${open && html`<${TxnDrawer} ctx=${ctx} id=${open} onClose=${() => setOpen(null)} onChanged=${refresh} />`}
  </div>`;
}

// =====================================================================
// Categories
// =====================================================================
function CategoryModal({ ctx, init, onClose }) {
  const { bid, types, cats, reloadAll } = ctx;
  const [f, setF] = useState({ name: init.name || '', description: init.description || '', type: init.type || 'expense', parent_id: init.parent_id || '' });
  const editing = !!init.id;
  const tops = cats.filter((c) => !c.parent_id && c.type === f.type && !c.system);
  const save = () => guard(async () => {
    if (editing) await api(`/b/${bid}/categories/${init.id}`, { method: 'PATCH', body: f });
    else await api(`/b/${bid}/categories`, { method: 'POST', body: { ...f, parent_id: f.parent_id || null } });
    toast(editing ? 'Category updated' : 'Category added'); reloadAll(); onClose();
  });
  return html`<${Modal} title=${editing ? 'Edit category' : 'Add category'} onClose=${onClose}>
    <div class="modal-body">
      <${Field} label="Name"><input value=${f.name} onInput=${(e) => setF({ ...f, name: e.target.value })} autofocus /><//>
      ${!editing && html`<div class="row2">
        <${Field} label="Type" hint="Decides where it shows up in the reports"><select value=${f.type} onChange=${(e) => setF({ ...f, type: e.target.value, parent_id: '' })}>${TYPE_ORDER.map((t) => html`<option value=${t}>${types[t]}</option>`)}</select><//>
        <${Field} label="Inside"><select value=${f.parent_id} onChange=${(e) => setF({ ...f, parent_id: e.target.value })}><option value="">Top level</option>${tops.map((c) => html`<option value=${c.id}>${c.name}</option>`)}</select><//>
      </div>`}
      <${Field} label="Description"><input value=${f.description} onInput=${(e) => setF({ ...f, description: e.target.value })} placeholder="What belongs here?" /><//>
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" onClick=${save}>${editing ? 'Save' : 'Add category'}</button></div>
  <//>`;
}

export function Categories({ ctx }) {
  const { bid, cats, types, reloadAll, uncategorized } = ctx;
  const [modal, setModal] = useState(null);
  const [q, setQ] = useState('');
  const total = cats.reduce((s, c) => s + c.count, 0) + (uncategorized?.n || 0);
  const del = (c) => guard(async () => {
    try { await api(`/b/${bid}/categories/${c.id}`, { method: 'DELETE' }); }
    catch (e) { if (e.status !== 409) throw e; if (!confirm(`${e.message} Delete “${c.name}” anyway?`)) return; await api(`/b/${bid}/categories/${c.id}?force=1`, { method: 'DELETE' }); }
    toast('Category deleted'); reloadAll();
  });
  const match = (c) => !q || c.name.toLowerCase().includes(q.toLowerCase()) || c.description.toLowerCase().includes(q.toLowerCase());
  const row = (c, sub) => html`<tr key=${c.id} class="hover-actions">
    <td class=${sub ? 'indent' : ''}>${sub ? c.name : html`<b>${c.name}</b>`}${c.system ? html` <span class="badge">System</span>` : ''}</td>
    <td class="muted">${c.description}</td>
    <td class="num muted">${total ? ((c.count / total) * 100).toFixed(1) + '%' : '—'}</td>
    <td class="num">${c.count ? html`<a href=${href(bid, 'transactions', { exact_category: c.id })}>${c.count}</a>` : html`<span class="muted">0</span>`}</td>
    <td class=${'num amt' + (c.total < 0 ? ' neg' : '')}>${c.total ? money(c.total) : html`<span class="muted">—</span>`}</td>
    <td class="actions">
      ${!sub && !c.system && html`<button class="iconbtn" title="Add subcategory" onClick=${() => setModal({ type: c.type, parent_id: c.id })}><${Icon} name="plus" size=${14} /></button>`}
      <button class="iconbtn" title="Rename" onClick=${() => setModal(c)}><${Icon} name="pencil" size=${14} /></button>
      ${!c.system && c.key !== 'transfer' && html`<button class="iconbtn" title="Delete" onClick=${() => del(c)}><${Icon} name="trash" size=${14} /></button>`}
    </td>
  </tr>`;
  return html`
    <div class="toolbar">
      <div class="search"><${Icon} name="search" size=${14} /><input placeholder="Search categories…" value=${q} onInput=${(e) => setQ(e.target.value)} /></div>
      <span class="spacer" /><button class="btn" onClick=${() => setModal({})}><${Icon} name="plus" size=${14} />Add category</button>
    </div>
    <table class="table cats">
      <thead><tr><th>Transaction category</th><th>Description</th><th class="num">%</th><th class="num">Transactions</th><th class="num">Net amount</th><th /></tr></thead>
      ${TYPE_ORDER.map((type) => {
        const tops = cats.filter((c) => c.type === type && !c.parent_id);
        const body = tops.flatMap((t) => { const kids = cats.filter((c) => c.parent_id === t.id && match(c)); return match(t) || kids.length ? [row(t, false), ...kids.map((k) => row(k, true))] : []; });
        return body.length ? html`<tbody key=${type}><tr class="group-row"><td colspan="6">${types[type]}</td></tr>${body}</tbody>` : null;
      })}
      ${uncategorized?.n > 0 && html`<tbody><tr class="group-row"><td colspan="6">Not categorized</td></tr><tr><td><b>Uncategorized</b></td><td class="muted">Transactions waiting for a category</td><td class="num muted">${((uncategorized.n / total) * 100).toFixed(1)}%</td><td class="num"><a href=${href(bid, 'transactions', { category: 'none' })}>${uncategorized.n}</a></td><td class="num amt">${money(uncategorized.s)}</td><td /></tr></tbody>`}
    </table>
    ${modal && html`<${CategoryModal} ctx=${ctx} init=${modal} onClose=${() => setModal(null)} />`}`;
}

// =====================================================================
// Documents
// =====================================================================
export function UploadResults({ results, bid }) {
  return html`<div class="upload-results">${results.map((r, i) => html`<div key=${i} class=${'upload-result ' + (r.error ? 'err' : r.reconciled === false ? 'warn' : 'ok')}>
    <${Icon} name=${r.error || r.reconciled === false ? 'alert' : 'check'} />
    <div><b>${r.filename}</b>
      ${r.error ? html`<div>${r.error}</div>` : html`<div>${r.added} transaction${r.added === 1 ? '' : 's'} added to ${r.account.name}${r.account.last4 ? ' ••' + r.account.last4 : ''} · ${shortDate(r.periodStart)} – ${shortDate(r.periodEnd)}${r.skipped ? ` · ${r.skipped} duplicates skipped` : ''}
        · ${r.reconciled === true ? 'Matches the bank totals' : r.reconciled === false ? 'Does NOT match the bank totals' : 'Could not be verified against bank totals'}</div>
        ${(r.checks || []).filter((c) => c.ok === false).map((c) => html`<div class="small">${c.name}: ${c.detail}</div>`)}`}
    </div>
  </div>`)}</div>`;
}

export function Dropzone({ ctx, onDone, compact }) {
  const { bid, biz } = ctx;
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [account, setAccount] = useState('');
  const [results, setResults] = useState(null);
  const input = useRef();
  const handle = async (files) => {
    files = [...files]; if (!files.length) return;
    setBusy(true); setResults(null);
    const r = await uploadFiles(bid, files, account);
    setBusy(false); setResults(r); onDone?.(r);
  };
  return html`<div>
    <div class=${'dropzone' + (over ? ' over' : '') + (compact ? ' compact' : '')} onDragOver=${(e) => { e.preventDefault(); setOver(true); }} onDragLeave=${() => setOver(false)}
      onDrop=${(e) => { e.preventDefault(); setOver(false); handle(e.dataTransfer.files); }} onClick=${() => !busy && input.current.click()} role="button" tabindex="0">
      <input ref=${input} type="file" multiple accept=".pdf,.csv,.txt,.tsv" hidden onChange=${(e) => { handle(e.target.files); e.target.value = ''; }} />
      <${Icon} name="upload" size=${20} />
      <div><b>${busy ? 'Reading statements…' : 'Drop bank statements here, or click to choose'}</b>
      <div class="muted">PDF statements (Chase is verified to the cent; other banks are read on a best-effort basis) or CSV exports. Several files at once is fine.</div></div>
    </div>
    ${biz.accounts.length > 1 && html`<div class="dropzone-opts"><label>Account for files that do not name one: <select value=${account} onChange=${(e) => setAccount(e.target.value)}><option value="">Detect automatically</option>${biz.accounts.map((a) => html`<option value=${a.id}>${a.name}${a.last4 ? ' ••' + a.last4 : ''}</option>`)}</select></label></div>`}
    ${results && html`<${UploadResults} results=${results} bid=${bid} />`}
  </div>`;
}

export function Documents({ ctx }) {
  const { bid, reloadAll } = ctx;
  const [docs, setDocs] = useState(null);
  const [detail, setDetail] = useState(null);
  const load = () => guard(async () => setDocs(await api(`/b/${bid}/documents`)));
  useEffect(() => { load(); }, [bid]);
  const del = (d) => guard(async () => {
    if (!confirm(`Delete “${d.filename}” and the ${d.txn_count} transactions imported from it? Categories you set on them will be lost.`)) return;
    await api(`/b/${bid}/documents/${d.id}`, { method: 'DELETE' }); toast('Document deleted'); load(); reloadAll();
  });
  const status = (d) => d.reconciled === 1 ? html`<span class="badge ok"><${Icon} name="check" size=${12} />Reconciled</span>` : d.reconciled === 0 ? html`<span class="badge err">Does not match</span>` : html`<span class="badge">Not verified</span>`;
  return html`
    <div class="pad"><${Dropzone} ctx=${ctx} onDone=${() => { load(); reloadAll(); }} /></div>
    ${!docs ? html`<div class="loading">Loading…</div>` : docs.length === 0 ? html`<${Empty} icon="folder" title="No documents yet">Statements you upload are kept here, next to the transactions they produced.<//>` : html`
    <table class="table">
      <thead><tr><th>Document</th><th>Account</th><th>Period</th><th class="num">Beginning</th><th class="num">Ending</th><th class="num">Transactions</th><th>Status</th><th /></tr></thead>
      <tbody>${docs.map((d) => html`<tr key=${d.id} class="hover-actions">
        <td><a class="doc" href=${`/api/b/${bid}/documents/${d.id}/file`} target="_blank" rel="noopener"><${Icon} name="file" size=${15} />${d.filename}</a>${d.gap && html`<div class="small warn-text"><${Icon} name="alert" size=${12} /> ${d.gap}</div>`}</td>
        <td>${d.account_name}${d.account_last4 ? html` <span class="muted">••${d.account_last4}</span>` : ''}</td>
        <td>${shortDate(d.period_start)} – ${shortDate(d.period_end)}</td>
        <td class="num">${d.beginning_balance == null ? '—' : money(d.beginning_balance)}</td>
        <td class="num">${d.ending_balance == null ? '—' : money(d.ending_balance)}</td>
        <td class="num"><a href=${href(bid, 'transactions', { statement: d.id })}>${d.txn_count}</a></td>
        <td><button class="linkbtn" onClick=${() => setDetail(d)}>${status(d)}</button></td>
        <td class="actions"><button class="iconbtn" title="Delete" onClick=${() => del(d)}><${Icon} name="trash" size=${14} /></button></td>
      </tr>`)}</tbody>
    </table>`}
    ${detail && html`<${Modal} title="Reconciliation checks" onClose=${() => setDetail(null)}>
      <div class="modal-body">
        <p class="muted">${detail.filename} · ${shortDate(detail.period_start)} – ${shortDate(detail.period_end)}</p>
        <ul class="checks">${detail.checks.map((c) => html`<li class=${c.ok ? 'ok' : c.ok === false ? 'err' : ''}><${Icon} name=${c.ok ? 'check' : 'alert'} size=${15} /><div><b>${c.name}</b><div class="muted">${c.detail}</div></div></li>`)}</ul>
      </div>
    <//>`}`;
}

// =====================================================================
// Rules
// =====================================================================
const FIELD_LABEL = { payee: 'Payee', description: 'Bank description', method: 'Payment method' };
const OP_LABEL = { contains: 'contains', equals: 'is exactly', starts: 'starts with', regex: 'matches pattern' };
const DIR_LABEL = { any: 'Any direction', in: 'Money in', out: 'Money out' };

function RuleModal({ ctx, onClose, onSaved }) {
  const { bid, cats, types } = ctx;
  const [f, setF] = useState({ field: 'payee', op: 'contains', pattern: '', direction: 'any', category_id: '', needs_review: false });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const save = () => guard(async () => { const r = await api(`/b/${bid}/rules`, { method: 'POST', body: f }); toast(`Rule added · ${r.changed} transaction${r.changed === 1 ? '' : 's'} updated`); onSaved(); onClose(); });
  return html`<${Modal} title="Add rule" onClose=${onClose}>
    <div class="modal-body">
      <div class="row2">
        <${Field} label="When"><select value=${f.field} onChange=${set('field')}>${Object.entries(FIELD_LABEL).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
        <${Field} label=" "><select value=${f.op} onChange=${set('op')}>${Object.entries(OP_LABEL).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
      </div>
      <${Field} label="Text to match"><input value=${f.pattern} onInput=${set('pattern')} placeholder="e.g. Home Depot" autofocus /><//>
      <div class="row2">
        <${Field} label="Direction"><select value=${f.direction} onChange=${set('direction')}>${Object.entries(DIR_LABEL).map(([k, v]) => html`<option value=${k}>${v}</option>`)}</select><//>
        <${Field} label="Categorize as"><${NativeCatSelect} cats=${cats} types=${types} value=${f.category_id} onChange=${(v) => setF({ ...f, category_id: v })} /><//>
      </div>
      <label class="check"><input type="checkbox" checked=${f.needs_review} onChange=${set('needs_review')} />Still flag these for review</label>
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" onClick=${save}>Add rule</button></div>
  <//>`;
}

export function Rules({ ctx }) {
  const { bid, byId, reloadAll } = ctx;
  const [rules, setRules] = useState(null);
  const [modal, setModal] = useState(false);
  const load = () => guard(async () => setRules(await api(`/b/${bid}/rules`)));
  useEffect(() => { load(); }, [bid]);
  const del = (r) => guard(async () => { if (!confirm('Delete this rule? Transactions it already categorized keep their category until rules are re-applied.')) return; await api(`/b/${bid}/rules/${r.id}`, { method: 'DELETE' }); load(); });
  const apply = () => guard(async () => { const r = await api(`/b/${bid}/rules/apply`, { method: 'POST' }); toast(`${r.changed} transaction${r.changed === 1 ? '' : 's'} updated`); reloadAll(); load(); });
  return html`
    <div class="toolbar">
      <span class="muted">Rules categorize new transactions as they are imported. Categories you set by hand are never overwritten.</span>
      <span class="spacer" /><button class="btn" onClick=${apply}><${Icon} name="zap" size=${14} />Re-apply rules</button><button class="btn" onClick=${() => setModal(true)}><${Icon} name="plus" size=${14} />Add rule</button>
    </div>
    ${!rules ? html`<div class="loading">Loading…</div>` : rules.length === 0 ? html`<${Empty} icon="zap" title="No rules yet">Open a transaction, tick “remember it as a rule”, and the next statement categorizes itself.<//>` : html`
    <table class="table">
      <thead><tr><th>When</th><th>Direction</th><th>Categorize as</th><th>Note</th><th /></tr></thead>
      <tbody>${rules.map((r) => html`<tr key=${r.id} class="hover-actions">
        <td>${FIELD_LABEL[r.field]} ${OP_LABEL[r.op]} <b class="mono">${r.pattern}</b></td>
        <td>${DIR_LABEL[r.direction]}</td>
        <td><${CatChip} cat=${byId.get(r.category_id)} />${r.needs_review ? html` <span class="badge warn">Flag for review</span>` : ''}</td>
        <td class="muted">${r.note}</td>
        <td class="actions"><button class="iconbtn" title="Delete" onClick=${() => del(r)}><${Icon} name="trash" size=${14} /></button></td>
      </tr>`)}</tbody>
    </table>`}
    ${modal && html`<${RuleModal} ctx=${ctx} onClose=${() => setModal(false)} onSaved=${() => { load(); reloadAll(); }} />`}`;
}

// =====================================================================
// Journal entries
// =====================================================================
export function JournalModal({ ctx, onClose, onSaved }) {
  const { bid, biz, cats, types } = ctx;
  const [date, setDate] = useState(biz.lastDate || today());
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState([{ ref: '', debit: '', credit: '' }, { ref: '', debit: '', credit: '' }]);
  const upd = (i, k, v) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v, ...(k === 'debit' && v ? { credit: '' } : k === 'credit' && v ? { debit: '' } : {}) } : l)));
  const sum = (k) => lines.reduce((s, l) => s + (Number(l[k]) || 0), 0);
  const d = sum('debit'); const c = sum('credit');
  const save = () => guard(async () => {
    await api(`/b/${bid}/journal`, { method: 'POST', body: { date, memo, lines: lines.filter((l) => l.ref).map((l) => { const [kind, ref_id] = l.ref.split(':'); return { kind, ref_id, debit: l.debit, credit: l.credit }; }) } });
    toast('Journal entry saved'); onSaved?.(); onClose();
  });
  return html`<${Modal} title="New journal entry" onClose=${onClose} wide>
    <div class="modal-body">
      <p class="muted">For adjustments that never touch the bank: depreciation, a loan balance, correcting an opening balance. Debits must equal credits.</p>
      <div class="row2"><${Field} label="Date"><input type="date" value=${date} onInput=${(e) => setDate(e.target.value)} /><//><${Field} label="Memo"><input value=${memo} onInput=${(e) => setMemo(e.target.value)} placeholder="What is this for?" /><//></div>
      <table class="table lines"><thead><tr><th>Account</th><th class="num">Debit</th><th class="num">Credit</th><th /></tr></thead>
        <tbody>${lines.map((l, i) => html`<tr key=${i}>
          <td><${NativeCatSelect} cats=${cats} types=${types} accounts=${biz.accounts} value=${l.ref} onChange=${(v) => upd(i, 'ref', v)} /></td>
          <td class="num"><input class="num" inputmode="decimal" value=${l.debit} onInput=${(e) => upd(i, 'debit', e.target.value)} placeholder="0.00" /></td>
          <td class="num"><input class="num" inputmode="decimal" value=${l.credit} onInput=${(e) => upd(i, 'credit', e.target.value)} placeholder="0.00" /></td>
          <td>${lines.length > 2 && html`<button class="iconbtn" onClick=${() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove line"><${Icon} name="x" size=${14} /></button>`}</td>
        </tr>`)}</tbody>
        <tfoot><tr><td><button class="btn ghost" onClick=${() => setLines([...lines, { ref: '', debit: '', credit: '' }])}><${Icon} name="plus" size=${14} />Add line</button></td><td class="num"><b>${d.toFixed(2)}</b></td><td class="num"><b>${c.toFixed(2)}</b></td><td /></tr></tfoot>
      </table>
      ${Math.abs(d - c) > 0.004 && html`<div class="small warn-text">Out of balance by ${Math.abs(d - c).toFixed(2)}</div>`}
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${Math.abs(d - c) > 0.004 || d === 0} onClick=${save}>Save entry</button></div>
  <//>`;
}

export function Journal({ ctx }) {
  const { bid, reloadAll } = ctx;
  const [entries, setEntries] = useState(null);
  const [modal, setModal] = useState(false);
  const load = () => guard(async () => setEntries(await api(`/b/${bid}/journal`)));
  useEffect(() => { load(); }, [bid]);
  const del = (e) => guard(async () => { if (!confirm('Delete this journal entry?')) return; await api(`/b/${bid}/journal/${e.id}`, { method: 'DELETE' }); load(); reloadAll(); });
  return html`
    <div class="toolbar"><span class="muted">Manual adjustments that are not bank transactions.</span><span class="spacer" /><button class="btn" onClick=${() => setModal(true)}><${Icon} name="plus" size=${14} />New journal entry</button></div>
    ${!entries ? html`<div class="loading">Loading…</div>` : entries.length === 0 ? html`<${Empty} icon="book" title="No journal entries">Most small businesses never need one. Use them for things the bank never sees, like depreciation or a loan balance.<//>` : html`
    <table class="table">
      <thead><tr><th>Date</th><th>Memo</th><th>Account</th><th class="num">Debit</th><th class="num">Credit</th><th /></tr></thead>
      ${entries.map((e) => html`<tbody key=${e.id}>${e.lines.map((l, i) => html`<tr class="hover-actions">
        <td>${i === 0 ? shortDate(e.date) : ''}</td><td>${i === 0 ? e.memo : ''}</td><td>${l.name}</td>
        <td class="num">${l.debit ? money(l.debit) : ''}</td><td class="num">${l.credit ? money(l.credit) : ''}</td>
        <td class="actions">${i === 0 && html`<button class="iconbtn" title="Delete" onClick=${() => del(e)}><${Icon} name="trash" size=${14} /></button>`}</td>
      </tr>`)}</tbody>`)}
    </table>`}
    ${modal && html`<${JournalModal} ctx=${ctx} onClose=${() => setModal(false)} onSaved=${() => { load(); reloadAll(); }} />`}`;
}
