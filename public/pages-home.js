import { ReviewProgress, REVIEW_STEPS } from './workflow.js';
import { html, useState, useEffect, api, useData, money, compactMoney, shortDate, longDate, dateTime, localDateTime, timeAgo, fileSize, go, href, plural, Icon, toast, guard, Field, confirmDialog, CategoryPicker, CatChip, Empty } from './lib.js';
import { Dropzone } from './pages-data.js';
import { AssistantSettings, useAssistant } from './assistant.js';

// =====================================================================
// Overview
// =====================================================================
function NetBars({ months }) {
  const W = 560; const H = 190; const top = 22; const bottom = H - 38;
  const maxPos = Math.max(0, ...months.map((m) => m.net)); const maxNeg = Math.max(0, ...months.map((m) => -m.net));
  const span = maxPos + maxNeg || 1;
  const zero = top + ((bottom - top) * maxPos) / span;
  const band = W / months.length; const bw = Math.min(34, band * 0.56);
  return html`<svg class="netbars" viewBox=${`0 0 ${W} ${H}`} role="img" aria-label=${`Net income by month: ${months.map((m) => `${m.label} ${money(m.net)}`).join(', ')}`}>
    <line x1="0" x2=${W} y1=${zero} y2=${zero} class="axis0" />
    ${months.map((m, i) => {
      const h = Math.max(1.5, (Math.abs(m.net) / span) * (bottom - top)); const x = band * i + (band - bw) / 2; const up = m.net >= 0;
      return html`<g key=${m.label}>
        <rect x=${x} y=${up ? zero - h : zero} width=${bw} height=${h} rx="3" class=${up ? 'pos' : 'neg'}><title>${m.label}: ${money(m.net)}</title></rect>
        <text x=${x + bw / 2} y=${up ? zero - h - 5 : zero + h + 12} text-anchor="middle" class="val">${compactMoney(m.net)}</text>
        <text x=${x + bw / 2} y=${H - 5} text-anchor="middle" class="lbl">${m.short}</text>
      </g>`;
    })}
  </svg>`;
}

function Coverage({ coverage }) {
  const yms = [...new Set(coverage.flatMap((a) => a.months.map((m) => m.ym)))].sort().slice(-24);
  const info = new Map(coverage.flatMap((a) => a.months).map((m) => [m.ym, m]));
  const cell = (m) => {
    if (!m) return html`<span class="cov none" />`;
    const text = m.state === 'full' ? (m.verify === 'ok' ? 'Statement imported and reconciled' : m.verify === 'failed' ? 'Imported, but it does not match the bank totals' : 'Imported, not verifiable against bank totals')
      : m.state === 'through' ? `Statement imported through ${shortDate(m.through)}; remaining days may be in the next statement${m.verify === 'failed' ? ' — bank checks failed' : m.verify === 'ok' ? ' — bank checks passed' : ' — bank totals not verified'}` : m.state === 'partial' ? 'Only part of this month is covered' : m.state === 'missing' ? 'No statement for this month yet' : 'Statement not expected yet';
    const cls = m.state === 'through' ? (m.verify === 'failed' ? 'bad' : 'through') : m.state === 'full' ? (m.verify === 'ok' ? 'ok' : m.verify === 'failed' ? 'bad' : 'unverified') : m.state;
    return html`<span class=${'cov ' + cls} title=${`${m.label}: ${text}`} role="img" aria-label=${`${m.label}: ${text}`}>${cls === 'ok' || cls === 'unverified' || cls === 'through' ? html`<${Icon} name="check" size=${12} />` : cls === 'bad' || cls === 'missing' || cls === 'partial' ? '!' : ''}</span>`;
  };
  return html`<div class="table-wrap"><table class="coverage">
    <thead><tr><th>Account</th>${yms.map((ym, i) => html`<th key=${ym}>${i === 0 || ym.endsWith('-01') ? html`<span class="yr">${ym.slice(0, 4)}</span>` : ''}${info.get(ym).short}</th>`)}</tr></thead>
    <tbody>${coverage.map((a) => { const by = new Map(a.months.map((m) => [m.ym, m])); return html`<tr key=${a.accountId}><td>${a.name}${a.last4 ? html` <span class="muted">••${a.last4}</span>` : ''}</td>${yms.map((ym) => html`<td key=${ym}>${cell(by.get(ym))}</td>`)}</tr>`; })}</tbody>
  </table></div>
  <div class="legend left"><span><span class="cov ok"><${Icon} name="check" size=${12} /></span>Reconciled</span><span><span class="cov unverified"><${Icon} name="check" size=${12} /></span>Imported, not verifiable</span><span><span class="cov missing">!</span>Missing</span><span><span class="cov through" />Imported through statement date</span><span><span class="cov pending" />Not due yet</span></div>`;
}

