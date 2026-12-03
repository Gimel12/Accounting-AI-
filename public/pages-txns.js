import { html, useState, useEffect, useRef, api, money, shortDate, go, href, parseHash, plural, Icon, toast, guard, Modal, Field, confirmDialog, CategoryPicker, CategorySelect, CatChip, Empty, Segmented, RangeMenu, onScreen } from './lib.js';

const PAGE = 100;
const blankLine = () => ({ category_id: '', amount: '', note: '' });
const toCents = (v) => Math.round((Number(String(v).replace(/[$,\s]/g, '')) || 0) * 100);

// ---------------------------------------------------------------------------
// Split one bank line across several categories
// ---------------------------------------------------------------------------
function SplitModal({ ctx, t, onClose, onSaved }) {
  const { bid, cats, types } = ctx;
  const sign = t.amount < 0 ? -1 : 1;
  const [lines, setLines] = useState(t.splits.length ? t.splits.map((s) => ({ category_id: s.category_id || '', amount: ((sign * s.amount) / 100).toFixed(2), note: s.note || '' })) : [{ category_id: t.category_id || '', amount: '', note: '' }, blankLine()]);
  const [busy, setBusy] = useState(false);
  const total = Math.abs(t.amount);
  const used = lines.reduce((s, l) => s + toCents(l.amount), 0);
  const left = total - used;
  const upd = (i, k, v) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const fill = () => { const i = lines.findIndex((l) => !toCents(l.amount)); const at = i >= 0 ? i : lines.length - 1; upd(at, 'amount', ((toCents(lines[at].amount) + left) / 100).toFixed(2)); };
  const ready = left === 0 && lines.filter((l) => toCents(l.amount)).length >= 2 && lines.every((l) => !toCents(l.amount) || l.category_id);
  const save = async (list) => {
    setBusy(true);
    const r = await guard(() => api(`/b/${bid}/transactions/${t.id}/splits`, { method: 'PUT', body: { splits: list.filter((l) => toCents(l.amount)).map((l) => ({ category_id: l.category_id, amount: (sign * toCents(l.amount)) / 100, note: l.note })) } }));
    setBusy(false);
    if (r) { toast(list.length ? 'Split saved' : 'Split removed'); onSaved(); onClose(); }
  };
  return html`<${Modal} title="Split transaction" onClose=${onClose} wide>
    <div class="modal-body">
      <p class="muted"><b class="ink">${t.payee}</b> · ${shortDate(t.date)} · ${money(t.amount)}. Divide it between categories; the parts must add up to the full amount. Use a negative part for money going the other way, like a fee taken out of a deposit.</p>
      <table class="table lines"><thead><tr><th>Category</th><th class="num">Amount</th><th>Note</th><th /></tr></thead>
        <tbody>${lines.map((l, i) => html`<tr key=${i}>
          <td><${CategorySelect} cats=${cats} types=${types} value=${l.category_id} onChange=${(v) => upd(i, 'category_id', v)} /></td>
          <td class="num"><input class="num" inputmode="decimal" aria-label="Amount" value=${l.amount} onInput=${(e) => upd(i, 'amount', e.target.value)} placeholder="0.00" /></td>
          <td><input aria-label="Note" value=${l.note} onInput=${(e) => upd(i, 'note', e.target.value)} placeholder="Optional" /></td>
          <td>${lines.length > 2 && html`<button class="iconbtn" onClick=${() => setLines(lines.filter((_, j) => j !== i))} aria-label="Remove line"><${Icon} name="x" size=${14} /></button>`}</td>
        </tr>`)}</tbody>
      </table>
      <div class="split-foot">
        <button class="btn ghost" onClick=${() => setLines([...lines, blankLine()])}><${Icon} name="plus" size=${14} />Add line</button>
        <span class="spacer" />
        ${left !== 0 ? html`<span class="warn-text inline">${left > 0 ? `${money(left)} left to assign` : `${money(-left)} over`}</span><button class="btn" onClick=${fill}>Put the difference on a line</button>` : html`<span class="ok-text"><${Icon} name="check" size=${14} />Adds up to ${money(total)}</span>`}
      </div>
    </div>
    <div class="modal-foot">
      ${t.is_split ? html`<button class="btn danger-text" disabled=${busy} onClick=${() => save([])}>Remove split</button>` : ''}
      <span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${!ready || busy} onClick=${() => save(lines)}>Save split</button>
    </div>
  <//>`;
}

