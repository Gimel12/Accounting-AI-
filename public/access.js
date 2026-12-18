import { useCatalog, ClientAiFields, SharedProviders } from './ai-providers.js';
import { ChatHistory } from './client-ai.js';
import { ComputerSettings, useSettingsActions } from './agent-settings.js';
import { ManagedAgents } from './managed-agents.js';
import { html, useState, useEffect, useRef, api, Icon, Field, Modal, toast, go, confirmDialog, Popover } from './lib.js';

const PERMISSIONS = [
  ['use_agents', 'Use Agents', 'Clients can use only the agents you assign to this business. Choose each agent’s model or computer and permissions in Manage agents.'],
  ['use_hermes', 'Hermes computer', 'An accountant connects a dedicated Hermes server in Manage computers and assigns it to an agent. The client can send tasks through that agent.'],
  ['use_grok', 'Grok computer', 'An accountant links a dedicated Grok Bot in Manage computers and assigns it to an agent. The client can send tasks through that agent. Approvals stay in Grok.'],
  ['upload_files', 'Upload supporting files', 'Save receipts, invoices and other files in the document library.'],
  ['organize_documents', 'Organize documents', 'Create folders, move or rename documents and folders, and remove empty folders.'],
  ['upload_documents', 'Import bank statements', 'Import PDF or CSV files and their transactions.'],
  ['edit_transactions', 'Edit transactions', 'Categorize, review, split, add notes and manage manual entries.'],
  ['manage_categories', 'Manage categories', 'Add, rename or remove bookkeeping categories.'],
  ['manage_rules', 'Manage rules', 'Create or change categorization rules. Applying them to existing transactions also needs Edit transactions.'],
  ['manage_payees', 'Manage payees', 'Rename or merge payees across transactions.'],
  ['manage_accounts', 'Manage bank accounts', 'Add, edit or remove accounts. Removing their statements or transactions also needs the corresponding permissions.'],
  ['manage_journal', 'Manage journal entries', 'Create or delete manual accounting adjustments.'],
  ['delete_documents', 'Delete files and statements', 'Remove supporting files or delete a bank statement and its imported transactions.'],
];

function GrantEditor({ business, permissions, onChange }) {
  const assigned = permissions !== undefined;
  const toggle = id => {
    if (permissions.includes(id)) onChange(permissions.filter(p => p !== id && !(id === 'use_agents' && ['use_grok','use_hermes'].includes(p))));
    else onChange([...new Set([...permissions, id, ...(['use_grok','use_hermes'].includes(id) ? ['use_agents'] : [])])]);
  };
  return html`<fieldset class=${'grant-card' + (assigned ? ' assigned' : '')}>
    <legend class="sr-only">${business.name} permissions</legend>
    <label class="grant-heading"><input type="checkbox" checked=${assigned} onChange=${e => onChange(e.target.checked ? [] : undefined)} />
      <span>${business.name}</span>${assigned && html`<span class="grant-state">${permissions.length ? 'Custom access' : 'View only'}</span>`}</label>
    ${assigned && html`<div class="grant-options"><p>This client can view and download this business’s books, statements and reports. Select any additional access they need.</p>
      <div class="grant-grid">${PERMISSIONS.map(([id, label, detail]) => html`<label class="grant-option" key=${id}><input type="checkbox" checked=${permissions.includes(id)} onChange=${() => toggle(id)} /><span><b>${label}</b><small>${detail}</small></span></label>`)}</div>
    </div>`}
  </fieldset>`;
}

const hasAgents = client => client?.grants?.some(g => g.permissions.includes('use_agents'));

