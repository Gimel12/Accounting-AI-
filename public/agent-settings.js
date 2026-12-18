import { html, useRef, useState, Icon, Modal, Field, href, confirmDialog } from './lib.js';
import { useCatalog, ProviderList, providerNames, modelLabel, vllmHint } from './ai-providers.js';
import { GrokPanel } from './agent-grok.js';
import { HermesPanel } from './agent-hermes.js';

const tabs = [['model','Model','sparkle'], ['connections','Connections','plug'], ['browser','Browser','desktop'], ['computers','Computers','agents']];
const computers = [['grok','Grok Bot'], ['hermes','Hermes']];

function ClientModel({ data: { selection, remaining } }) {
  return html`<div class="ags-stack">
    <h3>Your assigned model</h3>
    ${selection?.model ? html`<div class="ags-card">
      <div class="ags-row"><span class="ags-icon"><${Icon} name="sparkle" size=${19}/></span>
        <div><b>${selection.model}</b><p>${providerNames[selection.provider]}</p></div></div>
      <div class="ags-quota">${remaining == null ? 'Unlimited messages' : remaining + (remaining === 1 ? ' message left today' : ' messages left today')}</div></div>`
      : html`<p>No model has been assigned to your login yet.</p>`}
    <p>Your accountant manages the model and daily allowance for your login.</p>
    ${selection?.provider === 'vllm' && html`<p>The remote server receives chat and requested data. Public web queries go to Exa, including in Auto.</p>`}
    ${['local','ollama'].includes(selection?.provider) && html`<p>Your local server processes messages. Public web queries go to Exa, including in Auto.</p>`}
  </div>`;
}

function RemoteChoice({ provider, active, model, choose, busy, checking, reload }) {
  const offline = provider.offline || !provider.configured;
  const count = provider.models.length;
  const available = !offline && count > 0;
  const status = checking ? 'Checking…' : offline ? 'Offline' : !count ? 'No models' : 'Online';
  const live = model || (count === 1 ? provider.models[0] : null);
  return html`<div class="ags-remote" data-active=${active && available}>
    <button class="ags-remote-pick" type="button" aria-pressed=${active && available}
      disabled=${busy || checking || !available} onClick=${() => choose('vllm', live?.id || '')}>
      <span class="ags-icon"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
        <rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.1M7 17.5h.1M12 6.5h5M12 17.5h5"/></svg></span>
      <span class="ags-remote-copy" aria-live="polite">
        <span><b>vLLM Remote</b><small class="ags-state" data-ready=${available}>${status}</small></span>
        <span>${offline ? 'Check the connection and refresh.' : !count ? 'Waiting for a compatible model.' :
          live ? modelLabel(live, 'vllm') : count + ' models available'}</span>
      </span>
      ${available && html`<${Icon} name=${active ? 'check' : 'right'} size=${16}/>`}
    </button>
    <button type="button" class="ags-remote-refresh" aria-label="Refresh vLLM Remote models" title="Refresh models"
      disabled=${busy || checking} onClick=${reload}><${Icon} name="refresh" size=${17}/></button>
  </div>`;
}

