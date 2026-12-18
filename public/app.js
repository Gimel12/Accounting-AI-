import { Agents } from './agents.js';
import { Learn } from './learn.js';
import { ClientAi } from './client-ai.js';
import { Documents } from './documents.js';
import { AuthGate, PasswordModal } from './auth.js';
import { ClientAccess } from './access.js';
import { html, render, useState, useEffect, api, useRoute, go, href, shortDate, Icon, Toasts, Dialogs, ErrorBoundary, toast, guard, Modal, Field, Popover } from './lib.js';
import { Overview, Review, Activity, Settings } from './pages-home.js';
import { Accounts, Categories, Rules, Payees, Journal, Dropzone, AccountModal, JournalModal } from './pages-data.js';
import { Transactions, ManualTxnModal } from './pages-txns.js';
import { ProfitLoss, BalanceSheet, Insights } from './reports.js';
import { Assistant, AssistantBoundary } from './assistant.js';

const PAGES = {
  agents: { title: 'Agents', comp: Agents },
  learn: { title: 'Learn', comp: Learn },
  'client-ai': { title: 'Client AI', comp: ClientAi },
  access: { title: 'Client access', comp: ClientAccess },
  home: { title: 'Overview', comp: Overview },
  review: { title: 'Review', comp: Review },
  accounts: { title: 'Accounts', comp: Accounts },
  transactions: { title: 'Transactions', comp: Transactions },
  categories: { title: 'Categories', crumb: 'Transactions', comp: Categories },
  rules: { title: 'Rules', crumb: 'Transactions', comp: Rules },
  payees: { title: 'Payees', crumb: 'Transactions', comp: Payees },
  documents: { title: 'Documents', comp: Documents },
  pnl: { title: 'Profit & Loss', crumb: 'Reports', comp: ProfitLoss },
  balance: { title: 'Balance Sheet', crumb: 'Reports', comp: BalanceSheet },
  insights: { title: 'Insights', crumb: 'Reports', comp: Insights },
  journal: { title: 'Journal entries', crumb: 'Accounting', comp: Journal },
  activity: { title: 'Activity', crumb: 'Accounting', comp: Activity },
  settings: { title: 'Settings', comp: Settings },
};
const ENTITY_TYPES = ['', 'Sole proprietorship', 'LLC', 'S corporation', 'Corporation', 'Partnership', 'Nonprofit', 'Personal'];

function BusinessModal({ onClose, onSaved }) {
  const [name, setName] = useState('');
  const [type, setType] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const b = await guard(() => api('/businesses', { method: 'POST', body: { name, entity_type: type } }));
    setBusy(false);
    if (b) { toast(`${b.name} created`); onSaved(b.id); onClose(); }
  };
  return html`<${Modal} title="Add a business" onClose=${onClose}>
    <div class="modal-body">
      <p class="muted">Each business keeps its own accounts, categories, rules and reports.</p>
      <${Field} label="Legal name"><input data-autofocus value=${name} onInput=${(e) => setName(e.target.value)} onKeyDown=${(e) => e.key === 'Enter' && save()} placeholder="Acme Services LLC" /><//>
      <${Field} label="Entity type"><select value=${type} onChange=${(e) => setType(e.target.value)}>${ENTITY_TYPES.map((t) => html`<option value=${t}>${t || 'Not set'}</option>`)}</select><//>
    </div>
    <div class="modal-foot"><span class="spacer" /><button class="btn" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy || !name.trim()} onClick=${save}>Create business</button></div>
  <//>`;
}