export function Overview({ ctx }) {
  const { bid, biz, reloadAll } = ctx;
  const [o] = useData(() => api(`/b/${bid}/overview`), [bid, ctx.version]);
  if (!o) return html`<div class="loading">Loading…</div>`;
  const learnLink = html`<a class="btn" href=${href(bid, 'learn')}><${Icon} name="learn" size=${14} />Watch a walkthrough</a>`;
  if (o.empty && !ctx.can('upload_documents')) return html`<${Empty} icon="book" title=${biz.name}>No statements have been imported for this business yet. <span class="learn-empty-link">${learnLink}</span><//>`;
  if (o.empty) {
    return html`<div class="page narrow">
      <div class="page-head"><div><h2>${biz.name}</h2><p class="muted">Start by adding this business's bank statements.</p></div>${learnLink}</div>
      <${Dropzone} ctx=${ctx} />
      <div class="steps">
        <div><b>1. Upload statements</b><span>PDF statements from the bank, or CSV exports. One file per month is typical.</span></div>
        <div><b>2. Review</b><span>Nexgen_accounting categorizes what it recognizes and asks you about the rest, grouped by payee.</span></div>
        <div><b>3. Read the reports</b><span>Profit & Loss, Balance Sheet and cash flow, ready to print or send as Excel.</span></div>
      </div>
    </div>`;
  }
  const missing = o.coverage.filter((a) => a.missing.length);
  const range = `${shortDate(o.from)} – ${shortDate(o.to)}`;
  const draft = o.review > 0 || o.uncategorized > 0 || o.statements.failed > 0 || o.statements.unverified > 0 || o.unresolved?.length > 0;
  const items = [
    o.review > 0 ? { warn: true, text: `${plural(o.review, 'transaction')} need review`, sub: 'Reports are a draft until these are confirmed.', link: href(bid, 'review'), action: 'Review' } : { text: 'Every transaction has been reviewed' },
    o.uncategorized > 0 ? { warn: true, text: `${plural(o.uncategorized, 'transaction')} have no category`, sub: 'They show up as “Uncategorized” in the reports.', link: href(bid, 'transactions', { category: 'none' }), action: 'Open' } : null,
    o.statements.failed > 0 ? { bad: true, text: `${plural(o.statements.failed, 'statement')} do not match the bank totals`, sub: 'Open Documents and check them before trusting the numbers.', link: href(bid, 'documents'), action: 'Open' } : null,
    o.statements.n > 0 && !o.statements.failed ? (o.statements.unverified ? { text: `${o.statements.ok} of ${plural(o.statements.n, 'statement')} match the bank to the cent`, sub: `${o.statements.unverified} could not be checked (no balances in the file).`, link: href(bid, 'documents'), action: 'Open' } : { text: `All ${plural(o.statements.n, 'statement')} match the bank to the cent` }) : null,
    ...missing.map((a) => ({ warn: true, text: `${a.name}${a.last4 ? ' ••' + a.last4 : ''} is missing ${a.missing.length > 3 ? plural(a.missing.length, 'month') : a.missing.join(', ')}`, sub: `Statements cover it through ${shortDate(a.through)}.`, link: href(bid, 'documents'), action: ctx.can('upload_documents') ? 'Upload' : 'View' })),
    o.gaps > 0 ? { warn: true, text: 'A statement seems to be missing in the middle', sub: 'One beginning balance does not continue from the previous ending balance.', link: href(bid, 'documents'), action: 'Open' } : null,
    o.balanced ? { warn: !!o.unresolved?.length, text: o.unresolved?.length ? 'The equation balances; accounts still need attention' : 'The balance sheet equation balances', sub: o.unresolved?.length ? 'Unmatched transfers or card payments remain. Check the other accounts before relying on the balance sheet.' : '', link: href(bid, 'balance'), action: 'Check' } : { bad: true, text: 'The balance sheet is out of balance', link: href(bid, 'balance'), action: 'Open' },
    biz.closed_through ? { lock: true, text: `Books are closed through ${shortDate(biz.closed_through)}`, link: ctx.accountant ? href(bid, 'settings') : null, action: 'Change' } : null,
    !ctx.accountant ? null : o.backup ? { text: `Last backup ${timeAgo(o.backup.createdAt)}`, link: href(bid, 'settings'), action: 'Backups' } : { warn: true, text: 'No backup yet', link: href(bid, 'settings'), action: 'Back up' },
  ].filter(Boolean);
  const kpi = (label, value, sub, link) => html`<a class="kpi" href=${link}><span class="kpi-label">${label}</span><span class="kpi-value">${value}</span><span class="kpi-sub">${sub}</span></a>`;
  return html`<div class="page">
    <div class="page-head">
      <div><h2>${biz.name}</h2><p class="muted">${biz.entity_type ? `${biz.entity_type} · ` : ''}Books from ${shortDate(o.firstDate)} to ${shortDate(o.lastDate)} · ${plural(o.transactions, 'transaction')}</p></div>
      <div class="page-actions">${ctx.can('upload_documents') && html`<a class="btn" href=${href(bid, 'documents', { action: 'import' })}><${Icon} name="upload" size=${14} />Import statements</a>`}<a class="btn primary" href=${`/api/b/${bid}/reports/workbook?from=${o.from}&to=${o.to}`}><${Icon} name="table" size=${14} />Excel for the accountant</a></div>
    </div>
    <${ReviewProgress} ctx=${ctx} overview=${o} />
    <div class="kpis">
      ${kpi('Cash in the bank', money(o.cash), `as of ${shortDate(o.to)}`, href(bid, 'accounts'))}
      ${kpi(draft ? 'Draft income' : 'Income', money(o.income), range, href(bid, 'pnl', { from: o.from, to: o.to }))}
      ${kpi(draft ? 'Draft costs and expenses' : 'Costs and expenses', money(o.costs), range, href(bid, 'pnl', { from: o.from, to: o.to }))}
      ${kpi(draft ? 'Draft net income' : 'Net income', money(o.netIncome), draft ? 'Pending review — not final profit' : o.income ? `${((o.netIncome / o.income) * 100).toFixed(1)}% of income` : range, href(bid, 'pnl', { from: o.from, to: o.to }))}
    </div>
    <div class="cols">
      <section class="card">
        <h3>Books status</h3>
        <ul class="status">${items.map((it, i) => html`<li key=${i} class=${it.bad ? 'bad' : it.warn ? 'warn' : it.lock ? 'lock' : 'ok'}>
          <span class="status-icon"><${Icon} name=${it.bad || it.warn ? 'alert' : it.lock ? 'lock' : 'check'} size=${14} /></span>
          <div class="grow"><div>${it.text}</div>${it.sub && html`<div class="muted small">${it.sub}</div>`}</div>
          ${it.link && html`<a class="btn sm" href=${it.link}>${it.action}</a>`}
        </li>`)}</ul>
      </section>
      <section class="card">
        <h3>${draft ? 'Draft net income by month' : 'Net income by month'} <span class="muted">${o.from.slice(0, 4)}</span></h3>
        <${NetBars} months=${o.months} />
      </section>
    </div>
    ${o.coverage.length > 0 && html`<section class="card"><h3>Statements on file</h3><${Coverage} coverage=${o.coverage} /></section>`}
  </div>`;
}

