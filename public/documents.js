import {
  html, useState, useEffect, useRef, api, href, Icon, Modal, Field,
  Popover, money, shortDate, fileSize, plural, toast, confirmDialog,
} from './lib.js';
import { Dropzone } from './pages-data.js';
import { UploadSummary, ReviewProgress } from './workflow.js';

const compare = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }).compare;
const folderLink = (bid, id) => href(bid, 'documents', { folder: id });
const itemName = item => item.name || item.display_name || item.filename;
const resource = { folder: 'folders', statement: 'documents', file: 'files' };
const parentOf = item => item.kind === 'folder' ? item.parent_id : item.folder_id;

function ancestors(id, folders) {
  const result = [];
  const seen = new Set();
  while (folders.has(id) && !seen.has(id)) {
    seen.add(id);
    const folder = folders.get(id);
    result.unshift(folder);
    id = folder.parent_id;
  }
  return result;
}

function Breadcrumbs({ bid, path }) {
  return html`<nav class="library-path" aria-label="Folder path">
    <a href=${folderLink(bid, null)} aria-current=${path.length ? undefined : 'page'}><${Icon} name="folder" size=${15} />All documents</a>
    ${path.map((folder, index) => html`<span key=${folder.id}><${Icon} name="right" size=${11} /><a href=${folderLink(bid, folder.id)} aria-current=${index === path.length - 1 ? 'page' : undefined}>${folder.name}</a></span>`)}
  </nav>`;
}

function OrganizeDialog({ action, item, currentFolder, folders, bid, done, close }) {
  const creating = action === 'create';
  const moving = action === 'move';
  const folder = creating || item.kind === 'folder';
  const noun = folder ? 'folder' : 'file';
  const title = creating ? 'New folder' : (moving ? 'Move ' : 'Rename ') + noun;
  const oldName = creating ? '' : itemName(item);
  const oldParent = creating ? currentFolder : parentOf(item);
  const [name, setName] = useState(oldName);
  const [destination, setDestination] = useState(oldParent);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const dismiss = () => { if (!submitting.current) close(); };
  const destinations = moving ? [...folders.values()].map(f => ({ id: f.id, path: ancestors(f.id, folders) }))
    .filter(d => !folder || !d.path.some(f => f.id === item.id))
    .map(d => ({ id: d.id, label: d.path.map(f => f.name).join(' / ') })).sort((a, b) => compare(a.label, b.label)) : [];
  const save = async (event) => {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError('');
    try {
      if (creating) await api(`/b/${bid}/folders`, { method: 'POST', body: { name: name.trim(), parent_id: currentFolder } });
      else {
        const payload = moving ? { [folder ? 'parent_id' : 'folder_id']: destination } : { name: name.trim() };
        await api(`/b/${bid}/${resource[item.kind]}/${item.id}`, { method: 'PATCH', body: payload });
      }
      toast(creating ? 'Folder created' : moving ? 'Moved to ' + (folders.get(destination)?.name || 'All documents') : 'Name updated');
      done();
    } catch (e) { setError(e.message); }
    finally { submitting.current = false; setBusy(false); }
  };
  return html`<${Modal} title=${title} onClose=${dismiss}><form onSubmit=${save}>
    <div class="modal-body">
      ${moving ? html`<p class="library-moving-name">${oldName}</p><${Field} label="Destination folder"><select data-autofocus value=${destination ?? ''} onChange=${e => setDestination(e.target.value ? Number(e.target.value) : null)}>
        <option value="">All documents</option>${destinations.map(d => html`<option key=${d.id} value=${d.id}>${d.label}</option>`)}
      </select><//>` : html`<${Field} label=${folder ? 'Folder name' : 'File name'}><input data-autofocus required value=${name} onInput=${e => setName(e.target.value)} /><//>
        ${creating && html`<p class="field-hint">Location · ${ancestors(currentFolder, folders).map(f => f.name).join(' / ') || 'All documents'}</p>`}`}
      ${error && html`<p class="form-error" role="alert">${error}</p>`}
    </div>
    <div class="modal-foot"><span class="spacer"></span><button class="btn" type="button" onClick=${dismiss} disabled=${busy}>Cancel</button>
      <button class="btn primary" type="submit" disabled=${busy || (moving ? destination === oldParent : !name.trim() || (!creating && name.trim() === oldName))}>${busy ? 'Saving…' : creating ? 'Create folder' : moving ? 'Move here' : 'Save name'}</button></div>
  </form><//>`;
}