function AccountantModel({ ctx, data, save, busy, refresh, close, clear }) {
  const catalog = useCatalog();
  const [draft, setDraft] = useState(null);
  const checking = catalog.loading;
  const modelField = useRef();
  const primary = p => p.id === 'openai' || p.id === 'anthropic';
  const order = ['openai', 'anthropic', 'vllm', 'xai', 'ollama', 'local'];
  const providers = order.map(id => catalog.providers?.find(p => p.id === id)).filter(Boolean)
    .map(p=>({...p,models:p.models.filter(m=>m.agents!==false)}));
  const vllm = providers.find(p => p.id === 'vllm');
  const others = providers.filter(p => !primary(p) && p !== vllm);
  const ready = p => p?.configured && p.models.length > 0;
  const preferred = draft || data.selection;
  // A catalog refresh can change the loaded model. Keep the saved or draft choice until explicitly replaced.
  const selected = preferred ? providers.find(p => p.id === preferred.provider) :
    providers.find(p => p !== vllm && ready(p));
  const model = preferred?.model ? selected?.models.find(m => m.id === preferred.model) :
    (selected?.models.length === 1 ? selected.models[0] : null);
  const unavailable = !!preferred?.model && !model;
  const current = !!model && selected.id === data.selection?.provider && model.id === data.selection.model;
  const change = (provider, model) => {
    const choices = providers.find(p => p.id === provider)?.models;
    clear(); setDraft({ provider, model:model ?? (choices?.length === 1 ? choices[0].id : '') });
  };
  const submit = e => {
    e.preventDefault();
    if (!checking && ready(selected) && model && !current) save('/model', { provider: selected.id, model: model.id }, 'Model saved.');
  };
  const setProviders = list => {
    const added = list.find(p => primary(p) && ready(p) && !ready(providers.find(old => p.id === old.id)));
    if (added && !data.selection && !draft) {
      change(added.id);
      requestAnimationFrame(() => {
        modelField.current?.focus({ preventScroll: true });
        modelField.current?.scrollIntoView({ block: 'center' });
      });
    }
    catalog.setProviders(list); clear(); refresh();
  };
  const keys = html`<section key="keys" class="ags-stack ags-section">
    <div><h3>Shared API keys</h3>
      <p>Get a key from <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener noreferrer">OpenAI</a> or <a href="https://platform.claude.com/keys/api-keys" target="_blank" rel="noopener noreferrer">Claude</a> and add it below. Keys here are shared across the practice.</p></div>
    <${ProviderList} catalog=${{ ...catalog, providers: catalog.providers && providers.filter(primary), setProviders }}/>
    ${!catalog.error && others.length > 0 && html`<details class="ags-other">
      <summary>Other providers</summary>
      <${ProviderList} catalog=${{ ...catalog, providers:others, setProviders }}/>
    </details>`}
    <p>For separate keys, choose Edit access under <a href=${href(ctx.bid,'access')} onClick=${close}>Client access</a>.</p>
  </section>`;
  const picker = catalog.providers && !catalog.error && html`<form key="picker" class="ags-stack ags-section" onSubmit=${submit}>
    <h3>Your model for ${ctx.biz.name}</h3>
    ${vllm && html`<${RemoteChoice} provider=${vllm} active=${selected === vllm && !unavailable} model=${selected === vllm && model}
      choose=${change} busy=${busy} checking=${checking} reload=${() => { clear(); catalog.refreshVllm(); }}/>`}
    ${providers.some(ready) || preferred ? html`<div class="ags-fields">
      <${Field} label="Provider"><select value=${preferred?.provider || selected?.id || ''} disabled=${busy || checking} onChange=${e => change(e.target.value)}>
        <option value="" disabled>Choose a provider</option>
        ${preferred && !selected && html`<option disabled value=${preferred.provider}>${providerNames[preferred.provider] || preferred.provider} (unavailable)</option>`}
        ${providers.map(p => html`<option key=${p.id} value=${p.id}>${p.label}</option>`)}
      </select><//>
      <${Field} label="Model"><select ref=${modelField} value=${preferred?.model || model?.id || ''} disabled=${busy || checking || !ready(selected)} onChange=${e => change(selected.id, e.target.value)}>
        <option value="" disabled>${!selected || ready(selected) ? 'Choose a model' : selected === vllm ? 'No models available' : 'Connect provider'}</option>
        ${unavailable && html`<option disabled value=${preferred.model}>${preferred.model} (unavailable)</option>`}
        ${selected?.models.map(m => html`<option key=${m.id} value=${m.id}>${modelLabel(m, selected.id)}</option>`)}
      </select><//>
    </div>` : !vllm && html`<p>After you save a key, choose a model here.</p>`}
    ${(selected || preferred) && html`<div class="ags-row">
      <p class="grow">${unavailable ? 'This model is unavailable. Refresh or choose a replacement to save.' :
        selected?.id === 'vllm' ? vllmHint(selected) : !ready(selected) ? 'Connect this provider or refresh its models under Shared API keys.' :
        ['local','ollama'].includes(selected.id) ? 'Your local server processes messages. Public web queries go to Exa, including in Auto.' : 'This provider receives your messages and tool results. Usage charges may apply.'}</p>
      <button type="submit" class="btn primary" disabled=${busy || checking || !ready(selected) || !model || current}>
        ${current && html`<${Icon} name="check" size=${15}/>`}${current ? 'In use' : busy ? 'Saving…' : 'Save model'}
      </button>
    </div>`}
  </form>`;
  return html`<div class="ags-stack">${data.selection || vllm ? [picker, keys] : [keys, picker]}</div>`;
}