function EditClient({ client, businesses, onClose, onSaved }) {
  const catalog = useCatalog(client?.id);
  const [username, setUsername] = useState(client?.username || '');
  const [password, setPassword] = useState('');
  const [customTemp, setCustomTemp] = useState(false);
  const [config, setConfig] = useState(() => ({ provider: client?.ai?.provider || '', model: client?.ai?.model || '', effort: client?.ai?.effort || '',
    unlimited: (client?.ai?.model || hasAgents(client)) && client?.ai?.dailyLimit === null, limit: String(client?.ai?.dailyLimit ?? 20) }));
  const [active, setActive] = useState(client ? Boolean(client.active) : true);
  const [grants, setGrants] = useState(() => Object.fromEntries((client?.grants || []).map(g => [g.business_id, g.permissions])));
  const agentsEnabled = Object.values(grants).some(p => p.includes('use_agents'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const setGrant = (bid, permissions) => setGrants(old => {
    const next = { ...old };
    if (permissions === undefined) delete next[bid]; else next[bid] = permissions;
    return next;
  });
  const save = async (e) => {
    e.preventDefault(); setBusy(true); setError('');
    const body = { username: username.trim(), grants: Object.entries(grants).map(([business_id, permissions]) => ({ business_id: Number(business_id), permissions })) };
    if (!client && customTemp) body.password = password;
    const ai = {provider:config.provider || null,model:config.provider ? config.model || null : null,
      effort:config.provider && config.effort ? config.effort : null,
      dailyLimit:config.provider || agentsEnabled ? (config.unlimited ? null : Number(config.limit)) : client?.ai?.dailyLimit ?? null};
    if (!client || JSON.stringify([ai.provider,ai.model,ai.effort,ai.dailyLimit]) !== JSON.stringify([client.ai?.provider ?? null,client.ai?.model ?? null,client.ai?.effort ?? null,client.ai?.dailyLimit ?? null])) body.ai = ai;
    if (client) body.active = active;
    try {
      const result = await api(client ? '/access/users/' + client.id : '/access/users', { method: client ? 'PATCH' : 'POST', body });
      setPassword(''); toast(client ? 'Client access updated' : 'Client login created'); onClose(); onSaved(result);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${client ? 'Edit client access' : 'Create client login'} onClose=${onClose} wide>
    <form class="client-form" onSubmit=${save}><div class="modal-body client-form-body">
      <${Field} label="Username"><input data-autofocus name="client-username" autocomplete="off" required minlength="2" maxlength="100" autocapitalize="none" spellcheck="false" value=${username} onInput=${e => setUsername(e.target.value)} /><//>
      ${!client && html`<div class="credential-policy"><b>Temporary password</b><p>We’ll generate a password you can share once. The client chooses their own password at first sign-in.</p>
        <label class="check"><input type="checkbox" checked=${customTemp} onChange=${e => { setCustomTemp(e.target.checked); setPassword(''); }} />Choose a temporary password myself</label>
        ${customTemp && html`<${Field} label="Temporary password" hint="Use at least 12 characters."><input name="client-password" type="password" autocomplete="off" minlength="12" maxlength="256" required value=${password} onInput=${e => setPassword(e.target.value)} /><//>`}
      </div>`}
      <h3 class="access-subheading">Business access</h3>
      ${businesses.map(b => html`<${GrantEditor} key=${b.id} business=${b} permissions=${grants[b.id]} onChange=${p => setGrant(b.id, p)} />`)}
      ${!Object.keys(grants).length && html`<p class="form-hint">You can save this login now and assign a business later.</p>`}
      <${ClientAiFields} client=${client} agentsEnabled=${agentsEnabled} catalog=${catalog} config=${config} setConfig=${setConfig} />
      ${client && html`<label class="client-active"><input type="checkbox" checked=${active} onChange=${e => setActive(e.target.checked)} /><span><b>Allow sign-in</b><small>Turn off to suspend this login.</small></span></label>`}
      ${error && html`<p class="form-error" role="alert">${error}</p>`}
    </div><div class="modal-foot"><span class="spacer"/><button class="btn" type="button" onClick=${onClose}>Cancel</button><button class="btn primary" type="submit" disabled=${busy}>${busy ? 'Saving…' : client ? 'Save changes' : 'Create client login'}</button></div></form>
  <//>`;
}

function TemporaryCredentials({ info, link, close }) {
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const copy = async () => {
    try { await navigator.clipboard.writeText(`Sign in: ${link}\nUsername: ${info.username}\nTemporary password: ${info.temporaryPassword}`); setCopied(true); }
    catch { setVisible(true); setError('Select the password below to copy it manually.'); }
  };
  return html`<${Modal} title="Temporary sign-in details" onClose=${close}><div class="modal-body">
    <p>Give these details to <b>${info.username}</b>. They’ll choose their own password before opening their books.</p>
    <${Field} label="Sign-in link"><input readonly value=${link} onFocus=${e=>e.target.select()}/><//>
    <${Field} label="Username"><input readonly value=${info.username}/><//>
    <div><label class="field-label" for="issued-password">Temporary password</label><div class="password-wrap compact">
      <input id="issued-password" readonly autocomplete="off" type=${visible ? 'text' : 'password'} value=${info.temporaryPassword} onFocus=${e=>e.target.select()}/>
      <button class="password-toggle" type="button" onClick=${()=>setVisible(!visible)}>${visible ? 'Hide' : 'Show'}</button></div></div>
    <p class="form-hint">Closing this window hides the temporary password permanently. You can issue another one from the client’s account menu.</p>
    ${error && html`<p role="status">${error}</p>`}</div>
    <div class="modal-foot"><button class="btn" onClick=${copy}>${copied ? 'Copied' : 'Copy sign-in details'}</button><span class="spacer"></span><button class="btn primary" onClick=${close}>Done</button></div><//>`;
}

function ManageComputers({ ctx, client, onEdit, onClose, initialBid }) {
  const grants = new Map(client.grants.map(g => [g.business_id, g.permissions]));
  const businesses = ctx.businesses.filter(b => grants.has(b.id));
  const eligible = businesses.filter(b => {
    const permissions = grants.get(b.id);
    return permissions.includes('use_agents') && (permissions.includes('use_grok') || permissions.includes('use_hermes'));
  });
  const choices = eligible.length ? eligible : businesses;
  const [bid, setBid] = useState(() => (businesses.find(b => b.id === initialBid) || choices.find(b => b.id === ctx.bid) || choices[0])?.id);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const version = useRef(0);
  const business = businesses.find(b => b.id === bid);
  const base = '/access/users/' + client.id + '/computers/' + bid;
  // A late poll from another business or from before a change must never replace the selection.
  const request = async (path = '', body) => {
    const id = ++version.current;
    try {
      const next = await api(base + path, path ? { method: 'POST', body } : {});
      if (id === version.current) { setData(next); setError(''); }
    } catch (e) {
      if (id !== version.current) return;
      if (path) throw e;
      setError(e.message);
    }
  };
  const actions = useSettingsActions(request);
  const { busy, pending, clear, notice } = actions;
  const refresh = () => request();
  useEffect(() => {
    if (bid) refresh();
    return () => { version.current++; };
  }, [bid]);
  useEffect(() => {
    if (busy || error || data?.grokSetup?.status !== 'testing') return;
    const id = version.current;
    const timer = setTimeout(() => { if (!pending.current && version.current === id) refresh(); }, 3500);
    return () => clearTimeout(timer);
  }, [data, busy, error]);
  const select = e => {
    const next = Number(e.target.value);
    if (pending.current || next === bid || !grants.has(next)) return;
    version.current++; clear(); setData(null); setError(''); setBid(next);
  };
  const close = () => { if (!pending.current) onClose(); };
  const allowed = data?.hermesAllowed || data?.grokAllowed;
  const showSettings = allowed || data?.hermes || data?.grokSetup;
  return html`<${Modal} title="Manage computers" onClose=${close}>
    <div class="ags-panel ags-assignment">
      <div class="ags-recipient">
        <div><span class="field-label">Client login</span><bdi>${client.username}</bdi></div>
        ${businesses.length > 0 && html`<${Field} label="Business">
          <select data-autofocus value=${bid} onChange=${select} disabled=${busy}>
            ${businesses.map(b => html`<option value=${b.id} key=${b.id}>${b.name}</option>`)}
          </select>
        <//>`}
      </div>
      <div class="modal-body ags-body" key=${bid}>
        <div class="ags-stack">
          ${error ? html`<div class="ags-row"><p class="form-error grow" role="alert">${error}</p>
            <button class="btn" onClick=${() => { setError(''); refresh(); }}>Retry</button></div>`
          : bid && !data ? html`<p role="status">Loading computers…</p>` : html`
            ${!allowed && html`<div><h3>Set up access first</h3>
              <p>${!bid ? 'Assign a business in Edit access. ' : !client.active ? 'This login is suspended. Restore sign-in in Edit access. ' : 'Open Edit access. '}Enable Use Agents and either Hermes computer or Grok computer for this business.</p>
            </div>`}
            ${allowed && html`<div class="ags-note"><${Icon} name="shield" size=${17}/><p>Assign a dedicated computer for <bdi>${business.name}</bdi>. Never use personal or shared credentials.</p></div>`}
            ${showSettings && html`<${ComputerSettings} managed data=${data} actions=${actions} post=${request} refresh=${refresh}/>`}
          `}
        </div>
      </div>
      <div class="modal-foot ags-foot">
        <button class="btn" disabled=${busy} onClick=${onEdit}>Edit access</button>
        ${notice && html`<span class=${notice.error ? 'ags-error' : 'ags-success'} role=${notice.error ? 'alert' : 'status'}>${notice.message}</span>`}
        <button class="btn primary" disabled=${busy} onClick=${close}>Done</button>
      </div>
    </div>
  <//>`;
}

function loginStatus(client) {
  if (!client.active) return 'Suspended';
  if (!client.hasPassword) return 'Password cleared';
  return client.mustChangePassword ? 'Password setup required' : 'Active';
}

export function ClientAccess({ ctx, query }) {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState(null);
  const [issued, setIssued] = useState(null);
  const [history, setHistory] = useState(null);
  const [computers, setComputers] = useState(null);
  const [agents, setAgents] = useState(null);
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState(0);
  const [tab, setTab] = useState(query?.get('tab') === 'providers' ? 'providers' : 'users');
  useEffect(() => { if (query) setTab(query.get('tab') === 'providers' ? 'providers' : 'users'); }, [query?.get('tab')]);
  const selectTab = name => { setTab(name); if (ctx.bid) go(ctx.bid, 'access', name === 'providers' ? {tab:name} : {}); };
  const reload = () => setVersion(v => v + 1);
  useEffect(() => {
    let live = true; setError('');
    api('/access/users').then(rows => { if (live) setUsers(rows); }).catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [version]);
  const clients = (users || []).filter(u => u.role === 'client');
  const visible = clients.filter(u => u.username.toLowerCase().includes(search.trim().toLowerCase()));
  const businessName = new Map(ctx.businesses.map(b => [b.id, b.name]));
  const link = new URL('/', location.href).href;
  const [copyHelp, setCopyHelp] = useState(false);
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(link); toast('Sign-in link copied'); } catch { setCopyHelp(true); }
  };
  const afterSave = result => {
    reload();
    if (result?.temporaryPassword) setIssued({username:result.username,temporaryPassword:result.temporaryPassword});
  };
  const changePassword = async (client, clear) => {
    if (!(await confirmDialog({
      title:clear ? `Clear ${client.username}’s password?` : `Issue a temporary password for ${client.username}?`,
      body:clear ? 'This signs the client out and blocks sign-in until you issue a new temporary password.' : 'The previous password and signed-in sessions will expire. You can copy the new sign-in details on the next screen.',
      danger:clear,confirmLabel:clear ? 'Clear password' : 'Issue temporary password',
    }))) return;
    try {
      const result = await api('/access/users/' + client.id,{method:'PATCH',body:clear ? {clearPassword:true} : {resetPassword:true}});
      afterSave(result); if (clear) toast('Password cleared. Sign-in is blocked.');
    } catch (e) { toast(e.message,'error'); }
  };
  return html`<section class="page access-page">
    <div class="page-head"><div><h2>Client access</h2><p class="muted">Manage client logins, business permissions and agents.</p></div>
      <div class="page-actions"><button class="btn" onClick=${copyLink}>Copy sign-in link</button><button class="btn primary" onClick=${() => setEdit({})}><${Icon} name="plus" size=${15} />Create client login</button></div>
    </div>
    ${copyHelp && html`<${Field} label="Sign-in link"><input readonly value=${link} onFocus=${e => e.target.select()} /><//>`}
    <div class="access-tabs" aria-label="Client access sections"><button aria-pressed=${tab === 'users'} onClick=${()=>selectTab('users')}>Client logins</button><button aria-pressed=${tab === 'providers'} onClick=${()=>selectTab('providers')}>AI providers</button></div>
    ${tab === 'providers' ? html`<${SharedProviders}/>` : html`
    ${error ? html`<div role="alert" class="notice">${error} <button class="btn" onClick=${reload}>Try again</button></div>` : !users ? html`<div class="loading">Loading client logins…</div>` : clients.length ? html`
      <div class="access-list-tools"><div class="search"><${Icon} name="search" size=${14}/><input aria-label="Find a client" placeholder="Find a client" value=${search} onInput=${e=>setSearch(e.target.value)}/></div></div>
      <div class="table-wrap"><table class="table access-table"><thead><tr><th>Client username</th><th>Business access</th><th>AI allowance</th><th>Sign-in</th><th><span class="sr-only">Actions</span></th></tr></thead>
      <tbody>${visible.map(c => html`<tr key=${c.id}><td><b>${c.username}</b></td><td>${c.grants.length ? c.grants.map(g => html`<div key=${g.business_id}>${businessName.get(g.business_id)} <span class="muted small">· ${g.permissions.length ? 'Custom access' : 'View only'}</span></div>`) : 'No businesses assigned'}</td>
        <td>${c.ai && (c.ai.model || hasAgents(c)) ? html`<b>${c.ai.model || 'No default model'}</b><div class="muted small">${c.ai.usedToday} used today · ${c.ai.dailyLimit === null ? 'Unlimited' : c.ai.remaining + ' left'}</div>` : 'No default model'}</td>
        <td><span class=${'badge' + (c.active && c.hasPassword && !c.mustChangePassword ? ' ok' : '')}>${loginStatus(c)}</span></td>
        <td><div class="access-actions"><button class="btn sm" aria-label=${'Edit access for ' + c.username} onClick=${() => setEdit(c)}>Edit access</button>
          <button class="btn sm ma-open" aria-label=${'Agents for ' + c.username} onClick=${() => setAgents(c)}><${Icon} name="agents" size=${15}/>Agents</button>
          <${Popover} width=${205} align="right" button=${html`<button class="btn sm" aria-label=${'Account actions for ' + c.username}>•••</button>`}>
            ${close=>html`<div class="menu"><button class="menu-item" onClick=${()=>{close();changePassword(c,false);}}>Issue temporary password</button>
              ${c.hasPassword && html`<button class="menu-item" onClick=${()=>{close();changePassword(c,true);}}>Clear password</button>`}
              <button class="menu-item" onClick=${()=>{close();setAgents(c);}}>Manage agents</button>
              <button class="menu-item" onClick=${()=>{close();setComputers({client:c});}}>Manage computers</button>
              <button class="menu-item" onClick=${()=>{close();setHistory(c);}}>View AI history</button></div>`}
          <//></div></td></tr>`)}</tbody></table></div>${!visible.length && html`<p class="muted">No matching clients.</p>`}`
      : html`<div class="access-empty"><${Icon} name="users" size=${29} /><h3>No client logins yet</h3><p>Create a login, then select the businesses your client can access.</p></div>`}`}
    ${edit && html`<${EditClient} client=${edit.id ? edit : null} businesses=${ctx.businesses} onClose=${() => setEdit(null)} onSaved=${afterSave} />`}
    ${issued && html`<${TemporaryCredentials} info=${issued} link=${link} close=${()=>setIssued(null)} />`}
    ${agents && html`<${ManagedAgents} key=${agents.id} client=${agents} ctx=${ctx} onClose=${() => setAgents(null)}
      onEdit=${() => { setAgents(null); setEdit(agents); }}
      onComputers=${initialBid => { setAgents(null); setComputers({client:agents, initialBid}); }}/>`}
    ${computers && html`<${ManageComputers} key=${computers.client.id} client=${computers.client} ctx=${ctx} initialBid=${computers.initialBid} onClose=${() => setComputers(null)}
      onEdit=${() => { setComputers(null); setEdit(computers.client); }}/>`}
    ${history && html`<${ChatHistory} client=${history} close=${()=>setHistory(null)} />`}
  </section>`;
}
