import { html, useState, useEffect, useRef, api, Icon, Field, Modal, confirmDialog } from './lib.js';
import { useCatalog, ProviderList, providerNames, modelLabel, vllmHint } from './ai-providers.js';

const blank = { name:'', about:'', instructions:'', enabled:true, books:false, web:false, schedule:false, backend:'default' };
const remote = key => key === 'grok' || key === 'hermes';
const computers = { hermes:'Hermes', grok:'Grok Bot' };
const symbols = { books:'book', formation:'building', ein:'shield', forms:'pencil' };
const icon = (name, size = 16) => html`<${Icon} name=${name} size=${size}/>`;
const available = provider => provider?.configured ? provider.models.filter(m => m.agents !== false) : [];

function linked(agent, data) {
  const id = data[agent.backend]?.id;
  return !!id && (!agent.id || agent[agent.backend + 'Id'] === id);
}

function destination(agent, data, catalog) {
  if (remote(agent.backend)) return computers[agent.backend] + ' · ' + (linked(agent, data) ? data[agent.backend].name : 'Unavailable');
  const choice = agent.backend === 'default' ? data.selection : agent;
  if (!choice?.model) return 'Client default · Unavailable';
  const provider = catalog.providers?.find(p => p.id === choice.provider);
  const model = available(provider).find(m => m.id === choice.model);
  const label = agent.backend === 'default' ? 'Client default' + (choice.provider === 'vllm' ? ' · vLLM Remote' : '') : provider?.label || providerNames[choice.provider] || choice.provider;
  return label + ' · ' + (model ? modelLabel(model, choice.provider) : choice.model) + (agent.ready === false || (!model && catalog.providers) ? ' (unavailable)' : '');
}

// Only send editable fields and bind remote changes to the computer the administrator saw.
function payload(agent, data) {
  const { id, name, about, instructions, enabled, books, web, schedule, backend, provider, model, effort } = agent;
  const body = { version:data.version, name:name.trim(), about:about?.trim() || '', instructions:instructions.trim(),
    enabled, books:!remote(backend) && books, web:!remote(backend) && web, schedule, backend };
  if (id) body.id = id;
  if (backend === 'model') Object.assign(body, { provider, model, ...(effort ? {effort} : {}) });
  if (remote(backend) && linked(agent, data)) body[backend + 'Id'] = data[backend].id;
  return body;
}

function Switch({ label, hint, checked, disabled, change, compact }) {
  return html`<button type="button" role="switch" aria-label=${label} aria-checked=${checked} disabled=${disabled}
    class=${'ma-switch' + (compact ? ' ma-compact' : '')} onClick=${() => change(!checked)}>
    ${!compact && html`<span>${label}${hint && html`<small>${hint}</small>`}</span>`}<i aria-hidden="true"/>
  </button>`;
}

function AgentList({ data, catalog, busy, edit, save }) {
  const assigned = data.agents.filter(a => a.enabled);
  const ready = assigned.filter(a => {
    const choice = a.backend === 'default' ? data.selection : a;
    const provider = catalog.providers?.find(p => p.id === choice?.provider);
    if (choice?.provider === 'vllm' && catalog.providers) return a.ready && available(provider).some(m => m.id === choice.model);
    return a.ready && !provider?.offline;
  }).length;
  return html`<div class="ma-stack">
    <div class="ma-row">
      <h3 class="grow">${assigned.length} of ${data.agents.length} assigned${ready < assigned.length && html`<span class="ma-readiness">${ready} ready</span>`}</h3>
      <button type="button" class="btn primary" disabled=${busy} onClick=${() => edit(blank)}>${icon('plus')}New agent</button>
    </div>
    ${!data.selection?.model && data.agents.some(a => a.backend === 'default') && html`<p>Client default agents stay hidden until you set a model in Edit access. You can also assign individual models or computers.</p>`}
    ${!data.agents.length && html`<p>Create an agent for this login and business.</p>`}
    ${data.agents.length > 0 && html`<ul class="ma-list">
      ${data.agents.map(agent => html`<li key=${agent.id}>
        <button type="button" class="ma-agent" aria-label=${'Edit ' + agent.name} disabled=${busy} onClick=${() => edit(agent)}>
          <span class="ma-symbol" data-id=${agent.id}>${icon(symbols[agent.id] || 'sparkle', 18)}</span>
          <span class="ma-copy"><strong><bdi>${agent.name}</bdi></strong>${!agent.builtin && html`<em>Custom</em>`}
            ${agent.about && html`<small dir="auto">${agent.about}</small>`}
          </span>
          <span class="ma-source">${destination(agent, data, catalog)}</span>
          <span class="ma-edit">${icon('pencil', 15)}Edit</span>
        </button>
        <${Switch} label=${'Assign ' + agent.name} checked=${agent.enabled} disabled=${busy} compact
          change=${enabled => enabled && remote(agent.backend) && !linked(agent, data) ? edit(agent) : save({...agent, enabled})}/>
      </li>`)}
    </ul>`}
    ${data.agents.length > 0 && html`<p class="ma-caution">Changing an agent pauses its scheduled tasks for review.</p>`}
  </div>`;
}