// =====================================================================
// Review queue
// =====================================================================
export function Review({ ctx }) {
  const { bid, cats, byId, types, reloadAll } = ctx;
  const [groups, reload] = useData(() => api(`/b/${bid}/review`), [bid, ctx.version]);
  const [remember, setRemember] = useState(ctx.can('manage_rules'));
  const [open, setOpen] = useState(new Set());
  const [busy, setBusy] = useState(null);
  const [choice, setChoice] = useState({});
  const [stage, setStage] = useState(null);
  const [o] = useData(() => api(`/b/${bid}/overview`), [bid, ctx.version]);
  const startAll = () => guard(async () => { const r = await api(`/b/${bid}/review/start`, { method: 'POST' }); toast(`${plural(r.changed, 'automatic match')} added to review`); reload(); reloadAll(); });
  if (!groups) return html`<div class="loading">Loading…</div>`;
  const total = groups.reduce((s, g) => s + g.count, 0);
  const counts = Object.fromEntries(REVIEW_STEPS.map((s) => [s.id, groups.filter((g) => g.stage === s.id).reduce((n, g) => n + g.count, 0)]));
  const active = stage || REVIEW_STEPS.find((s) => counts[s.id])?.id || 'transfers';
  const step = REVIEW_STEPS.find((s) => s.id === active);
  const visible = groups.filter((g) => g.stage === active);
  const needsAccount = (g, cid) => ['transfer', 'cc_payment'].includes(byId.get(cid)?.key) && !g.linkedAccount;
  const picked = (g) => (g.key in choice ? choice[g.key] : g.category_id);
  const answer = async (g) => {
    const category_id = picked(g); if (!category_id || busy || needsAccount(g, category_id)) return;
    setBusy(g.key);
    const r = await guard(() => api(`/b/${bid}/transactions/bulk`, { method: 'POST', body: { ids: g.items.map((i) => i.id), category_id, remember } }));
    setBusy(null);
    if (r) { toast(`${plural(g.count, 'transaction')} confirmed as ${byId.get(category_id)?.name}${r.rule ? '. Remembered for next time.' : '.'}`); reload(); reloadAll(); }
  };
  const flip = (k) => { const s = new Set(open); if (s.has(k)) s.delete(k); else s.add(k); setOpen(s); };
  if (!groups.length) return html`<div class="page"><${ReviewProgress} ctx=${ctx} overview=${o} onStartAll=${ctx.can('edit_transactions') ? startAll : undefined} /><${Empty} icon="check" title="Review queue complete">Check your statements and balance sheet next. You can include automatic matches above if you want to confirm those too.<//>${o?.unresolved?.length ? html`<div class="notice">Some transfers or card balances are unresolved. <a href=${href(bid, 'balance')}>Check the balance sheet</a></div>` : ''}</div>`;
  return html`<div class="review-page">
    <div class="pad"><${ReviewProgress} ctx=${ctx} overview=${o} onStartAll=${ctx.can('edit_transactions') ? startAll : undefined} />
    <nav class="review-stages" aria-label="Review steps">${REVIEW_STEPS.map((s, i) => html`<button class=${'btn ' + (active === s.id ? 'primary' : '')} aria-current=${active === s.id ? 'step' : undefined} onClick=${() => setStage(s.id)}>${i + 1}. ${s.title} · ${counts[s.id]}</button>`)}</nav>
    <h2>${step.title}</h2><p class="review-help">${step.help}</p></div>
    <div class="toolbar">
      <div class="stat"><b>${plural(total, 'transaction')}</b><span class="muted">in ${plural(groups.length, 'group')}, largest first</span></div>
      <span class="spacer" />
      ${ctx.can('edit_transactions') && ctx.can('manage_rules') && html`<label class="check inline" title="Creates a rule for the payee, so the next statement does not ask again"><input type="checkbox" checked=${remember} onChange=${(e) => setRemember(e.target.checked)} />Remember my answers</label>`}
      <a class="btn" href=${href(bid, 'transactions', { review: 1 })}><${Icon} name="list" size=${14} />See as a list</a>
    </div>
    <div class="notice plain">${ctx.can('edit_transactions') ? 'Each row is one payee. Confirm the suggested category or choose another one.' : 'These transactions are waiting for review. Your accountant can confirm their categories.'}</div>
    ${!visible.length && html`<div class="card stage-complete"><h3>This step is complete</h3><p>No transactions remain in ${step.title.toLowerCase()}.</p><button class="btn primary" onClick=${() => setStage(REVIEW_STEPS.find((s) => counts[s.id])?.id || null)}>Continue to the next step</button></div>`}
    <div class="rv" role="list">
      <div class="rv-row rv-head" aria-hidden="true"><span /><span>Payee</span><span class="num">Total</span><span>Category</span><span>Why it is here</span><span /></div>
      ${visible.map((g) => { const isOpen = open.has(g.key); const cat = byId.get(picked(g)); return html`<div key=${g.key} class=${'rv-group' + (isOpen ? ' open' : '')} role="listitem">
        <div class="rv-row">
          <button class="chevbtn rv-chev" aria-expanded=${isOpen} aria-label=${`Show the ${plural(g.count, 'transaction')} for ${g.payee}`} onClick=${() => flip(g.key)}><span class=${'chev' + (isOpen ? ' open' : '')}><${Icon} name="right" size=${13} /></span></button>
          <div class="rv-payee"><b>${g.payee || '(no name)'}</b><div class="muted small">${plural(g.count, 'transaction')} · ${g.dir === 'in' ? 'money in' : 'money out'} · ${g.first === g.last ? shortDate(g.first) : `${shortDate(g.first, false)} – ${shortDate(g.last)}`}</div></div>
          <div class=${'rv-total num amt' + (g.total > 0 ? ' pos' : '')}>${money(g.total)}</div>
          <div class="rv-cat">${ctx.can('edit_transactions') ? html`<${CategoryPicker} cats=${cats} types=${types} value=${picked(g)} allowNone=${false} onChange=${(id) => setChoice({ ...choice, [g.key]: id })}><button class="btn picker" aria-label=${`Category for ${g.payee}: ${cat?.name || 'none'}. Change`}><${CatChip} cat=${cat} /><${Icon} name="down" size=${14} /></button><//>` : html`<${CatChip} cat=${cat} />`}</div>
          <div class="rv-why muted">${g.why}${needsAccount(g, picked(g)) && html`<div class="warn-text">Choose the actual purpose, or <a href=${href(bid, 'accounts')}>add the other business account</a> before confirming this as a transfer.</div>`}</div>
          <div class="rv-act">${ctx.can('edit_transactions') && html`<button class="btn primary sm" disabled=${!picked(g) || busy !== null || needsAccount(g, picked(g))} onClick=${() => answer(g)}>${busy === g.key ? 'Saving…' : 'Confirm'}</button>`}</div>
        </div>
        ${isOpen && html`<div class="rv-items">${g.items.map((i) => html`<a key=${i.id} class="rv-item" href=${href(bid, 'transactions', { payee: g.payee, open: i.id })}><span class="muted nowrap">${shortDate(i.date)}</span><span class="mono ellipsis">${i.description}</span><span class="num">${money(i.amount)}</span></a>`)}</div>`}
      </div>`; })}
    </div></div>`;
}