function FileUploadDialog({ bid, folderId, folderName, done, close }) {
  const [files, setFiles] = useState([]);
  const [outcome, setOutcome] = useState([]);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const uploading = useRef(false);
  const input = useRef();
  const dismiss = () => { if (!uploading.current) close(); };
  const select = list => { if (!uploading.current) { setFiles(Array.from(list)); setOutcome([]); } };
  const save = async () => {
    if (!files.length || uploading.current) return;
    uploading.current = true; setBusy(true); setOutcome([]);
    const failed = [], results = [];
    for (const f of files) {
      const query = new URLSearchParams({ filename: f.name });
      if (folderId !== null) query.set('folder_id', String(folderId));
      try { await api(`/b/${bid}/files?${query}`, { method: 'POST', raw: f }); results.push({ name: f.name }); }
      catch (e) { failed.push(f); results.push({ name: f.name, error: e.message }); }
      setOutcome([...results]);
    }
    setFiles(failed); setBusy(false); uploading.current = false;
    if (failed.length < files.length) done();
    if (!failed.length) { toast(`${plural(results.length, 'file')} uploaded to ${folderName}`); close(); }
  };
  return html`<${Modal} title="Upload supporting files" onClose=${dismiss}>
    <div class="modal-body"><p class="muted">Save receipts, invoices or other files in <b>${folderName}</b>. Use Import statements when you want to create bank transactions.</p>
      <input class="sr-only" ref=${input} aria-label="Choose supporting files" type="file" multiple disabled=${busy} tabindex="-1" onChange=${e => { select(e.target.files); e.target.value = ''; }} />
      <button type="button" class=${'library-drop' + (over ? ' over' : '')} disabled=${busy} onClick=${() => input.current.click()}
        onDragOver=${e => { e.preventDefault(); setOver(true); }} onDragLeave=${() => setOver(false)} onDrop=${e => { e.preventDefault(); setOver(false); select(e.dataTransfer.files); }}>
        <${Icon} name="upload" size=${22} /><b>Choose files</b><small>or drop them here</small>
      </button>
      ${files.length > 0 && !outcome.length && html`<ul class="library-upload-list">${files.map((f,i) => html`<li key=${i}><span>${f.name}</span><small>${fileSize(f.size)}</small></li>`)}</ul>`}
      <div aria-live="polite">${outcome.length > 0 && html`<ul class="library-upload-list">${outcome.map((r,i) => html`<li key=${i}><span>${r.name}</span><small class=${r.error ? 'warn-text' : 'ok-text'}>${r.error || 'Uploaded'}</small></li>`)}</ul>`}</div>
    </div><div class="modal-foot"><span class="spacer"></span><button class="btn" onClick=${dismiss} disabled=${busy}>${outcome.length ? 'Close' : 'Cancel'}</button>
      <button class="btn primary" onClick=${save} disabled=${!files.length || busy}>${busy ? 'Uploading…' : outcome.some(r => r.error) ? 'Retry failed files' : 'Upload files'}</button></div>
  <//>`;
}