function AgentEditor({ draft, set, busy, data, catalog, showProviders }) {
  const { backend, provider, model } = draft;
  const providers = catalog.providers || [];
  const selected = providers.find(p => p.id === provider);
  const vllm = providers.find(p => p.id === 'vllm');
  const models = available(selected);
  const efforts = models.find(m => m.id === model)?.efforts || [];
  const computer = remote(backend);
  const chooseBackend = key => set({backend:key, ...(remote(key) ? {[key + 'Id']:data[key]?.id} : {})});
  const chooseProvider = id => {
    const choices = available(providers.find(p => p.id === id));
    set({ provider:id, model:choices.length === 1 ? choices[0].id : '', effort:'' });
  };
  return html`<div class="ma-stack">
    <div class="ma-row">
      <h3 class="grow">${!draft.id ? 'New agent' : draft.builtin ? 'Edit built-in agent' : 'Edit custom agent'}</h3>
      <${Switch} label="Assigned" checked=${draft.enabled} disabled=${busy} change=${enabled => set({enabled})}/>
    </div>
    <div class="ma-fields">
      <${Field} label="Name"><input required autofocus maxlength="40" value=${draft.name} placeholder="Monthly close" disabled=${busy} onInput=${e => set({name:e.target.value})}/><//>
      <${Field} label="Tagline (optional)"><input maxlength="120" value=${draft.about || ''} placeholder="Review expenses and missing receipts" disabled=${busy} onInput=${e => set({about:e.target.value})}/><//>
    </div>
    <${Field} label="Instructions" hint="Keep credentials, personal identifiers and financial account details out.">
      <textarea required rows="4" maxlength="2000" disabled=${busy} placeholder="Review monthly expenses. List missing receipts and questions for the owner."
        value=${draft.instructions} onInput=${e => set({instructions:e.target.value})}></textarea>
    <//>
    <section class="ma-engine ma-stack">
      <${Field} label="Runs on">
        <select value=${backend} disabled=${busy} onChange=${e => chooseBackend(e.target.value)}>
          <option value="default">${destination({backend:'default'}, data, catalog)}</option>
          <option value="model">Choose a model</option>
          ${Object.keys(computers).map(key => html`<option key=${key} value=${key} disabled=${!data[key]?.id}>${destination({backend:key}, data, catalog)}</option>`)}
        </select>
      <//>
      ${backend === 'model' && html`
        <div class="ma-fields">
          <${Field} label="Provider"><select required value=${provider || ''} disabled=${busy} onChange=${e => chooseProvider(e.target.value)}>
            <option disabled value="">Select a provider</option>
            ${provider && !selected && html`<option disabled value=${provider}>${providerNames[provider] || provider} (unavailable)</option>`}
            ${providers.map(p => html`<option key=${p.id} value=${p.id}>${p.label || providerNames[p.id] || p.id}</option>`)}
          </select><//>
          <${Field} label="Model"><select required value=${model || ''} disabled=${busy || !models.length} onChange=${e => set({model:e.target.value, effort:''})}>
            <option disabled value="">Select a model</option>
            ${model && !models.some(m => m.id === model) && html`<option disabled value=${model}>${model} (unavailable)</option>`}
            ${models.map(m => html`<option key=${m.id} value=${m.id}>${modelLabel(m, provider)}</option>`)}
          </select><//>
        </div>
        ${efforts.length > 0 && html`<${Field} label="Reasoning effort">
          <select value=${draft.effort || ''} disabled=${busy} onChange=${e => set({effort:e.target.value})}>
            <option value="">Provider default</option>${efforts.map(level => html`<option key=${level} value=${level}>${level}</option>`)}
          </select><//>`}
        <div class="ma-row ma-config">
          <p class="grow">${catalog.error || (!catalog.providers ? 'Loading models…' : provider === 'vllm' ? vllmHint(vllm) : selected && !models.length ?
            'Configure this provider or refresh its models.' : 'Choose a model available to this login.')}</p>
          ${provider === 'vllm' ? html`<button type="button" class="btn sm" disabled=${busy || catalog.loading} onClick=${vllm ? catalog.refreshVllm : catalog.retry}>${catalog.loading ? 'Refreshing…' : 'Refresh models'}</button>` :
            html`<button type="button" class="btn sm" disabled=${busy} onClick=${showProviders}>Provider keys</button>`}
        </div>`}
      ${backend === 'default' && !data.selection?.model && html`<p>Choose a model here or set the client default in Edit access before using chat.</p>`}
      ${backend === 'default' && data.selection?.provider === 'vllm' && catalog.providers && html`<p>${vllmHint(vllm)}</p>`}
      ${computer && data[backend] && !linked(draft, data) && html`<div class="ma-warning ma-config">
        <span class="grow">The previous computer is unavailable. Confirm the replacement before saving.</span>
        <button type="button" class="btn sm" disabled=${busy} onClick=${() => chooseBackend(backend)}>Use ${data[backend].name}</button>
      </div>`}
      ${computer ? html`<p>${data[backend] ? 'When the client sends a task or a schedule runs, ' + computers[backend] + ' receives these instructions with it. The computer manages its own web access. The app sends no book data.' : 'Reconnect this computer in Manage computers or choose another option.'}</p>`
        : (!data.hermes && !data.grok) && html`<p>Link a dedicated Hermes or Grok computer in Manage computers to use it here.</p>`}
    </section>
    <div class="ma-permissions">
      <${Switch} label="Read books" hint="Read-only reports and transactions" checked=${!computer && draft.books} disabled=${busy || computer} change=${books => set({books})}/>
      <${Switch} label="Web access" hint="Search and browse pages" checked=${!computer && draft.web} disabled=${busy || computer} change=${web => set({web})}/>
      <${Switch} label="Scheduling" hint="Run recurring tasks" checked=${draft.schedule} disabled=${busy} change=${schedule => set({schedule})}/>
    </div>
    ${draft.id && html`<p class="ma-caution">Saving changes pauses this agent’s scheduled tasks for review.</p>`}
  </div>`;
}