// =====================================================================
// Activity
// =====================================================================
const KIND_ICON = { import: 'folder', transaction: 'list', rule: 'zap', category: 'tag', payee: 'users', journal: 'book', settings: 'gear', account: 'wallet', business: 'building' };
export function Activity({ ctx }) {
  const [a] = useData(() => api(`/b/${ctx.bid}/activity?limit=300`), [ctx.bid, ctx.version]);
  if (!a) return html`<div class="loading">Loading…</div>`;
  if (!a.rows.length) return html`<${Empty} icon="clock" title="No activity yet">Imports, category changes and other edits are listed here as they happen.<//>`;
  let day = '';
  return html`<div class="page narrow"><ul class="activity">${a.rows.map((r) => {
    const when = dateTime(r.at); const d = when.split(',').slice(0, 2).join(','); const head = d !== day; day = d;
    return html`${head ? html`<li key=${'d' + r.id} class="day">${d}</li>` : ''}<li key=${r.id}><span class="status-icon plain"><${Icon} name=${KIND_ICON[r.kind] || 'clock'} size=${14} /></span><span class="grow">${r.summary}${r.actor === 'assistant' ? html` <span class="badge ai" title="Done by the AI assistant">AI</span>` : ''}</span><span class="muted small nowrap">${when.split(',').pop().trim()}</span></li>`;
  })}</ul>${a.total > a.rows.length ? html`<p class="muted small">Showing the latest ${a.rows.length} of ${a.total} entries.</p>` : ''}</div>`;
}

