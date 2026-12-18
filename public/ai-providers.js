import { html, useState, useEffect, api, Icon, Field, confirmDialog } from './lib.js';

export const providerNames = { xai: 'xAI', openai: 'OpenAI', anthropic: 'Anthropic', local: 'Local', ollama:'Local · Ollama', vllm:'vLLM Remote' };
const managed = id => id === 'ollama' || id === 'vllm';

export function vllmHint(provider) {
  if (!provider?.configured || provider.offline) return 'The remote server is unavailable. Refresh or contact your administrator.';
  if (!provider.models.length) return 'The server is online. Refresh after a compatible model is loaded.';
  return 'The remote server receives chat and requested data. Public web queries go to Exa, including in Auto.';
}

export function modelLabel(model, provider) {
  if (!['local','ollama'].includes(provider) || (model.label && model.label !== model.id)) return model.label || model.id;
  const local = { 'qwen3.8:27b':'Qwen 3.8 · 27B', 'gemma4:latest':'Gemma 4 · Latest' };
  return Object.hasOwn(local, model.id) ? local[model.id] : model.id;
}

export function useCatalog(clientId) {
  const base = clientId ? `/access/users/${clientId}/ai/providers` : '/ai/providers';
  const [providers, setProviders] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    setLoading(true);
    api(base).then(data => { if (live) { setProviders(data.providers); setError(''); } })
      .catch(e => { if (live) setError(e.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [base, attempt]);
  // GET can reuse a recent probe. A manual refresh must check the active model now.
  const refreshVllm = async () => {
    if (loading) return;
    setLoading(true);
    try {
      const result = await api(base + '/vllm', {method:'POST', body:{action:'refresh'}});
      setProviders(result.providers); setError('');
    } catch {
      setAttempt(v => v + 1); // Re-read the server's availability status after a failed probe.
      return;
    }
    setLoading(false);
  };
  const labeled = providers?.map(p => p.offline ? {...p, label:p.label+' (offline)', models:[]} : p.empty ? {...p, models:[]} : p) ?? null;
  return { base, providers:labeled, error, loading, refreshVllm, retry: () => setAttempt(v => v + 1), setProviders };
}

function ProviderEditor({ provider, clientId, catalog }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [notice, setNotice] = useState('');
  const remote = provider.id === 'vllm';
  const local = provider.id === 'local' || provider.id === 'ollama';
  const acceptsKey = !managed(provider.id);
  const source = provider.empty ? 'Online · No compatible models' : provider.offline ? 'Check the server and refresh models'
    : remote ? 'Online · Managed by your administrator'
    : provider.id === 'ollama' ? (provider.configured ? 'Local endpoint configured' : 'Local endpoint unavailable')
    : clientId && provider.keySource === 'shared' ? 'Shared key'
    : provider.keySource === 'client' ? 'Client-specific key'
    : provider.keySaved ? 'Saved key' : local && provider.configured ? 'Local endpoint configured' : 'No saved key';
  const run = async action => {
    if (busy) return;
    if (action === 'remove-key' && !(await confirmDialog({
      title:`Remove ${provider.label} key?`, body:clientId ? 'This client will use the shared provider configuration when one is available.' : 'Clients using this shared key will lose this provider until you save a replacement.',
      danger:true,confirmLabel:'Remove key',
    }))) return;
    setBusy(action); setError(''); setNotice('');
    try {
      const payload = action === 'save-key' ? {action,key:key.trim()} : {action};
      const data = await api(`${catalog.base}/${provider.id}`, {method:'POST', body:payload});
      catalog.setProviders(data.providers); setKey(''); setShowKeyForm(false);
      setNotice(action === 'test' ? 'Connection verified.' : action === 'refresh' ? 'Model list refreshed.' : action === 'save-key' ? 'Key verified and saved.' : 'Key removed.');
    } catch (e) { setKey(''); setError(e.message); if (remote) catalog.retry(); }
    finally { setBusy(''); }
  };
  return html`<details class="provider-card">
    <summary><span><b>${provider.label}</b><small>${source} · ${provider.models.length} ${provider.models.length === 1 ? 'model' : 'models'}</small></span><span aria-hidden="true">⌄</span></summary>
    <div class="provider-body">
      ${local && html`<p class="form-hint">Uses the local model server configured by your administrator.</p>`}
      ${remote && html`<p class="form-hint">${vllmHint(provider)}</p>`}
      <div class="provider-actions">
        ${acceptsKey && html`<button type="button" class="btn sm" disabled=${!!busy} onClick=${() => { setShowKeyForm(!showKeyForm); setKey(''); setError(''); }}>${showKeyForm ? 'Cancel key entry' : provider.keySaved ? 'Replace key' : clientId ? 'Add client key' : 'Add key'}</button>`}
        ${(provider.configured || local) && html`<button class="btn sm" type="button" disabled=${!!busy} onClick=${() => run('refresh')}>${busy === 'refresh' ? 'Refreshing…' : 'Refresh models'}</button>
          <button class="btn sm" type="button" disabled=${!!busy} onClick=${() => run('test')}>${busy === 'test' ? 'Testing…' : 'Test connection'}</button>`}
        ${acceptsKey && provider.keySaved && html`<button class="btn sm danger-text" type="button" disabled=${!!busy} onClick=${() => run('remove-key')}>Remove key</button>`}
      </div>
      ${acceptsKey && showKeyForm && html`<div class="provider-key">
        <${Field} label=${provider.label + ' API key'}><input type="password" autocomplete="off" spellcheck="false" value=${key} onInput=${e => setKey(e.target.value)} onKeyDown=${e => { if (e.key === 'Enter') { e.preventDefault(); if (key.trim()) run('save-key'); } }} /><//>
        <button class="btn primary sm" type="button" disabled=${!!busy || !key.trim()} onClick=${() => run('save-key')}>${busy === 'save-key' ? 'Verifying…' : 'Verify and save key'}</button>
      </div>`}
      ${error && html`<p class="form-error" role="alert">${error}</p>`}${notice && html`<p class="ok-text small" role="status">${notice}</p>`}
      ${provider.models.length > 0 && html`<details class="provider-models"><summary>Available models (${provider.models.length})</summary>
        <ul>${provider.models.map(model => html`<li key=${model.id}><b>${modelLabel(model, provider.id)}</b>${model.efforts?.length > 0 && html`<small>Reasoning · ${model.efforts.join(', ')}</small>`}</li>`)}</ul></details>`}
    </div>
  </details>`;
}

export function ProviderList({ catalog, clientId }) {
  if (catalog.error) return html`<p class="form-error" role="alert">${catalog.error} <button type="button" class="btn sm" onClick=${catalog.retry}>Try again</button></p>`;
  if (!catalog.providers) return html`<p class="muted" role="status">Loading providers…</p>`;
  return html`<div class="provider-list">${catalog.providers.map(p => html`<${ProviderEditor} key=${p.id} provider=${p} clientId=${clientId} catalog=${catalog} />`)}</div>`;
}

export function SharedProviders() {
  const catalog = useCatalog(null);
  return html`<section class="provider-section"><h3>Shared AI providers</h3><p class="form-hint">Connect the providers available to clients. Assign a model or add a client-specific key under Edit access.</p><${ProviderList} catalog=${catalog}/></section>`;
}

export function ClientAiFields({ client, catalog, config, setConfig, agentsEnabled }) {
  const providers = catalog.providers || [];
  const provider = providers.find(p => p.id === config.provider);
  const model = provider?.models.find(m => m.id === config.model);
  const set = patch => setConfig(old => ({...old,...patch}));
  const choose = id => {
    const models = providers.find(p => p.id === id)?.models || [];
    set({provider:id, model:id === 'vllm' && models.length === 1 ? models[0].id : '', effort:''});
  };
  const missingModel = config.model && !model;
  return html`<section class="client-ai-fields"><h3 class="access-subheading">Client AI</h3>
    <p class="form-hint">Choose a default model for this login. The daily allowance covers questions across businesses, including agents with their own models.</p>
    <div class="row2"><${Field} label="AI provider"><select aria-label="AI provider" value=${config.provider || ''} onChange=${e => choose(e.target.value)}>
      <option value="">No default model</option>
      ${Object.entries(providerNames).filter(([id]) => !managed(id) || config.provider === id || providers.some(p => p.id === id)).map(([id,label]) => html`<option key=${id} value=${id}>${providers.find(p => p.id === id)?.label || label}</option>`)}
    </select><//>
    ${config.provider && html`<${Field} label="AI model"><select aria-label="AI model" required value=${config.model || ''} onChange=${e => set({model:e.target.value,effort:''})}>
      <option value="">Select a model</option>
      ${missingModel && html`<option value=${config.model}>${config.model} (previously assigned)</option>`}
      ${provider?.models.map(m => html`<option key=${m.id} value=${m.id}>${modelLabel(m, provider.id)}</option>`)}
    </select><//>`}</div>
    ${config.provider && !catalog.error && catalog.providers && (config.provider === 'vllm' ? html`<p class="form-hint">${vllmHint(provider)}
      <button type="button" class="btn sm" disabled=${catalog.loading} onClick=${provider ? catalog.refreshVllm : catalog.retry}>${catalog.loading ? 'Refreshing…' : 'Refresh models'}</button></p>` :
      !provider?.models.length && html`<p class="form-hint">${client ? 'Configure this provider below or use a shared provider with available models.' : 'Configure the shared provider under AI providers, or create the login first and add a client key afterward.'}</p>`)}
    ${catalog.error && !client && html`<p class="form-error" role="alert">${catalog.error} <button type="button" class="btn sm" onClick=${catalog.retry}>Retry</button></p>`}
    ${model?.efforts?.length > 0 && html`<${Field} label="Reasoning effort"><select aria-label="Reasoning effort" value=${config.effort || ''} onChange=${e => set({effort:e.target.value})}>
      <option value="">Provider default${model.defaultEffort ? ` (${model.defaultEffort})` : ''}</option>${model.efforts.map(level => html`<option key=${level} value=${level}>${level}</option>`)}</select><//>`}
    ${(config.provider || agentsEnabled) && html`<div class="row2"><${Field} label="Daily allowance"><select aria-label="Daily allowance" value=${config.unlimited ? 'unlimited' : 'limited'} onChange=${e => set({unlimited:e.target.value === 'unlimited'})}>
      <option value="limited">Limit questions per day</option><option value="unlimited">Unlimited</option></select><//>
      ${!config.unlimited && html`<${Field} label="Questions per day"><input required type="number" min="0" step="1" value=${config.limit} onInput=${e => set({limit:e.target.value})} /><//>`}</div>`}
    ${client?.ai && (client.ai.model || agentsEnabled) && html`<p class="form-hint">${client.ai.usedToday} questions used today${client.ai.remaining === null ? ' · unlimited allowance' : ` · ${client.ai.remaining} remaining`}.</p>`}
    ${client && html`<details class="client-provider-box"><summary>Client-specific provider keys</summary><p class="form-hint">Use a separate provider key for this login, or use the shared connection.</p>
      <${ProviderList} clientId=${client.id} catalog=${catalog}/></details>`}
  </section>`;
}