export function ManagedAgents({ client, ctx, onEdit, onComputers, onClose }) {
  const catalog = useCatalog(client.id);
  const businesses = ctx.businesses.filter(b => client.grants.some(g => g.business_id === b.id));
  const [bid, setBid] = useState(() => (businesses.find(b => b.id === ctx.bid) || businesses[0])?.id);
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [providers, setProviders] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef(false);
  const leave = useRef();
  const base = '/access/users/' + client.id + '/agents/' + bid;
  const original = draft?.id ? data?.agents.find(a => a.id === draft.id) : blank;
  const dirty = draft && JSON.stringify(payload(draft, data)) !== JSON.stringify(payload(original, data));
  const editor = draft && !providers;
  const modelReady = !draft || draft.backend !== 'model' || available(catalog.providers?.find(p => p.id === draft.provider))
    .some(m => m.id === draft.model && (!draft.effort || m.efforts?.includes(draft.effort)));
  const ready = editor && dirty && draft.name.trim() && draft.instructions.trim() && modelReady &&
    (!remote(draft.backend) || linked(draft, data));

  useEffect(() => {
    if (!bid) return;
    let live = true;
    api(base).then(next => { if (live) setData(next); }).catch(e => {
      if (live) setNotice({ error:true, reload:true, text:e.message });
    });
    return () => { live = false; };
  }, [base, attempt]);

  const reset = () => { setDraft(null); setNotice(null); setProviders(false); };
  const discard = async () => !dirty || await confirmDialog({ title:'Discard changes?', body:'Edits to this agent have not been saved.', danger:true, confirmLabel:'Discard changes' });
  leave.current = async () => { if (!pending.current && await discard()) onClose(); };
  const reload = async () => {
    if (!pending.current && await discard()) { reset(); setData(null); setAttempt(n => n + 1); }
  };
  const switchBusiness = e => {
    const next = Number(e.target.value);
    if (pending.current || draft || next === bid || !businesses.some(b => b.id === next)) return;
    reset(); setData(null); setBid(next);
  };
  const change = patch => { setDraft(old => ({...old, ...patch})); if (!notice?.reload) setNotice(null); };
  const mutate = async (suffix, body, text) => {
    if (pending.current || notice?.reload) return;
    pending.current = true; setBusy(true); setNotice(null);
    try {
      const next = await api(base + suffix, {method:'POST', body});
      setData(next); setDraft(null); setNotice({text});
    } catch (e) { setNotice({error:true, reload:e.status === 409, text:e.message}); }
    finally { pending.current = false; setBusy(false); }
  };
  const save = agent => {
    const disable = !draft && !agent.enabled && (agent.ready === false || (remote(agent.backend) && !linked(agent, data)));
    const body = disable ? { id:agent.id, version:data.version, enabled:false } : payload(agent, data);
    const text = draft ? (agent.id ? 'Agent saved.' : 'Agent created.') : agent.enabled ? 'Agent assigned.' : 'Agent unassigned.';
    return mutate('/save', body, text);
  };
  const remove = async () => {
    if (!draft?.id || draft.builtin || pending.current) return;
    const approved = await confirmDialog({ title:'Delete ' + draft.name + '?', danger:true, confirmLabel:'Delete agent',
      body:'This removes the agent from this login and business and pauses its scheduled tasks. Turn off Assigned to keep the settings.' });
    if (approved) mutate('/remove', {id:draft.id, version:data.version}, 'Agent deleted.');
  };
  const locked = busy || !!notice?.reload;
  return html`<${Modal} wide title="Manage agents" onClose=${() => leave.current()}>
    <div class="ma-panel">
      <div class="ma-scope">
        <div><span class="field-label">Client login</span><bdi>${client.username}</bdi></div>
        ${businesses.length > 0 && html`<${Field} label="Business"><select value=${bid} onChange=${switchBusiness} disabled=${busy || !!draft || providers} data-autofocus>
          ${businesses.map(b => html`<option key=${b.id} value=${b.id}>${b.name}</option>`)}
        </select><//>`}
      </div>
      <div class="modal-body ma-body" key=${providers ? 'providers' : editor ? 'editor' : 'list-' + bid}>
        ${providers ? html`<div class="ma-stack">
          <div><h3>Provider keys and models</h3>
            <p>Changes apply to this login across all its businesses. A client key takes precedence over the shared key. Your administrator manages server connections.</p></div>
          <${ProviderList} catalog=${catalog} clientId=${client.id}/>
        </div>` : !bid ? html`<p>Assign a business in Edit access before setting up agents.</p>`
          : !data ? !notice && html`<p role="status">Loading agents…</p>`
          : editor ? html`<form id="ma-editor" onSubmit=${e => { e.preventDefault(); if (ready && !locked) save(draft); }}>
              <${AgentEditor} draft=${draft} data=${data} set=${change} busy=${busy} catalog=${catalog} showProviders=${() => setProviders(true)}/>
            </form>`
          : html`<div class="ma-stack">
            ${!data.allowed && html`<div class="ma-warning">${icon('lock')}<span>You can configure agents now. In Edit access, enable <b>Use Agents</b> for this business${!client.active ? ' and restore sign-in for this suspended login' : ''}.</span></div>`}
            <${AgentList} data=${data} catalog=${catalog} busy=${locked} edit=${agent => { setNotice(null); setDraft(agent); }} save=${save}/>
          </div>`}
      </div>
      <div class="modal-foot ma-foot">
        ${notice && html`<div class=${'ma-notice' + (notice.error ? ' ma-error' : '')} role=${notice.error ? 'alert' : 'status'}>
          <span class="grow">${notice.text}</span>
          ${notice.reload && html`<button type="button" class="btn sm" disabled=${busy} onClick=${reload}>Reload</button>`}
        </div>`}
        ${providers ? html`<span class="spacer"/><button type="button" class="btn" onClick=${() => setProviders(false)}>Back to ${draft ? 'agent' : 'agents'}</button>`
          : editor ? html`
            ${draft.id && !draft.builtin && html`<button type="button" class="btn danger-text" aria-label="Delete agent" disabled=${locked} onClick=${remove}>${icon('trash')}<span>Delete</span></button>`}
            <span class="spacer"/>
            <button type="button" class="btn" disabled=${busy} onClick=${async () => { if (await discard()) { setDraft(null); if (!notice?.reload) setNotice(null); } }}>Cancel</button>
            <button type="submit" class="btn primary" form="ma-editor" disabled=${locked || !ready}>${busy ? 'Saving…' : draft.id ? 'Save changes' : 'Create agent'}</button>`
          : html`
            <button type="button" class="btn" disabled=${busy} onClick=${onEdit}>Edit access</button>
            <button type="button" class="btn" disabled=${busy} onClick=${() => { setProviders(true); if (!notice?.reload) setNotice(null); }}>Provider keys</button>
            ${bid && html`<button type="button" class="btn" disabled=${busy} onClick=${() => onComputers(bid)}>Manage computers</button>`}
            <span class="spacer"/>
            <button type="button" class="btn" disabled=${busy} onClick=${onClose}>Done</button>`}
      </div>
    </div>
  <//>`;
}