function ImportDialog({ ctx, folderId, folderName, close }) {
  const busy = useRef(false);
  const dismiss = () => { if (!busy.current) close(); };
  return html`<${Modal} title="Import bank statements" onClose=${dismiss} wide>
    <div class="modal-body"><p class="muted">Import transactions into ${ctx.biz.name}. Original statements will be saved in <b>${folderName}</b>.</p>
      <${Dropzone} ctx=${ctx} folderId=${folderId} onBusy=${v => { busy.current = v; }} onComplete=${close} /></div>
    <div class="modal-foot"><span class="spacer"></span><button class="btn" onClick=${dismiss}>Close</button></div>
  <//>`;
}

function CheckStatus({ doc }) {
  if (doc.reconciled === 1) return html`<span class="badge ok"><${Icon} name="check" size=${12} />Reconciled</span>`;
  if (doc.reconciled === 0) return html`<span class="badge err"><${Icon} name="alert" size=${12} />Does not match</span>`;
  return html`<span class="badge">Not verified</span>`;
}

function StatementDetails({ bid, doc, close }) {
  const balances = amount => amount == null ? '—' : money(amount);
  return html`<${Modal} title="Statement details" onClose=${close}>
    <div class="modal-body"><h3 class="library-moving-name">${itemName(doc)}</h3>
      <dl class="details">
        ${doc.display_name !== doc.filename && html`<dt>Original filename</dt><dd>${doc.filename}</dd>`}
        <dt>Account</dt><dd>${doc.account_name} ${doc.account_last4 ? '••' + doc.account_last4 : ''}</dd>
        <dt>Period</dt><dd>${shortDate(doc.period_start)} – ${shortDate(doc.period_end)}</dd>
        <dt>Beginning balance</dt><dd>${balances(doc.beginning_balance)}</dd><dt>Ending balance</dt><dd>${balances(doc.ending_balance)}</dd>
        <dt>Transactions</dt><dd><a href=${href(bid, 'transactions', { statement: doc.id })}>${plural(doc.txn_count, 'transaction')} →</a></dd>
        <dt>Bank checks</dt><dd><${CheckStatus} doc=${doc}/></dd>
      </dl>
      ${doc.gap && html`<p class="warn-text">${doc.gap}</p>`}
      <ul class="checks">${doc.checks.map((c,i) => html`<li key=${i} class=${c.ok ? 'ok' : c.ok === false ? 'err' : ''}><${Icon} name=${c.ok ? 'check' : c.ok === false ? 'alert' : 'info'} size=${15} /><div><b>${c.name}</b><div class="muted">${c.detail}</div></div></li>`)}</ul>
    </div>
    <div class="modal-foot"><a class="btn" href=${`/api/b/${bid}/documents/${doc.id}/file`} target="_blank" rel="noopener">Open original</a><span class="spacer"></span><button class="btn primary" onClick=${close}>Done</button></div>
  <//>`;
}