// ---------------------------------------------------------------------------
// A transaction typed in by hand (cash, or a month without a statement)
// ---------------------------------------------------------------------------
export function ManualTxnModal({ ctx, txn, onClose, onSaved }) {
  const { bid, biz, cats, types } = ctx;
  const [f, setF] = useState(txn
    ? { account_id: txn.account_id, date: txn.date, payee: txn.payee, dir: txn.amount < 0 ? 'out' : 'in', amount: (Math.abs(txn.amount) / 100).toFixed(2), category_id: txn.category_id || '', note: txn.note || '' }
    : { account_id: biz.accounts[0]?.id || '', date: biz.lastDate || new Date().toLocaleDateString('en-CA'), payee: '', dir: 'out', amount: '', category_id: '', note: '' });
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e?.target ? e.target.value : e });
  const save = async () => {
    setBusy(true);
    const body = { account_id: f.account_id, date: f.date, payee: f.payee, note: f.note, amount: (f.dir === 'out' ? -1 : 1) * Math.abs(toCents(f.amount)) / 100 };
    // Editing must not disturb a split, and only touches the category when it was actually changed.
    if (!txn || (!txn.is_split && String(f.category_id || '') !== String(txn.category_id || ''))) body.category_id = f.category_id || null;
    const r = await guard(() => (txn ? api(`/b/${bid}/transactions/${txn.id}`, { method: 'PATCH', body }) : api(`/b/${bid}/transactions`, { method: 'POST', body })));
    setBusy(false);
    if (r) { toast(txn ? 'Transaction updated' : 'Transaction added'); onSaved(r); onClose(); }
  };
  if (!biz.accounts.length) {
    return html`<${Modal} title="Add a transaction" onClose=${onClose}><div class="modal-body"><p>Add an account first (New → Account), for example “Cash”. Transactions live inside an account.</p></div>
      <div class="modal-foot"><span class="spacer" /><button class="btn primary" onClick=${onClose}>OK</button></div><//>`;
  }
  return html`<${Modal} title=${txn ? 'Edit transaction' : 'Add a transaction'} onClose=${onClose}>
    <div class="modal-body">
      ${!txn && html`<p class="muted">For money the bank statement will not show, like a cash sale. Imported statements already bring their own transactions.</p>`}
      <div class="row2">
        <${Field} label="Account"><select value=${f.account_id} onChange=${set('account_id')}>${biz.accounts.map((a) => html`<option value=${a.id}>${a.name}${a.last4 ? ' ••' + a.last4 : ''}</option>`)}</select><//>
        <${Field} label="Date"><input type="date" value=${f.date} onInput=${set('date')} /><//>
      </div>
      <${Field} label=${f.dir === 'out' ? 'Paid to' : 'Received from'}><input data-autofocus value=${f.payee} onInput=${set('payee')} placeholder="Name" /><//>
      <div class="row2">
        <${Field} label="Direction"><${Segmented} label="Direction" value=${f.dir} options=${[{ value: 'out', label: 'Money out' }, { value: 'in', label: 'Money in' }]} onChange=${set('dir')} /><//>
        <${Field} label="Amount"><input inputmode="decimal" value=${f.amount} onInput=${set('amount')} placeholder="0.00" /><//>
      </div>
      ${!txn?.is_split && html`<${Field} label="Category"><${CategorySelect} cats=${cats} types=${types} value=${f.category_id} onChange=${set('category_id')} placeholder="Decide later" /><//>`}
      <${Field} label="Note"><input value=${f.note} onInput=${set('note')} placeholder="Optional" /><//>
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !f.payee.trim() || !toCents(f.amount)} onClick=${save}>${txn ? 'Save' : 'Add transaction'}</button></div>
  <//>`;
}

