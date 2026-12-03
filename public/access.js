import { html, useState, useEffect, api, Icon, Field, Modal, toast } from './lib.js';

const PERMISSIONS = [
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
  const toggle = (id) => onChange(permissions.includes(id) ? permissions.filter(p => p !== id) : [...permissions, id]);
  return html`<fieldset class=${'grant-card' + (assigned ? ' assigned' : '')}>
    <legend class="sr-only">${business.name} permissions</legend>
    <label class="grant-heading"><input type="checkbox" checked=${assigned} onChange=${e => onChange(e.target.checked ? [] : undefined)} />
      <span>${business.name}</span>${assigned && html`<span class="grant-state">${permissions.length ? 'Custom access' : 'View only'}</span>`}</label>
    ${assigned && html`<div class="grant-options"><p>This client can view and download this business’s books, statements and reports. Select any edits they can make.</p>
      <div class="grant-grid">${PERMISSIONS.map(([id, label, detail]) => html`<label class="grant-option" key=${id}><input type="checkbox" checked=${permissions.includes(id)} onChange=${() => toggle(id)} /><span><b>${label}</b><small>${detail}</small></span></label>`)}</div>
    </div>`}
  </fieldset>`;
}

function EditClient({ client, businesses, onClose, onSaved }) {
  const [username, setUsername] = useState(client?.username || '');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [active, setActive] = useState(client ? Boolean(client.active) : true);
  const [grants, setGrants] = useState(() => Object.fromEntries((client?.grants || []).map(g => [g.business_id, g.permissions])));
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
    if (password) body.password = password;
    if (client) body.active = active;
    try {
      await api(client ? '/access/users/' + client.id : '/access/users', { method: client ? 'PATCH' : 'POST', body });
      setPassword(''); toast(client ? 'Client access updated' : 'Client login created'); onSaved(); onClose();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${client ? 'Edit client access' : 'Create client login'} onClose=${onClose} wide>
    <form class="client-form" onSubmit=${save}><div class="modal-body client-form-body">
      <div class="row2"><${Field} label="Username"><input data-autofocus name="client-username" autocomplete="off" required minlength="2" maxlength="100" autocapitalize="none" spellcheck="false" value=${username} onInput=${e => setUsername(e.target.value)} /><//>
        <div><label class="field-label" for="client-password">${client ? 'Reset password (optional)' : 'Password'}</label><div class="password-wrap compact"><input id="client-password" name="client-password" type=${show ? 'text' : 'password'} autocomplete="new-password" minlength="12" maxlength="256" required=${!client} value=${password} onInput=${e => setPassword(e.target.value)} /><button class="password-toggle" type="button" aria-label=${show ? 'Hide password' : 'Show password'} onClick=${() => setShow(!show)}>${show ? 'Hide' : 'Show'}</button></div><span class="field-hint">Use at least 12 characters.</span></div>
      </div>
      ${!client && html`<p class="form-hint">Share the sign-in link, username and password with your client. They can change their password after signing in.</p>`}
      <h3 class="access-subheading">Business access</h3>
      ${businesses.map(b => html`<${GrantEditor} key=${b.id} business=${b} permissions=${grants[b.id]} onChange=${p => setGrant(b.id, p)} />`)}
      ${!Object.keys(grants).length && html`<p class="form-hint">You can save this login now and assign a business later.</p>`}
      ${client && html`<label class="client-active"><input type="checkbox" checked=${active} onChange=${e => setActive(e.target.checked)} /><span><b>Allow sign-in</b><small>Turn off to suspend this login.</small></span></label>`}
      ${error && html`<p class="form-error" role="alert">${error}</p>`}
    </div><div class="modal-foot"><span class="spacer"/><button class="btn" type="button" onClick=${onClose}>Cancel</button><button class="btn primary" type="submit" disabled=${busy}>${busy ? 'Saving…' : client ? 'Save changes' : 'Create client login'}</button></div></form>
  <//>`;
}

export function ClientAccess({ ctx }) {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState(null);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion(v => v + 1);
  useEffect(() => {
    let live = true; setError('');
    api('/access/users').then(rows => { if (live) setUsers(rows); }).catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [version]);
  const clients = (users || []).filter(u => u.role === 'client');
  const businessName = new Map(ctx.businesses.map(b => [b.id, b.name]));
  const link = new URL('/', location.href).href;
  const [copyHelp, setCopyHelp] = useState(false);
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(link); toast('Sign-in link copied'); }
    catch { setCopyHelp(true); }
  };
  return html`<section class="page access-page">
    <div class="page-head"><div><h2>Client logins</h2><p class="muted">Choose which books each client can open and which changes they can make.</p></div>
      <div class="page-actions"><button class="btn" onClick=${copyLink}>Copy sign-in link</button><button class="btn primary" onClick=${() => setEdit({})}><${Icon} name="plus" size=${15} />Create client login</button></div>
    </div>
    ${copyHelp && html`<${Field} label="Sign-in link"><input readonly value=${link} onFocus=${e => e.target.select()} /><//>`}
    ${error ? html`<div role="alert" class="notice">${error} <button class="btn" onClick=${reload}>Try again</button></div>` : !users ? html`<div class="loading">Loading client logins…</div>` : clients.length ? html`<div class="table-wrap"><table class="table access-table"><thead><tr><th>Client username</th><th>Business access</th><th>Status</th><th></th></tr></thead>
      <tbody>${clients.map(c => html`<tr key=${c.id}><td><b>${c.username}</b></td><td>${c.grants.length ? c.grants.map(g => html`<div key=${g.business_id}>${businessName.get(g.business_id)} <span class="muted small">· ${g.permissions.length ? 'Custom access' : 'View only'}</span></div>`) : 'No businesses assigned'}</td><td><span class=${c.active ? 'badge ok' : 'badge'}>${c.active ? 'Active' : 'Suspended'}</span></td><td><button class="btn sm" aria-label=${'Edit access for ' + c.username} onClick=${() => setEdit(c)}>Edit access</button></td></tr>`)}</tbody>
    </table></div>` : html`<div class="access-empty"><${Icon} name="users" size=${29} /><h3>No client logins yet</h3><p>Create a login, then select the businesses your client can access.</p></div>`}
    ${edit && html`<${EditClient} client=${edit.id ? edit : null} businesses=${ctx.businesses} onClose=${() => setEdit(null)} onSaved=${reload} />`}
  </section>`;
}