// =====================================================================
// Settings
// =====================================================================
const ENTITY_TYPES = ['', 'Sole proprietorship', 'LLC', 'S corporation', 'Corporation', 'Partnership', 'Nonprofit', 'Personal'];

export function Settings({ ctx, query }) {
  useEffect(() => {
    if (query?.get('section') === 'assistant') document.getElementById('assistant-settings')?.scrollIntoView({block:'start'});
  }, [query?.get('section')]);
  const { bid, biz, reloadAll } = ctx;
  const [name, setName] = useState(biz.name);
  const [type, setType] = useState(biz.entity_type || '');
  const [closeDate, setCloseDate] = useState(biz.closed_through || '');
  const [backups, reloadBackups] = useData(() => api('/backups'), [ctx.version]);
  const [app] = useData(() => api('/app'), []);
  const [busy, setBusy] = useState(false);
  const ai = useAssistant(ctx.user.id);
  const patch = (body, done) => guard(async () => { await api(`/businesses/${bid}`, { method: 'PATCH', body }); toast(done); reloadAll(); });
  const closeBooks = async () => {
    if (!closeDate) return;
    const pending = (await guard(() => api(`/b/${bid}/transactions?review=1&to=${closeDate}&limit=1`)))?.total || 0;
    const body = `${pending ? `${plural(pending, 'transaction')} in that period still need review, and they cannot be confirmed while it is closed. ` : ''}Transactions, statements and journal entries on or before that date can no longer be changed, and rules will skip them. You can reopen the books here at any time.`;
    if (!(await confirmDialog({ title: `Close the books through ${longDate(closeDate)}?`, body, confirmLabel: pending ? 'Close anyway' : 'Close the books' }))) return;
    patch({ closed_through: closeDate }, 'Books closed');
  };
  const backupNow = async () => { setBusy(true); const r = await guard(() => api('/backups', { method: 'POST' })); setBusy(false); if (r) { toast('Backup saved'); reloadBackups(); } };
  const restore = async (b) => {
    if (!(await confirmDialog({ title: 'Go back to this backup?', body: `Every business returns to how it was on ${localDateTime(b.createdAt)}. Changes made after that are undone. The current state is backed up first, so this can be reversed.`, confirmLabel: 'Restore backup', danger: true }))) return;
    const r = await guard(() => api('/backups/restore', { method: 'POST', body: { name: b.name } }));
    if (r) { toast('Backup restored'); setTimeout(() => location.reload(), 600); }
  };
  const remove = async () => {
    if (!(await confirmDialog({ title: `Delete ${biz.name}?`, body: `This removes the business with its ${plural(biz.txnCount, 'transaction')}, statements, categories and rules. A backup is saved first, so it can be brought back from Backups.`, confirmLabel: 'Delete business', danger: true, typeToConfirm: biz.name }))) return;
    const r = await guard(() => api(`/businesses/${bid}`, { method: 'DELETE' }));
    if (r) { localStorage.removeItem(`nexgen.${ctx.user.id}.business`); toast(`${biz.name} deleted`); location.hash = ''; setTimeout(() => location.reload(), 300); }
  };
  const REASON = { manual: 'Saved by you', auto: 'Automatic', startup: 'When the app started', download: 'Before a download', 'before-delete': 'Before deleting', 'before-restore': 'Before a restore', 'before-upgrade': 'Before an app update', 'before-assistant': 'Before the assistant made changes' };
  return html`<div class="page narrow settings">
    <section class="card">
      <h3>Business</h3>
      <div class="row2">
        <${Field} label="Legal name"><input value=${name} onInput=${(e) => setName(e.target.value)} /><//>
        <${Field} label="Entity type"><select value=${type} onChange=${(e) => setType(e.target.value)}>${ENTITY_TYPES.map((t) => html`<option value=${t}>${t || 'Not set'}</option>`)}</select><//>
      </div>
      <div class="card-actions"><button class="btn primary" disabled=${!name.trim() || (name === biz.name && type === (biz.entity_type || ''))} onClick=${() => patch({ name, entity_type: type }, 'Business updated')}>Save</button></div>
    </section>

    <${AssistantSettings} userId=${ctx.user.id} />
    <section class="card"><h3>Client AI providers</h3><p class="muted">Manage shared provider connections, API keys and available models for client accounts.</p>
      <div class="card-actions left"><a class="btn" href=${href(bid,'access',{tab:'providers'})}>Manage AI providers</a></div></section>


    <section class="card">
      <h3>Close the books</h3>
      <p class="muted">After you file taxes or hand a period to your accountant, close it so the numbers you reported cannot change by accident.</p>
      ${biz.closed_through ? html`<div class="flag-note lock"><${Icon} name="lock" size=${14} /><span>Closed through <b>${longDate(biz.closed_through)}</b>. Everything on or before that date is locked.</span></div>` : ''}
      <div class="inline-form">
        <${Field} label=${biz.closed_through ? 'Change the closing date' : 'Close through'}><input type="date" value=${closeDate} onInput=${(e) => setCloseDate(e.target.value)} /><//>
        <button class="btn" disabled=${!closeDate || closeDate === biz.closed_through} onClick=${closeBooks}><${Icon} name="lock" size=${14} />Close the books</button>
        ${biz.closed_through && html`<button class="btn" onClick=${() => { setCloseDate(''); patch({ closed_through: null }, 'Books reopened'); }}>Reopen</button>`}
      </div>
    </section>

    <section class="card">
      <h3>Backups</h3>
      <p class="muted">Nexgen_accounting saves a copy of all your books automatically every few hours while you work, when it starts, and before anything is deleted. Backups cover every business at once.</p>
      <div class="card-actions left">
        <button class="btn" disabled=${busy} onClick=${backupNow}><${Icon} name="shield" size=${14} />Back up now</button>
        <a class="btn" href="/api/backups/download"><${Icon} name="download" size=${14} />Download everything (.zip)</a>
      </div>
      ${backups && html`<p class="muted small">Kept in <span class="mono">${backups.dir}</span>. Copy the downloaded .zip to another drive or cloud folder to protect against losing this computer.</p>
      ${backups.backups.length ? html`<div class="table-wrap"><table class="table compact">
        <thead><tr><th>When</th><th>Why</th><th class="num">Size</th><th /></tr></thead>
        <tbody>${backups.backups.slice(0, 12).map((b) => html`<tr key=${b.name}><td class="nowrap">${localDateTime(b.createdAt)}</td><td>${REASON[b.reason] || b.reason}</td><td class="num">${fileSize(b.size)}</td><td class="actions always"><button class="btn sm" onClick=${() => restore(b)}>Restore</button></td></tr>`)}</tbody>
      </table></div>${backups.backups.length > 12 ? html`<p class="muted small">${backups.backups.length - 12} older backups are in the folder.</p>` : ''}` : html`<p class="muted">No backups yet.</p>`}`}
    </section>

    <section class="card">
      <h3>About</h3>
      <dl class="about">
        <dt>Version</dt><dd>Nexgen_accounting ${app?.version || ''}</dd>
        <dt>Your data</dt><dd class="mono">${app?.dataDir || ''}</dd>
        <dt>Assistant privacy</dt><dd>${!ai ? 'Loading assistant status…' : ai.provider === 'local' ? 'Your books are stored on the Mac mini. Your accountant assistant sends questions and relevant book details to your local model server.' : ai.configured ? 'Your books are stored on the Mac mini. Your accountant assistant sends questions and relevant book details to Anthropic.' : 'Your books are stored on the Mac mini. Your accountant assistant is off.'}</dd>
        <dt>Method</dt><dd>Cash basis. Statements are the source of truth: each one is checked against the bank's own totals when it is imported.</dd>
      </dl>
      <div class="card-actions left"><button class="btn" onClick=${async () => { if (await confirmDialog({ title: 'Quit Nexgen_accounting?', body: 'The app stops and this page will no longer load until you open Nexgen_accounting again. Your data is saved.', confirmLabel: 'Quit' })) { await guard(() => api('/quit', { method: 'POST' })); toast('Nexgen_accounting has stopped. You can close this tab.'); } }}>Quit the app</button></div>
    </section>

    <section class="card danger-zone">
      <h3>Delete this business</h3>
      <p class="muted">Removes ${biz.name} and everything in it from Nexgen_accounting. Other businesses are not affected.</p>
      <div class="card-actions left"><button class="btn danger" onClick=${remove}><${Icon} name="trash" size=${14} />Delete ${biz.name}</button></div>
    </section>
  </div>`;
}