// ---------------------------------------------------------------------------
// Detail panel
// ---------------------------------------------------------------------------
function TxnDrawer({ ctx, id, onClose, onChanged }) {
  const { bid, cats, byId, types } = ctx;
  const [t, setT] = useState(null);
  const editable = ctx.can('edit_transactions');
  const [applyAll, setApplyAll] = useState(false);
  const [modal, setModal] = useState(null);
  const [name, setName] = useState(null);
  const [renameAll, setRenameAll] = useState(true);
  const load = () => guard(async () => setT(await api(`/b/${bid}/transactions/${id}`)));
  useEffect(() => { setT(null); setApplyAll(false); setName(null); load(); }, [id]);
  if (!t) return html`<aside class="drawer" aria-label="Transaction details"><div class="drawer-loading">Loading…</div></aside>`;

  const patch = (body) => guard(async () => { setT(await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body })); onChanged(); });
  const setCategory = (category_id) => guard(async () => {
    if (applyAll && category_id) {
      const r = await api(`/b/${bid}/transactions/bulk`, { method: 'POST', body: { ids: [id], category_id, remember: true } });
      toast(r.rule ? `Saved. “${t.payee}” will be categorized this way from now on${r.alsoChanged ? ` (${plural(r.alsoChanged, 'other transaction')} updated)` : ''}.` : 'Category updated');
    } else await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body: { category_id } });
    await load(); onChanged();
  });
  const rename = () => guard(async () => {
    const to = (name || '').trim();
    if (!to || to === t.payee) { setName(null); return; }
    if (renameAll) { const r = await api(`/b/${bid}/payees/rename`, { method: 'POST', body: { from: t.payee, to } }); toast(`Renamed ${plural(r.renamed, 'transaction')}. New statements will use “${to}” too.`); }
    else await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body: { payee: to } });
    // If the list is filtered by the old name, follow the payee to its new name.
    const q = parseHash().query;
    if (renameAll && (q.get('payee') || '').toLowerCase() === t.payee.toLowerCase()) { q.set('payee', to); go(bid, 'transactions', Object.fromEntries(q)); }
    setName(null); await load(); onChanged();
  });
  const remove = async () => {
    if (!(await confirmDialog({ title: 'Delete this transaction?', body: `${t.payee} · ${money(t.amount)} on ${shortDate(t.date)}. It was added by hand, so deleting it cannot be undone.`, confirmLabel: 'Delete', danger: true }))) return;
    await guard(async () => { await api(`/b/${bid}/transactions/${id}`, { method: 'DELETE' }); toast('Transaction deleted'); onChanged(); onClose(); });
  };
  const cat = byId.get(t.category_id);
  const flagged = t.needs_review ? (t.rule?.note || (t.category_id == null && !t.is_split ? 'Nothing recognized this payee yet. Pick a category.' : 'It was categorized automatically and nobody has confirmed it.')) : null;

  return html`<aside class="drawer" aria-label="Transaction details">
    <div class="drawer-head">
      ${t.needs_review ? html`<span class="badge warn">Needs review</span>` : html`<span class="badge ok"><${Icon} name="check" size=${12} />Reviewed</span>`}
      ${t.manual ? html`<span class="badge">Added by hand</span>` : ''}
      <span class="spacer" /><button class="iconbtn" onClick=${onClose} aria-label="Close details"><${Icon} name="x" /></button>
    </div>
    <div class="drawer-body">
      ${name === null ? html`<h2 class="drawer-title">${t.payee || t.description}${editable && html`<button class="iconbtn sm" title="Rename payee" aria-label="Rename payee" onClick=${() => { setName(t.payee); setRenameAll(ctx.can('manage_payees')); }}><${Icon} name="pencil" size=${13} /></button>`}</h2>` : html`<div class="rename">
        <input aria-label="Payee name" value=${name} onInput=${(e) => setName(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') rename(); if (e.key === 'Escape') { e.stopPropagation(); setName(null); } }} ref=${(el) => el && !el.dataset.f && (el.dataset.f = 1, el.focus(), el.select())} />
        ${ctx.can('manage_payees') && t.similarAny > 0 && html`<label class="check"><input type="checkbox" checked=${renameAll} onChange=${(e) => setRenameAll(e.target.checked)} />Rename all ${t.similarAny + 1} with this name, and future ones</label>`}
        <div class="rename-actions"><button class="btn primary" onClick=${rename}>Save name</button><button class="btn" onClick=${() => setName(null)}>Cancel</button></div>
      </div>`}
      <div class="drawer-amount">${money(t.amount)}</div>

      <div class="drawer-section">
        <div class="field-label">Category</div>
        ${t.is_split ? html`<div class="splits">${t.splits.map((s) => html`<div key=${s.id} class="split-row"><${CatChip} cat=${byId.get(s.category_id)} /><span class="spacer" /><span class="num">${money(s.amount)}</span>${s.note ? html`<div class="split-note">${s.note}</div>` : ''}</div>`)}</div>
          ${editable && html`<button class="btn block" onClick=${() => setModal('split')}><${Icon} name="split" size=${14} />Edit split</button>`}` : !editable ? html`<${CatChip} cat=${cat} />` : html`
          <${CategoryPicker} cats=${cats} types=${types} value=${t.category_id} onChange=${setCategory}>
            <button class="btn block picker" aria-label=${`Category: ${cat?.name || 'Uncategorized'}. Change`}><${CatChip} cat=${cat} /><span class="spacer" /><${Icon} name="down" size=${14} /></button>
          <//>
          ${cat && html`<div class="field-hint">${types[cat.type]}${cat.description ? ` · ${cat.description}` : ''}</div>`}
          ${ctx.can('manage_rules') && t.similar > 0 && html`<label class="check"><input type="checkbox" checked=${applyAll} onChange=${(e) => setApplyAll(e.target.checked)} />Remember my next choice for “${t.payee}” (${plural(t.similar, 'other transaction')})</label>`}
          <button class="btn block" onClick=${() => setModal('split')}><${Icon} name="split" size=${14} />Split between categories</button>`}
        ${flagged && html`<div class="flag-note"><${Icon} name="info" size=${14} /><span>${flagged}</span></div>`}
        ${editable && t.needs_review && (t.category_id || t.is_split) ? html`<button class="btn primary block confirm" onClick=${() => patch({ needs_review: false })}><${Icon} name="check" size=${14} />Looks right, mark as reviewed</button>` : ''}
        ${editable && !t.needs_review ? html`<button class="linkbtn subtle" onClick=${() => patch({ needs_review: true })}>Flag for review again</button>` : ''}
      </div>

      <div class="drawer-section">
        <h4>Transaction details</h4>
        <dl class="details">
          <dt>Date</dt><dd>${shortDate(t.date)}</dd>
          <dt>Account</dt><dd>${t.institution ? t.institution + ' · ' : ''}${t.account_name}${t.account_last4 ? ' ••' + t.account_last4 : ''}</dd>
          <dt>Method</dt><dd>${t.method || '—'}</dd>
          <dt>Bank description</dt><dd class="mono">${t.description}</dd>
          ${t.bank_payee && t.bank_payee !== t.payee ? html`<dt>Name on the statement</dt><dd>${t.bank_payee}</dd>` : ''}
          ${t.similar > 0 ? html`<dt>Same payee</dt><dd><a href=${href(bid, 'transactions', { payee: t.payee })}>${plural(t.similar, 'other transaction')}</a></dd>` : ''}
          ${t.statement ? html`<dt>Source</dt><dd><a href=${`/api/b/${bid}/documents/${t.statement_id}/file`} target="_blank" rel="noopener">${t.statement.filename}</a></dd>` : ''}
        </dl>
        ${editable && t.manual ? html`<div class="drawer-actions"><button class="btn" onClick=${() => setModal('edit')}><${Icon} name="pencil" size=${14} />Edit</button><button class="btn danger-text" onClick=${remove}><${Icon} name="trash" size=${14} />Delete</button></div>` : ''}
      </div>
      <div class="drawer-section">
        <h4>Note</h4>
        <textarea readonly=${!editable} rows="3" aria-label="Note" placeholder=${editable ? 'Add a note for your accountant…' : 'No note'} value=${t.note} onBlur=${(e) => e.target.value !== t.note && patch({ note: e.target.value })}></textarea>
      </div>
    </div>
    ${modal === 'split' && html`<${SplitModal} ctx=${ctx} t=${t} onClose=${() => setModal(null)} onSaved=${() => { load(); onChanged(); }} />`}
    ${modal === 'edit' && html`<${ManualTxnModal} ctx=${ctx} txn=${t} onClose=${() => setModal(null)} onSaved=${() => { load(); onChanged(); }} />`}
  </aside>`;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------
export function Transactions({ ctx, query }) {
  const { bid, biz, cats, byId, types, reloadAll } = ctx;
  const editable = ctx.can('edit_transactions');
  const params = Object.fromEntries(query);
  const page = Math.max(1, +(params.page || 1));
  const [data, setData] = useState(null);
  const [sel, setSel] = useState(new Set());
  const [open, setOpen] = useState(Number(params.open) || null);
  const [tick, setTick] = useState(0);
  const [search, setSearch] = useState(params.search || '');
  const [adding, setAdding] = useState(false);
  const qs = query.toString();
  const searchBox = useRef(); const wrap = useRef();
  const setParam = (patch) => go(bid, 'transactions', { ...params, page: '', open: '', ...patch });

  useEffect(() => { setSearch(params.search || ''); setSel(new Set()); }, [qs, bid]);
  useEffect(() => { if (Number(params.open)) setOpen(Number(params.open)); }, [params.open]);
  useEffect(() => { onScreen.transaction = open; onScreen.selected = [...sel]; }, [open, sel]);
  useEffect(() => () => { onScreen.transaction = null; onScreen.selected = []; }, []);
  useEffect(() => {
    let live = true;
    const q = new URLSearchParams(params); q.delete('page'); q.delete('open'); q.set('limit', PAGE); q.set('offset', (page - 1) * PAGE);
    api(`/b/${bid}/transactions?${q}`).then((d) => { if (live) { setData(d); } }).catch((e) => toast(e.message, 'error'));
    return () => { live = false; };
  }, [bid, qs, tick, ctx.version]);
  useEffect(() => { wrap.current?.scrollTo?.(0, 0); }, [qs]);
  useEffect(() => {
    if (search === (params.search || '')) return undefined;
    const h = setTimeout(() => setParam({ search }), 300);
    return () => clearTimeout(h);
  }, [search]);

  const rows = data?.rows || [];
  // Keyboard: / to search, arrows or j/k to move through the list, Escape to close the panel.
  useEffect(() => {
    const key = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.overlay, .popover')) return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
      if (e.key === 'Escape' && open && !typing) { setOpen(null); return; }
      if (typing) return;
      if (e.key === '/') { e.preventDefault(); searchBox.current?.focus(); return; }
      const step = e.key === 'ArrowDown' || e.key === 'j' ? 1 : e.key === 'ArrowUp' || e.key === 'k' ? -1 : 0;
      if (!step || !rows.length) return;
      e.preventDefault();
      const i = rows.findIndex((r) => r.id === open);
      const next = rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? 0 : i + step))];
      setOpen(next.id);
      document.getElementById(`txn-${next.id}`)?.scrollIntoView({ block: 'nearest' });
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [rows, open]);

  const refresh = () => { setTick((x) => x + 1); reloadAll(); };
  const setCat = (id, category_id) => guard(async () => { await api(`/b/${bid}/transactions/${id}`, { method: 'PATCH', body: { category_id } }); refresh(); });
  const bulk = (body) => guard(async () => { const r = await api(`/b/${bid}/transactions/bulk`, { method: 'POST', body: { ids: [...sel], ...body } }); toast(`${plural(r.updated, 'transaction')} updated${r.skipped ? `. ${plural(r.skipped, 'split transaction')} left as ${r.skipped === 1 ? 'it is' : 'they are'}: open ${r.skipped === 1 ? 'it' : 'them'} to change the split.` : ''}`); setSel(new Set()); refresh(); });
  const toggle = (id) => { const s = new Set(sel); if (s.has(id)) s.delete(id); else s.add(id); setSel(s); };
  const allSel = rows.length > 0 && rows.every((r) => sel.has(r.id));
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  const filterCat = Number(params.category) ? byId.get(+params.category) : Number(params.exact_category) ? byId.get(+params.exact_category) : null;
  const catFiltered = !!(params.category || params.exact_category);
  const hasFilters = ['search', 'category', 'exact_category', 'account', 'from', 'to', 'review', 'dir', 'payee', 'statement'].some((k) => params[k]);
  const sortBy = (k) => setParam({ sort: k, order: params.sort === k && params.order !== 'asc' ? 'asc' : params.sort === k ? '' : 'desc' });
  const current = params.sort || 'date';
  const sortProps = (k) => ({ class: 'sortable' + (k === 'amount' ? ' num' : ''), 'aria-sort': current === k ? (params.order === 'asc' ? 'ascending' : 'descending') : undefined, onClick: () => sortBy(k) });
  const arrow = (k) => (current === k ? html`<span class="sort-arrow">${params.order === 'asc' ? '↑' : '↓'}</span>` : '');
  const exportQ = new URLSearchParams(params); exportQ.delete('page'); exportQ.delete('open');

  return html`<div class=${'split' + (open ? ' with-drawer' : '')}>
    <div class="split-main" ref=${wrap}>
      <div class="toolbar">
        <div class="search"><${Icon} name="search" size=${14} /><input ref=${searchBox} placeholder="Search payee, description or amount" aria-label="Search transactions" value=${search} onInput=${(e) => setSearch(e.target.value)} />${search && html`<button class="iconbtn sm" aria-label="Clear search" onClick=${() => setSearch('')}><${Icon} name="x" size=${12} /></button>`}</div>
        <${CategoryPicker} cats=${cats} types=${types} value=${filterCat?.id} allowNone=${true} onChange=${(id) => setParam({ category: id == null ? 'none' : id, exact_category: '' })}>
          <button class=${'btn' + (catFiltered ? ' active' : '')}><${Icon} name="tag" size=${14} />${catFiltered ? (filterCat ? filterCat.name : 'Uncategorized') : 'Category'}</button>
        <//>
        <${RangeMenu} biz=${biz} from=${params.from} to=${params.to} allowAll onChange=${(r) => setParam(r)} />
        ${biz.accounts.length > 1 && html`<select class="btn" aria-label="Account" value=${params.account || ''} onChange=${(e) => setParam({ account: e.target.value })}><option value="">All accounts</option>${biz.accounts.map((a) => html`<option value=${a.id}>${a.name}${a.last4 ? ' ••' + a.last4 : ''}</option>`)}</select>`}
        <${Segmented} label="Direction" value=${params.dir || ''} options=${[{ value: '', label: 'All' }, { value: 'in', label: 'In' }, { value: 'out', label: 'Out' }]} onChange=${(v) => setParam({ dir: v })} />
        <button class=${'btn' + (params.review ? ' active warn' : '')} aria-pressed=${!!params.review} onClick=${() => setParam({ review: params.review ? '' : '1' })}>Needs review${biz.reviewCount ? html`<span class="count">${biz.reviewCount}</span>` : ''}</button>
        ${hasFilters && html`<button class="btn ghost" onClick=${() => go(bid, 'transactions')}>Clear</button>`}
        <span class="spacer" />
        ${editable && html`<button class="btn" onClick=${() => setAdding(true)}><${Icon} name="plus" size=${14} />Add</button>`}
        <a class="btn icon-only" href=${`/api/b/${bid}/export/transactions.csv?${exportQ}`} title="Download these transactions as CSV" aria-label="Download CSV"><${Icon} name="download" /></a>
      </div>
      ${(params.payee || params.statement) && html`<div class="notice plain">${params.payee ? html`Showing transactions with payee “${params.payee}”.` : 'Showing the transactions from one statement.'} <a href=${href(bid, 'transactions', { ...params, payee: '', statement: '', page: '' })}>Show all</a></div>`}
      ${editable && sel.size > 0 && html`<div class="bulkbar">
        <b>${sel.size} selected</b>
        <${CategoryPicker} cats=${cats} types=${types} onChange=${(id) => bulk({ category_id: id })}><button class="btn"><${Icon} name="tag" size=${14} />Set category</button><//>
        <button class="btn" onClick=${() => bulk({ needs_review: false })}><${Icon} name="check" size=${14} />Mark reviewed</button>
        <button class="btn ghost" onClick=${() => setSel(new Set())}>Cancel</button>
      </div>`}
      ${!data ? html`<div class="loading">Loading…</div>` : rows.length === 0 ? html`<${Empty} icon="list" title=${biz.txnCount ? 'Nothing matches these filters' : 'No transactions yet'}>${biz.txnCount ? 'Try a different search, or clear the filters.' : !ctx.can('upload_documents') ? 'Transactions appear here after statements are imported.' : html`Upload a bank statement (PDF or CSV) under <a href=${href(bid, 'documents')}>Documents</a> to get started.`}<//>` : html`
      <div class="table-wrap fill"><table class="table txns">
        <thead><tr>
          ${editable && html`<th class="chk"><input type="checkbox" checked=${allSel} onChange=${() => setSel(allSel ? new Set() : new Set(rows.map((r) => r.id)))} aria-label="Select all on this page" /></th>`}
          <th ...${sortProps('date')}>Date${arrow('date')}</th>
          <th ...${sortProps('payee')}>Description${arrow('payee')}</th>
          <th ...${sortProps('category')}>Category${arrow('category')}</th>
          <th class="acct">Account</th>
          <th ...${sortProps('amount')}>Amount${arrow('amount')}</th>
        </tr></thead>
        <tbody>${rows.map((t) => html`<tr key=${t.id} id=${`txn-${t.id}`} class=${'click' + (open === t.id ? ' selected' : '')} onClick=${() => setOpen(t.id)}>
          ${editable && html`<td class="chk" onClick=${(e) => e.stopPropagation()}><input type="checkbox" checked=${sel.has(t.id)} onChange=${() => toggle(t.id)} aria-label=${`Select ${t.payee}`} /></td>`}
          <td class="date">${shortDate(t.date)}</td>
          <td class="desc"><div class="desc-in"><span class="payee" title=${t.description}>${t.payee || t.description}</span>${t.method && t.method !== 'Other' ? html`<span class="method">${t.method}</span>` : ''}${t.needs_review ? html`<span class="badge warn">Review</span>` : ''}${t.note ? html`<span class="note-dot" title=${t.note} aria-label="Has a note"><${Icon} name="pencil" size=${12} /></span>` : ''}</div>
            <div class="sub-line"><span class="nowrap">${shortDate(t.date)}</span><span class="sub-cat">${t.is_split ? html`<${CatChip} split=${t.split_count} />` : html`<${CatChip} cat=${byId.get(t.category_id)} />`}</span></div></td>
          <td class="cat" onClick=${(e) => e.stopPropagation()}>
            ${!editable ? html`<${CatChip} cat=${byId.get(t.category_id)} split=${t.is_split ? t.split_count : undefined} />` : t.is_split ? html`<button class="cellbtn" onClick=${() => setOpen(t.id)}><${CatChip} split=${t.split_count} /></button>` : html`<${CategoryPicker} cats=${cats} types=${types} value=${t.category_id} onChange=${(id) => setCat(t.id, id)}><button class="cellbtn" aria-label=${`Category: ${byId.get(t.category_id)?.name || 'Uncategorized'}. Change`}><${CatChip} cat=${byId.get(t.category_id)} /></button><//>`}
          </td>
          <td class="acct muted">${t.account_last4 ? '••' + t.account_last4 : t.account_name}</td>
          <td class=${'num amt' + (t.amount > 0 ? ' pos' : '')}>${money(t.amount)}${catFiltered && t.is_split ? html`<div class="matched">${money(t.matched)} in this category</div>` : ''}</td>
        </tr>`)}</tbody>
      </table></div>
      <div class="pager">
        <button class="btn icon-only" disabled=${page <= 1} onClick=${() => go(bid, 'transactions', { ...params, page: page - 1 })} aria-label="Previous page">‹</button>
        <span>${page} of ${pages}</span>
        <button class="btn icon-only" disabled=${page >= pages} onClick=${() => go(bid, 'transactions', { ...params, page: page + 1 })} aria-label="Next page">›</button>
        <span class="spacer" />
        <span class="muted">${plural(data.total, 'transaction')}</span>
        <span class="pager-sums"><span>In <b>${money(data.in)}</b></span><span>Out <b>${money(data.out)}</b></span><span>Net <b>${money(data.sum)}</b></span></span>
      </div>`}
    </div>
    ${open && html`<${TxnDrawer} ctx=${ctx} id=${open} onClose=${() => setOpen(null)} onChanged=${refresh} />`}
    ${adding && html`<${ManualTxnModal} ctx=${ctx} onClose=${() => setAdding(false)} onSaved=${(t) => { refresh(); setOpen(t.id); }} />`}
  </div>`;
}