function Connections({ ctx, data, save, busy, clear }) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [invalid, setInvalid] = useState(false);
  const add = async e => {
    e.preventDefault();
    const address = url.trim();
    let endpoint;
    try { endpoint = new URL(address); } catch {}
    if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.port || /[?#]/.test(address)) {
      setInvalid(true);
      return;
    }
    setToken('');
    if (await save('/connections', { name: name.trim(), url: address, token: token.trim() }, 'Connector added.')) {
      setName(''); setUrl('');
    }
  };
  const remove = async c => {
    if (await confirmDialog({ title: 'Remove ' + c.name + '?', body: 'This login will lose access to its tools for ' + ctx.biz.name + '.',
      danger: true, confirmLabel: 'Remove connector' })) {
      await save('/connections/remove', { id: c.id }, 'Connector removed.');
    }
  };
  return html`<div class="ags-stack">
    <div><h3>Your connections</h3><p>Only your login can use these tools for ${ctx.biz.name}. You review each action before it runs.</p></div>
    ${data.connections.map(c => html`<div class="ags-card" key=${c.id}>
      <div class="ags-row"><span class="ags-icon"><${Icon} name="plug" size=${18}/></span>
        <div class="grow"><b>${c.name}</b><p>${c.hostname}</p></div>
        <button class="btn sm danger-text" disabled=${busy} aria-label=${'Remove ' + c.name} onClick=${() => remove(c)}>Remove</button>
      </div>
      <details><summary>${c.tools.length} ${c.tools.length === 1 ? 'tool' : 'tools'}</summary>
        <ul>${c.tools.map(name => html`<li key=${name}>${name}</li>`)}</ul></details>
    </div>`)}
    ${data.connections.length >= 4 ? html`<p>All four connections are in use. Remove a connector to add another.</p>` : html`<form class="ags-stack ags-section" onSubmit=${add} onInput=${clear} autocomplete="off">
      <div><h3>Add an MCP connector</h3><p>Use a trusted service that supports Streamable HTTP. Its tool descriptions go to your model.</p></div>
      <${Field} label="Name"><input required maxlength="60" placeholder="My calendar" value=${name} disabled=${busy} onInput=${e => setName(e.target.value)}/><//>
      <${Field} label="Server URL" hint="Public HTTPS only. Leave out credentials, query strings and fragments.">
        <input required type="url" maxlength="2048" autocapitalize="none" spellcheck="false" placeholder="https://example.com/mcp" value=${url} disabled=${busy} aria-invalid=${invalid}
          onInput=${e => { setInvalid(false); setUrl(e.target.value); }}/>
      <//>
      ${invalid && html`<p class="form-error" role="alert">Enter a public HTTPS URL without credentials, custom ports, a query string or a fragment.</p>`}
      <${Field} label="Bearer token (optional)"><input type="password" autocomplete="off" spellcheck="false" maxlength="4096"
        value=${token} disabled=${busy} onInput=${e => setToken(e.target.value)}/><//>
      <div class="ags-actions"><button type="submit" class="btn primary" disabled=${busy || !name.trim() || !url.trim()}>
        <${Icon} name="plug" size=${15}/>${busy ? 'Working…' : 'Connect and find tools'}</button></div>
    </form>`}
  </div>`;
}

function Browser({ data, save, busy, clear }) {
  const [apiKey, setKey] = useState('');
  const [projectId, setProject] = useState('');
  const [editing, setEditing] = useState(false);
  const reset = () => { setKey(''); setProject(''); setEditing(false); };
  const add = async e => {
    e.preventDefault();
    if (!apiKey.trim()) return;
    setKey('');
    if (await save('/browser/config', { apiKey: apiKey.trim(), projectId: projectId.trim() }, 'Browserbase settings saved.')) reset();
  };
  const remove = async () => {
    if (await confirmDialog({ title: 'Remove Browserbase key?', body: 'You can still read public pages and prepare drafts with the built-in reader.',
      danger: true, confirmLabel: 'Remove key' })) {
      if (await save('/browser/config', { apiKey: '', projectId: '' }, 'Browserbase key removed.')) reset();
    }
  };
  return html`<div class="ags-stack">
    <div class="ags-card ags-row"><span class="ags-icon"><${Icon} name="globe" size=${20}/></span>
      <div><b>Built-in reader</b><p>Read public pages and draft form answers in chat. No browser key needed.</p></div>
    </div>
    <div><div class="ags-row"><h3>Browserbase</h3><span class="ags-state">${data.cloud ? 'Key saved' : 'Optional'}</span></div>
      <p>Use an isolated cloud browser for this login and business. Auto can fill drafts. Choose Ask first to review each draft before filling. Take control to check and submit the form yourself.</p>
    </div>
    <div class="ags-note"><${Icon} name="shield" size=${17}/><p>Browserbase receives page data and form entries. Usage charges may apply. Complete sensitive forms on your own device.</p></div>
    ${data.cloud && !editing ? html`<div class="ags-actions">
      <button class="btn danger-text" disabled=${busy} onClick=${remove}>Remove key</button>
      <button class="btn" disabled=${busy} onClick=${() => { clear(); setEditing(true); }}>Replace key</button>
    </div>` : html`<form class="ags-stack" onSubmit=${add} onInput=${clear} autocomplete="off">
      <${Field} label="Browserbase API key" hint=${html`<a href="https://www.browserbase.com/settings" target="_blank" rel="noopener noreferrer">Open Browserbase settings</a>`}><input required type="password" minlength="8" maxlength="1024" pattern="[!-~]+" title="Use a key without spaces." autocomplete="off" spellcheck="false" value=${apiKey}
        disabled=${busy} onInput=${e => setKey(e.target.value)}/><//>
      <${Field} label="Project ID (optional)"><input maxlength="100" pattern="[a-zA-Z0-9\\-]+" title="Use letters, numbers and hyphens." autocapitalize="none" spellcheck="false" value=${projectId}
        disabled=${busy} onInput=${e => setProject(e.target.value)}/><//>
      <div class="ags-actions">${data.cloud && html`<button type="button" class="btn" disabled=${busy} onClick=${reset}>Cancel</button>`}
        <button type="submit" class="btn primary" disabled=${busy || !apiKey.trim()}>${busy ? 'Saving…' : 'Save browser key'}</button>
      </div>
    </form>`}
  </div>`;
}