function Welcome({ onCreated, user, logout, route }) {
  const [modal, setModal] = useState(null);
  const [directory, setDirectory] = useState(false);
  const accountant = user.role === 'accountant';
  if (route.page === 'learn') return html`<main><header class="topbar"><a class="btn" href="#/">Back to workspace</a><h1>Learn</h1></header>
    <div class="content"><${Learn} ctx=${{user, accountant}} query=${route.query} /></div></main>`;
  if (directory && accountant) return html`<main><header class="topbar"><button class="btn" onClick=${() => setDirectory(false)}>Back to workspace</button><h1>Client access</h1></header>
    <div class="content"><${ClientAccess} ctx=${{ businesses: [] }} /></div></main>`;
  return html`<div class="welcome">
    <img class="logo-img" src="/icon.svg" alt="" width="64" height="64" />
    <h1>Nexgen_accounting</h1>
    <p>${accountant ? 'Add a business to start its books, or create a client login and assign a business later.' : 'Your accountant has not assigned a business to this login yet.'}</p>
    <div class="welcome-actions">${accountant && html`<button class="btn primary lg" onClick=${() => setModal('business')}>Add your first business</button>
      <button class="btn lg" onClick=${() => setDirectory(true)}>Client access</button>`}</div>
    <div class="welcome-actions"><a class="btn" href="#/learn">Learn</a><button class="btn" onClick=${() => setModal('password')}>Change password</button><button class="btn" onClick=${logout}>Sign out</button></div>
    ${modal === 'business' && html`<${BusinessModal} onClose=${() => setModal(null)} onSaved=${onCreated} />`}
    ${modal === 'password' && html`<${PasswordModal} onClose=${() => setModal(null)} />`}
  </div>`;
}

function NavItem({ bid, page, current, icon, label, sub, count, warn }) {
  const on = current === page;
  return html`<a class=${'nav-item' + (sub ? ' sub' : '') + (on ? ' on' : '')} href=${href(bid, page)} aria-current=${on ? 'page' : undefined}>
    ${icon && html`<${Icon} name=${icon} />`}<span class="nav-text">${label}</span>${count ? html`<span class=${'count' + (warn ? ' warn' : '')}>${count}</span>` : ''}
  </a>`;
}