export function Documents({ ctx, query }) {
  const { bid } = ctx;
  const folderParam = query.get('folder');
  const folderId = folderParam === null ? null : Number(folderParam);
  const action = query.get('action');
  const [library, setLibrary] = useState(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const [modal, setModal] = useState(null);
  const [search, setSearch] = useState('');
  const refresh = () => setVersion(v => v + 1);
  const close = () => setModal(null);
  useEffect(() => {
    let current = true;
    Promise.all(['folders', 'files', 'documents'].map(path => api(`/b/${bid}/${path}`)))
      .then(([folders, files, statements]) => {
        if (current) { setLibrary({ folders, files, statements }); setError(''); }
      }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [bid, version, ctx.version]);
  useEffect(() => { setSearch(''); setModal(null); }, [folderId]);
  useEffect(() => {
    const actions = { folder: ['organize_documents','create'], import: ['upload_documents','import'], upload: ['upload_files','upload'] };
    const entry = Object.hasOwn(actions, action) && actions[action];
    if (!entry) return;
    if (ctx.can(entry[0])) setModal({ action: entry[1] });
    history.replaceState(null, '', folderLink(bid, folderId));
    dispatchEvent(new HashChangeEvent('hashchange'));
  }, [action, folderId]);
  if (error) return html`<div class="page" role="alert"><p>${error}</p><button class="btn" onClick=${refresh}>Try again</button></div>`;
  if (!library) return html`<div class="loading" role="status">Loading documents…</div>`;
  const folders = new Map(library.folders.map(f => [f.id, f]));
  if (folderId !== null && !folders.has(folderId)) return html`<div class="page"><h2>Folder unavailable</h2><a class="btn" href=${folderLink(bid, null)}>Back to all documents</a></div>`;
  const path = ancestors(folderId, folders);
  const folderName = folders.get(folderId)?.name || 'All documents';
  const allItems = [
    ...library.folders.map(f => ({ ...f, kind: 'folder' })),
    ...library.files.map(f => ({ ...f, kind: 'file' })),
    ...library.statements.map(d => ({ ...d, kind: 'statement' })),
  ];
  const children = new Map();
  for (const item of allItems) {
    const parent = parentOf(item);
    children.set(parent, (children.get(parent) || 0) + 1);
  }
  const inFolder = allItems.filter(item => parentOf(item) === folderId);
  const term = search.trim().toLowerCase();
  const items = inFolder.filter(item => itemName(item).toLowerCase().includes(term)).sort((a, b) =>
    Number(b.kind === 'folder') - Number(a.kind === 'folder') || compare(itemName(a), itemName(b)));
  const remove = async item => {
    const name = itemName(item);
    const detail = item.kind === 'statement' ? `This removes the statement and its ${plural(item.txn_count, 'imported transaction')}, including their categories and notes.`
      : item.kind === 'folder' ? 'This removes the empty folder.' : 'This removes the supporting file from this business.';
    if (!(await confirmDialog({ title: `Delete “${name}”?`, body: detail, confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api(`/b/${bid}/${resource[item.kind]}/${item.id}`, { method: 'DELETE' });
      toast(item.kind === 'folder' ? 'Folder deleted' : 'File deleted');
      if (item.kind === 'statement') ctx.reloadAll(); else refresh();
    } catch (e) { toast(e.message, 'error'); refresh(); }
  };
  const itemMenu = item => {
    const organize = ctx.can('organize_documents');
    const canDelete = item.kind === 'folder' ? organize && !children.get(item.id) : ctx.can('delete_documents');
    if (!organize && !canDelete && item.kind !== 'statement') return null;
    return html`<${Popover} align="right" width=${180} button=${html`<button class="library-more" aria-label=${'Actions for ' + itemName(item)} title="Actions">•••</button>`}>
      ${dismiss => html`<div class="menu">
        ${item.kind === 'statement' && html`<button class="menu-item" onClick=${() => { dismiss(); setModal({ action:'details', item }); }}><${Icon} name="report" size=${14}/>Statement details</button>`}
        ${organize && html`<button class="menu-item" onClick=${() => { dismiss(); setModal({ action: 'rename', item }); }}><${Icon} name="pencil" size=${14}/>Rename</button>
          <button class="menu-item" onClick=${() => { dismiss(); setModal({ action: 'move', item }); }}><${Icon} name="folder" size=${14}/>Move</button>`}
        ${canDelete && html`<button class="menu-item" onClick=${() => { dismiss(); remove(item); }}><${Icon} name="trash" size=${14}/>Delete</button>`}
      </div>`}
    <//>`;
  };
  const row = item => {
    const { id, kind } = item;
    const folder = kind === 'folder', statement = kind === 'statement';
    const type = folder ? 'Folder' : statement ? 'Bank statement' : 'Supporting file';
    const link = folder ? folderLink(bid,id) : `/api/b/${bid}/${resource[kind]}/${id}/file`;
    const subtitle = folder ? plural(children.get(id) || 0, 'item') : statement ? [item.account_name, item.account_last4 && ('••' + item.account_last4)].filter(Boolean).join(' ') : fileSize(item.size_bytes);
    return html`<tr key=${kind + id}>
      <td><div class="library-item"><span class=${'library-icon ' + kind}><${Icon} name=${folder ? 'folder' : statement ? 'report' : 'file'} size=${18}/></span>
        <div><a class="library-name" href=${link} target=${statement ? '_blank' : undefined} rel=${statement ? 'noopener' : undefined}>${itemName(item)}</a><small>${subtitle}</small></div></div></td>
      <td class="library-type">${type}</td>
      <td class="library-info">${statement ? html`<button class="library-check" onClick=${() => setModal({ action:'details', item })} aria-label=${'Bank checks for ' + itemName(item)}><${CheckStatus} doc=${item}/></button>
        <a class="library-count" href=${href(bid, 'transactions', { statement: id })}>${plural(item.txn_count, 'transaction')}</a>
        ${item.gap && html`<span class="warn-text small">${item.gap}</span>`}` : folder ? '' : html`<a href=${link} class="library-download"><${Icon} name="download" size=${13}/>Download</a>`}</td>
      <td class="library-actions">${itemMenu(item)}</td>
    </tr>`;
  };
  return html`<div class="library-page"><${Breadcrumbs} bid=${bid} path=${path} />
    <div class="library-head"><div><h2>${folderName}</h2><p>${ctx.biz.name} · ${plural(inFolder.length, 'item')}</p></div>
      <div class="library-controls">
        ${ctx.can('organize_documents') && html`<button class="btn" onClick=${() => setModal({ action:'create' })}><${Icon} name="folder" size=${15}/>New folder</button>`}
        ${ctx.can('upload_documents') && html`<button class="btn" onClick=${() => setModal({ action:'import' })}><${Icon} name="report" size=${15}/>Import statements</button>`}
        ${ctx.can('upload_files') && html`<button class="btn primary" onClick=${() => setModal({ action:'upload' })}><${Icon} name="upload" size=${15}/>Upload files</button>`}
      </div>
    </div>
    <${UploadSummary} ctx=${ctx} />
    <div class="library-box">
      ${(inFolder.length > 0 || search) && html`<div class="library-filter"><div class="search"><${Icon} name="search" size=${14}/><input aria-label="Search this folder" placeholder="Search this folder" value=${search} onInput=${e => setSearch(e.target.value)} /></div></div>`}
      ${items.length ? html`<table class="library-table"><thead><tr><th scope="col">Name</th><th class="library-type" scope="col">Type</th><th class="library-info" scope="col">Details</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${items.map(row)}</tbody></table>`
        : html`<div class="library-empty"><span class="library-empty-icon"><${Icon} name=${term ? 'search' : 'folder'} size=${25}/></span><h3>${term ? 'No matching items' : folderId === null ? 'No documents yet' : 'This folder is empty'}</h3>
          <p>${term ? 'Try a different filename or folder name.' : 'Folders, supporting files and imported bank statements appear here.'}</p></div>`}
    </div>
    ${!folderId && ctx.biz.txnCount > 0 && html`<details class="library-progress"><summary>Bookkeeping progress</summary><${ReviewProgress} page="documents" ctx=${ctx}/></details>`}
    ${modal && ['create', 'rename', 'move'].includes(modal.action) && html`<${OrganizeDialog} key=${modal.action + (modal.item?.id || '')} action=${modal.action} item=${modal.item} currentFolder=${folderId} folders=${folders} bid=${bid} close=${close} done=${() => { close(); refresh(); }} />`}
    ${modal?.action === 'upload' && html`<${FileUploadDialog} bid=${bid} folderId=${folderId} folderName=${folderName} close=${close} done=${refresh}/>`}
    ${modal?.action === 'import' && html`<${ImportDialog} ctx=${ctx} folderId=${folderId} folderName=${folderName} close=${close}/>`}
    ${modal?.action === 'details' && html`<${StatementDetails} bid=${bid} doc=${modal.item} close=${close}/>`}
  </div>`;
}