export function useSettingsActions(post) {
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const clear = () => setNotice(null);
  const markBusy = value => { pending.current = value; setBusy(value); };
  const save = async (path, body, message) => {
    if (pending.current) return false;
    markBusy(true); clear();
    try {
      await post(path, body);
      setNotice({ message });
      return true;
    } catch (e) { setNotice({ error: true, message: e.message }); return false; }
    finally { markBusy(false); }
  };
  return { notice, busy, pending, clear, markBusy, save };
}

export function ComputerSettings({ data, post, refresh, actions, initial, managed = false }) {
  const { busy, clear, markBusy, save } = actions;
  const [computer, setComputer] = useState(() => {
    if (initial) return initial;
    if (data.hermes && !data.grokSetup) return 'hermes';
    return data.hermesAllowed && !data.grokAllowed ? 'hermes' : 'grok';
  });
  const Panel = computer === 'hermes' ? HermesPanel : GrokPanel;
  return html`<div>
    <div class="ags-computers" role="group" aria-label="Computer provider">
      ${computers.map(([id,label]) => html`<button type="button" key=${id} aria-pressed=${computer === id} disabled=${busy}
        onClick=${() => { clear(); setComputer(id); }}>${label}</button>`)}
    </div>
    <${Panel} data=${data} post=${post} onBusy=${markBusy} save=${save} clear=${clear} busy=${busy} refresh=${refresh} managed=${managed}/>
  </div>`;
}

export function AgentSettings({ ctx, data, post, refresh, onClose, initial = 'model' }) {
  const direct = computers.some(([id]) => id === initial);
  const [tab, setTab] = useState(direct ? 'computers' : initial);
  const actions = useSettingsActions(post);
  const { pending, notice, clear, busy, save } = actions;
  const close = () => { if (!pending.current) { refresh(); onClose(); } };
  const Panel = tab === 'browser' ? Browser : tab === 'connections' ? Connections : ctx.accountant ? AccountantModel : ClientModel;
  return html`<${Modal} title="Agent settings" onClose=${close}>
    <div class="ags-panel">
      <div class="ags-tabs" role="group" aria-label="Agent settings sections">
        ${tabs.map(([id,label,icon]) => html`<button key=${id} aria-pressed=${tab === id} data-autofocus=${tab === id || undefined} disabled=${busy}
          onClick=${() => { clear(); setTab(id); }}><${Icon} name=${icon} size=${15}/>${label}</button>`)}
      </div>
      <div class="modal-body ags-body" key=${tab}>
        ${tab === 'computers' ? html`<${ComputerSettings} data=${data} post=${post} refresh=${refresh} actions=${actions} initial=${direct ? initial : null}/>`
          : html`<${Panel} ctx=${ctx} data=${data} save=${save} clear=${clear} busy=${busy} close=${close} refresh=${refresh}/>`}
      </div>
      <div class="modal-foot ags-foot">
        ${notice ? html`<span class=${notice.error ? 'ags-error' : 'ags-success'} role=${notice.error ? 'alert' : 'status'}>${notice.message}</span>`
          : html`<span class="ags-scope"><${Icon} name="lock" size=${13}/><span>${ctx.biz.name}</span></span>`}
        <button type="button" class="btn" disabled=${busy} onClick=${close}>Done</button>
      </div>
    </div>
  <//>`;
}