function App({ user, logout }) {
  const accountant = user.role === 'accountant';
  const pref = name => `nexgen.${user.id}.${name}`;
  const uploadCache = pref('uploads');
  const route = useRoute();
  const [businesses, setBusinesses] = useState(null);
  const [catData, setCatData] = useState(null);
  const [modal, setModal] = useState(null);
  const [version, setVersion] = useState(0);
  const [uploadBatches, setUploadBatches] = useState(() => { try { return JSON.parse(sessionStorage.getItem(uploadCache) || '{}'); } catch { return {}; } });
  const [navOpen, setNavOpen] = useState(false);
  const [hidden, setHidden] = useState(() => localStorage.getItem(pref('nav')) === 'hidden');
  const [down, setDown] = useState(false);
  const [aiOpen, setAiOpen] = useState(() => localStorage.getItem(pref('assistant')) === 'open');

  const loadBiz = () => api('/businesses').then((b) => { setBusinesses(b); setDown(false); }).catch((e) => { if (businesses === null) setDown(e.message); else toast(e.message, 'error'); });
  useEffect(() => { loadBiz(); }, []);

  const saved = Number(localStorage.getItem(pref('business')));
  const bid = businesses?.find((b) => b.id === route.bid)?.id ?? businesses?.find((b) => b.id === saved)?.id ?? businesses?.[0]?.id ?? null;
  const biz = businesses?.find((b) => b.id === bid);
  const grants = user.grants?.find(g => g.business_id === bid)?.permissions || [];
  const can = permission => accountant || grants.includes(permission);
  const allowed = name => Object.hasOwn(PAGES, name) && (name === 'agents' ? accountant || (can('use_agents') && (user.ai?.model || can('use_grok') || can('use_hermes'))) : name === 'client-ai' ? !accountant : accountant || !['settings', 'access'].includes(name));
  const page = allowed(route.page) ? route.page : 'home';

  // A link can point at a business created in another tab: refresh the list once before giving up on it.
  const [probed, setProbed] = useState(null);
  const unknown = !!(businesses && route.bid && !businesses.some((b) => b.id === route.bid));
  useEffect(() => { if (unknown && probed !== route.bid) loadBiz().then(() => setProbed(route.bid)); }, [unknown, route.bid]);
  useEffect(() => {
    if (!bid || (unknown && probed !== route.bid)) return;
    if ((route.bid === bid || (!route.bid && route.page === 'learn')) && allowed(route.page)) localStorage.setItem(pref('business'), bid);
    else location.replace(href(bid, 'home'));
  }, [bid, route.bid, route.page, unknown, probed]);
  const loadCats = () => bid && api(`/b/${bid}/categories`).then((d) => setCatData({ bid, ...d })).catch((e) => toast(e.message, 'error'));
  useEffect(() => { loadCats(); }, [bid]);
  useEffect(() => { if (biz) document.title = `${PAGES[page].title} · ${biz.name}`; else document.title = 'Nexgen_accounting'; }, [page, biz?.name]);
  useEffect(() => { setNavOpen(false); }, [route.page, route.bid]);
  useEffect(() => { localStorage.setItem(pref('nav'), hidden ? 'hidden' : 'shown'); }, [hidden]);
  useEffect(() => { localStorage.setItem(pref('assistant'), aiOpen ? 'open' : 'closed'); }, [aiOpen]);

  if (down) return html`<div class="welcome"><img class="logo-img" src="/icon.svg" alt="" width="64" height="64" /><h1>Nexgen_accounting is not running</h1><p>${down}</p><button class="btn primary" onClick=${() => location.reload()}>Try again</button></div>`;
  if (!businesses) return html`<div class="loading full">Loading…</div>`;
  if (!businesses.length) return html`<${Welcome} user=${user} logout=${logout} route=${route} onCreated=${async (id) => { await loadBiz(); go(id, 'home'); }} /><${Toasts} /><${Dialogs} />`;
  if (!biz || !catData || catData.bid !== bid) return html`<div class="loading full">Loading…</div>`;

  const reloadAll = () => { loadBiz(); loadCats(); setVersion((v) => v + 1); };
  const saveUploads = (next) => { setUploadBatches(next); try { sessionStorage.setItem(uploadCache, JSON.stringify(next)); } catch {} };
  const uploadComplete = (results, forBusiness = bid, folderId = null) => {
    saveUploads({ ...uploadBatches, [forBusiness]: results });
    setModal(null); reloadAll(); go(forBusiness, 'documents', { folder: folderId });
  };
  const dismissUpload = () => { const next = { ...uploadBatches }; delete next[bid]; saveUploads(next); };
  const ctx = { user, accountant, can, bid, biz, businesses, cats: catData.categories, byId: new Map(catData.categories.map((c) => [c.id, c])), types: catData.types, uncategorized: catData.uncategorized, reloadAll, version, uploadComplete, uploadResults: uploadBatches[bid], dismissUpload };
  const P = PAGES[page];
  const toggleNav = () => (matchMedia('(max-width: 760px)').matches ? setNavOpen(!navOpen) : setHidden(!hidden));

  return html`<div class=${'app' + (hidden ? ' nav-hidden' : '') + (navOpen ? ' nav-open' : '') + (page !== 'agents' && accountant && aiOpen ? ' ai-open' : '')}>
    <a class="skip" href="#main">Skip to content</a>
    ${navOpen && html`<div class="scrim" onClick=${() => setNavOpen(false)} />`}
    <aside class="side no-print" aria-label="Navigation">
      <div class="side-top">
        <div class="workspace-brand"><img src="/icon.svg" alt="" width="24" height="24" /><span>Nexgen<span class="brand-light">_accounting</span></span></div>
        <${Popover} width=${280} button=${html`<button class="switcher" title=${biz.name} aria-label=${`Business: ${biz.name}. Switch business`}><span class="avatar" style=${{ background: biz.color }}>${biz.name[0]}</span><span class="switcher-name">${biz.name}</span><${Icon} name="down" size=${14} /></button>`}>
          ${(close) => html`<div class="menu">
            <div class="menu-label">Businesses</div>
            <div class="menu-scroll">${businesses.map((b) => html`<button key=${b.id} class=${'menu-item' + (b.id === bid ? ' on' : '')} onClick=${() => { close(); go(b.id, page); }}>
              <span class="avatar sm" style=${{ background: b.color }}>${b.name[0]}</span><span class="grow ellipsis">${b.name}</span>${b.reviewCount ? html`<span class="count warn">${b.reviewCount}</span>` : ''}${b.id === bid ? html`<${Icon} name="check" size=${14} />` : ''}
            </button>`)}</div>
            ${accountant && html`<div class="menu-sep" />
            <button class="menu-item" onClick=${() => { close(); setModal('business'); }}><${Icon} name="plus" size=${14} />Add a business</button>
            <a class="menu-item" href=${href(bid, 'settings')} onClick=${close}><${Icon} name="gear" size=${14} />Settings for ${biz.name}</a>`}
          </div>`}
        <//>
      </div>
      <nav>
        ${(accountant || ['upload_documents', 'upload_files', 'organize_documents', 'edit_transactions', 'manage_accounts', 'manage_journal'].some(can)) && html`<${Popover} width=${240} button=${html`<button class="nav-item" aria-label="New"><${Icon} name="plus" /><span class="nav-text">New</span></button>`}>
          ${(close) => html`<div class="menu">
            ${can('upload_files') && html`<a class="menu-item" href=${href(bid, 'documents', { action: 'upload' })} onClick=${close}><${Icon} name="upload" size=${14} />Upload files</a>`}
            ${can('organize_documents') && html`<a class="menu-item" href=${href(bid, 'documents', { action: 'folder' })} onClick=${close}><${Icon} name="folder" size=${14} />New folder</a>`}
            ${can('upload_documents') && html`<button class="menu-item" onClick=${() => { close(); setModal('upload'); }}><${Icon} name="upload" size=${14} />Import statements</button>`}
            ${can('edit_transactions') && html`<button class="menu-item" onClick=${() => { close(); setModal('txn'); }}><${Icon} name="list" size=${14} />Transaction</button>`}
            ${can('manage_accounts') && html`<button class="menu-item" onClick=${() => { close(); setModal('account'); }}><${Icon} name="wallet" size=${14} />Account</button>`}
            ${can('manage_journal') && html`<button class="menu-item" onClick=${() => { close(); setModal('journal'); }}><${Icon} name="book" size=${14} />Journal entry</button>`}
            ${accountant && html`<div class="menu-sep" />`}
            ${accountant && html`<button class="menu-item" onClick=${() => { close(); setModal('business'); }}><${Icon} name="building" size=${14} />Business</button>`}
          </div>`}
        <//>`}
        <${NavItem} bid=${bid} page="home" current=${page} icon="home" label="Overview" />
        ${allowed('agents') && html`<${NavItem} bid=${bid} page="agents" current=${page} icon="agents" label="Agents" />`}
        <${NavItem} bid=${bid} page="learn" current=${page} icon="learn" label="Learn" />
        <${NavItem} bid=${bid} page="review" current=${page} icon="inbox" label="Review" count=${biz.reviewCount} warn />
        ${!accountant && user.ai?.model && html`<${NavItem} bid=${bid} page="client-ai" current=${page} icon="sparkle" label="Client AI" />`}
        <div class="nav-label">Data</div>
        <${NavItem} bid=${bid} page="accounts" current=${page} icon="wallet" label="Accounts" />
        <${NavItem} bid=${bid} page="transactions" current=${page} icon="list" label="Transactions" />
        <${NavItem} bid=${bid} page="categories" current=${page} label="Categories" sub />
        <${NavItem} bid=${bid} page="rules" current=${page} label="Rules" sub />
        <${NavItem} bid=${bid} page="payees" current=${page} label="Payees" sub />
        <${NavItem} bid=${bid} page="documents" current=${page} icon="folder" label="Documents" />
        <div class="nav-label">Reports</div>
        <${NavItem} bid=${bid} page="pnl" current=${page} icon="report" label="Profit & Loss" />
        <${NavItem} bid=${bid} page="balance" current=${page} icon="scale" label="Balance Sheet" />
        <${NavItem} bid=${bid} page="insights" current=${page} icon="chart" label="Insights" />
        <div class="nav-label">Accounting</div>
        <${NavItem} bid=${bid} page="journal" current=${page} icon="book" label="Journal entries" />
        <${NavItem} bid=${bid} page="activity" current=${page} icon="clock" label="Activity" />
      </nav>
      <div class="side-foot">
        ${accountant && html`<${NavItem} bid=${bid} page="access" current=${page} icon="users" label="Client access" />
        <${NavItem} bid=${bid} page="settings" current=${page} icon="gear" label="Settings" />`}
        <${Popover} width=${235} button=${html`<button class="session-menu"><span class="session-avatar">${user.username.slice(0, 1).toUpperCase()}</span><span><b>${user.username}</b><small>${accountant ? 'Accountant' : 'Client'}</small></span><${Icon} name="down" size=${14} /></button>`}>
          ${close => html`<div class="menu"><button class="menu-item" onClick=${() => { close(); setModal('password'); }}><${Icon} name="lock" size=${14} />Change password</button><button class="menu-item" onClick=${() => { close(); logout(); }}><${Icon} name="exit" size=${14} />Sign out</button></div>`}
        <//>
      </div>
    </aside>
    <main id="main">
      <header class="topbar no-print">
        <button class="iconbtn" onClick=${toggleNav} aria-label="Show or hide navigation"><${Icon} name="menu" /></button>
        <h1>${P.crumb ? html`<span class="crumb">${P.crumb}<${Icon} name="right" size=${12} /></span>` : ''}${P.title}</h1>
        ${page==='agents' && html`<span class="ag-biz ellipsis">/　${biz.name}</span>`}
        <span class="spacer" />
        ${biz.closed_through && accountant ? html`<a class="badge lock" href=${href(bid, 'settings')} title="Transactions on or before this date are locked"><${Icon} name="lock" size=${12} />Closed through ${shortDate(biz.closed_through)}</a>` : ''}
      </header>
      <div class="content"><${ErrorBoundary} key=${`${bid}/${page}`}><${P.comp} ctx=${ctx} query=${route.query} key=${`${bid}/${page}`} /><//></div>
    </main>
    ${page !== 'agents' && accountant && html`<${AssistantBoundary} key=${`assistant/${bid}`}><${Assistant} ctx=${ctx} route=${{ page, query: route.query }} open=${aiOpen} setOpen=${setAiOpen} /><//>`}
    ${modal === 'password' && html`<${PasswordModal} onClose=${() => setModal(null)} />`}
    ${modal === 'business' && html`<${BusinessModal} onClose=${() => setModal(null)} onSaved=${async (id) => { await loadBiz(); go(id, 'home'); }} />`}
    ${modal === 'account' && html`<${AccountModal} bid=${bid} onClose=${() => setModal(null)} onSaved=${reloadAll} />`}
    ${modal === 'journal' && html`<${JournalModal} ctx=${ctx} onClose=${() => setModal(null)} onSaved=${reloadAll} />`}
    ${modal === 'txn' && html`<${ManualTxnModal} ctx=${ctx} onClose=${() => setModal(null)} onSaved=${() => { reloadAll(); go(bid, 'transactions'); }} />`}
    ${modal === 'upload' && html`<${Modal} title=${`Import statements · ${biz.name}`} onClose=${() => setModal(null)} wide>
      <div class="modal-body"><${Dropzone} ctx=${ctx} /></div>
      <div class="modal-foot"><span class="spacer" /><a class="btn" href=${href(bid, 'documents')} onClick=${() => setModal(null)}>See all documents</a><button class="btn primary" onClick=${() => setModal(null)}>Done</button></div>
    <//>`}
    <${Toasts} /><${Dialogs} />
  </div>`;
}

render(html`<${AuthGate} workspace=${App} />`, document.getElementById('root'));
