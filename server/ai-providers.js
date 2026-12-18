// Provider credentials and model catalogs belong to the practice, outside the accounting database and its backups.
import { chmodSync, closeSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ollamaConnection, ollamaChat, installedModels } from './agent-ollama.js';
import { vllmConnection, vllmPayload } from './agent-vllm.js';
import { agentStep } from './agent-model.js';
import { readAgentStream } from './agent-stream.js';
import { DATA_DIR } from './config.js';

const LABELS = { xai: 'xAI / Grok', openai: 'OpenAI', anthropic: 'Anthropic / Claude', local: 'Local model', ollama: 'Local · Ollama', vllm: 'vLLM Remote' };
const ORIGINS = { xai: 'https://api.x.ai/v1', openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com/v1' };
const STANDARD = ['low', 'medium', 'high'];
const EXTENDED = [...STANDARD, 'xhigh'];
const ALL_LEVELS = [...EXTENDED, 'max'];

function problem(status, message) { throw Object.assign(new Error(message), { status }); }
function knownProvider(id) {
  if (typeof id !== 'string' || !Object.hasOwn(LABELS, id)) problem(400, 'Choose a supported AI provider.');
  return id;
}

function localSettings(env) {
  const runtime = env.NEXGEN_LOCAL_AI_RUNTIME || 'vllm';
  if (!['vllm', 'ollama'].includes(runtime)) throw new Error('Unknown local AI runtime.');
  const rawUrl = env.NEXGEN_LOCAL_AI_URL?.trim();
  let base = '';
  if (rawUrl) {
    const url = new URL(rawUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid local AI service URL.');
    if (url.pathname === '/') url.pathname = '/v1';
    base = url.href.replace(/\/+$/, '');
  }
  const maxTokens = Number(env.NEXGEN_LOCAL_AI_MAX_TOKENS || (runtime === 'ollama' ? 32768 : 40960));
  const temperature = Number(env.NEXGEN_LOCAL_AI_TEMPERATURE || '0.6');
  if (!Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 1048576 || !(temperature >= 0 && temperature <= 2)) throw new Error('Invalid local AI generation settings.');
  return { base, runtime, maxTokens, temperature, preferredModel: env.NEXGEN_LOCAL_AI_MODEL || '' };
}

function baseModelId(id) {
  return id.startsWith('ft:') ? id.split(':')[1] || id : id;
}

function endpointSupport(row) {
  const endpoints = row.supported_endpoints || row.capabilities?.supported_endpoints;
  return Array.isArray(endpoints) ? endpoints.filter(e => typeof e === 'string') : [];
}

function chatModel(provider, row) {
  const id = row?.id;
  if (typeof id !== 'string' || !id || id.length > 250 || /[\u0000-\u001f\u007f]/.test(id)) return false;
  const modalities = row.output_modalities || row.architecture?.output_modalities;
  if (Array.isArray(modalities) && modalities.length && modalities.every(m => typeof m === 'string') && !modalities.some(m => /text/i.test(m))) return false;
  const endpoints = endpointSupport(row);
  if (provider === 'vllm') {
    if (endpoints.length) return endpoints.some(e => /(?:^|\/)chat\/completions$/.test(e));
    return !/(?:embed|rerank|whisper|reward[-_]?model)/i.test(id) && id === id.trim();
  }
  if (endpoints.length) return endpoints.some(e => /(?:^|\/)(?:responses|messages|chat\/completions)$/.test(e));
  // Bare model-list responses contain no per-model endpoint information. Exclude specialized
  // generators, encoders, tools and legacy completion-only models; keep new text-model aliases.
  const base = baseModelId(id).toLowerCase();
  return !/(?:embed|rerank|whisper|dall-e|sora|image|imagine|video|voice|audio|tts|realtime|transcri|moderation|speech|deep-research|search-preview|search-api|computer-use|instruct|babbage|davinci|curie|ada-00|robotic)/.test(base);
}

function declaredEfforts(row) {
  const options = row.supported_reasoning_efforts || row.reasoning_efforts || row.capabilities?.reasoning?.efforts;
  if (!Array.isArray(options)) return null;
  return ['none','minimal', ...ALL_LEVELS].filter(level => options.some(e => typeof e === 'string' && e.toLowerCase().replace(/^reasoning_effort_/, '') === level));
}

// Most model lists report identifiers only. Prefer explicit capabilities when the provider supplies them.
function effortOptions(provider, row, runtime) {
  const id = baseModelId(row.id).toLowerCase();
  const reported = declaredEfforts(row);
  if (reported) return reported;
  if (provider === 'anthropic') {
    const caps = row.capabilities?.effort;
    if (caps) return caps.supported === false ? [] : ALL_LEVELS.filter(level => caps[level]?.supported);
    if (/^claude-(?:fable|mythos|opus|sonnet|haiku)-5/.test(id) || /^claude-opus-4-[78]/.test(id)) return ALL_LEVELS;
    if (/^claude-opus-4-6/.test(id)) return [...STANDARD, 'max'];
    if (/^claude-sonnet-4-6/.test(id)) return STANDARD;
    return [];
  }
  if (provider === 'ollama' || provider === 'vllm') return [];
  if (provider === 'local') return runtime === 'vllm' && /(?:^|\/)qwen3\.8(?:-|$)/.test(id) ? ['low', 'medium', 'xhigh'] : [];
  if (provider === 'xai') {
    if (/^grok-(?:4\.[67](?:-|$)|4\.20-multi-agent)/.test(id)) return EXTENDED;
    if (/^grok-4\.5(?:-|$)/.test(id)) return STANDARD;
    if (/^grok-4\.3(?:-|$)/.test(id)) return ['none', ...STANDARD];
    if (/^grok-3-mini/.test(id)) return ['low', 'high'];
    return [];
  }
  if (/-chat(?:-|$)/.test(id)) return [];
  if (/^o[13]-pro/.test(id)) return [];
  if (/^gpt-5(?:\.[0-9]+)?-pro/.test(id)) return [];
  if (/^gpt-6\.2(?:-|$)/.test(id)) return ALL_LEVELS;
  if (/^gpt-(?:6(?:\.1)?|5\.6)(?:-|$)/.test(id)) return ['none', ...ALL_LEVELS];
  if (/^gpt-5\.[245](?:-|$)/.test(id)) return ['none', ...EXTENDED];
  if (/^gpt-5\.1(?:-|$)/.test(id)) return ['none', ...STANDARD];
  if (/^gpt-5(?:-|$)/.test(id)) return ['minimal', ...STANDARD];
  if (/^o[134](?:-|$)/.test(id)) return STANDARD;
  return [];
}

function modelInfo(provider, row, runtime) {
  const efforts = effortOptions(provider, row, runtime);
  const info = { id: row.id, label: String(row.display_name || row.id).slice(0, 250), efforts, defaultEffort: null };
  if (provider === 'vllm') {
    if (Number.isSafeInteger(row.max_model_len) && row.max_model_len >= 128) info.context = row.max_model_len;
    if (!row.display_name) info.label = row.id.replace(/^qwen([\d.]+)-(\d+)b-a(\d+)b-uncensored-fp8$/i, 'Qwen$1 $2B A$3B · Uncensored FP8');
  }
  if (provider === 'anthropic') {
    info.adaptive = row.capabilities?.thinking?.types?.adaptive?.supported ?? /^claude-(?:fable|mythos|opus|sonnet)-(?:5|4-[678])/.test(row.id);
    info.maxOutputTokens = Number.isSafeInteger(row.max_tokens) && row.max_tokens > 0 ? row.max_tokens : (/^claude-(?:2|3-)/.test(row.id) ? 4096 : 12000);
  }
  if (provider === 'openai') {
    const endpoints = endpointSupport(row);
    info.chatCompletions = endpoints.length ? !endpoints.some(e => /(?:^|\/)responses$/.test(e))
      : row.id.startsWith('ft:') || /^(?:gpt-3\.5|gpt-4(?:$|-(?!1))|chatgpt-4o)/.test(row.id);
  }
  return info;
}

function responseText(response) {
  return (response.output || []).filter(part => part.type === 'message')
    .flatMap(part => part.content || []).filter(part => part.type === 'output_text' || part.type === 'refusal')
    .map(part => part.text || part.refusal).join('\n');
}

// An injectable transport permits isolated provider contract tests. Production always uses fixed cloud origins.
export function createAiProviderService({ directory = DATA_DIR, transport = fetch, env = process.env } = {}) {
  const local = localSettings(env);
  const ollama = ollamaConnection(directory);
  const vllm = vllmConnection(directory);
  const base = { ...ORIGINS, local: local.base, ollama: ollama?.base, vllm: vllm?.base };
  const isLocal = id => ['local', 'ollama', 'vllm'].includes(id);
  const filename = join(directory, 'provider-settings.sqlite');
  closeSync(openSync(filename, 'a', 0o600));
  chmodSync(filename, 0o600);
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS providers (
      scope INTEGER NOT NULL, provider TEXT NOT NULL, credential TEXT NOT NULL,
      models TEXT NOT NULL, scanned TEXT, version INTEGER NOT NULL, PRIMARY KEY(scope,provider)
    );`);
  const masterFile = env.NEXGEN_PROVIDER_MASTER_KEY_FILE || join(directory, 'provider-master.key');
  function masterKey(canCreate) {
    let bytes;
    try { bytes = readFileSync(masterFile); } catch (error) {
      if (error.code !== 'ENOENT' || !canCreate || db.prepare("SELECT 1 FROM providers WHERE credential!='' LIMIT 1").get()) {
        problem(503, 'The protected credential store is unavailable. Contact your accountant.');
      }
      // Publish a fully written key atomically, including when two local processes initialize at once.
      const tmp = masterFile + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, randomBytes(32), { flag: 'wx', mode: 0o600 });
      try {
        try { linkSync(tmp, masterFile); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      } finally { unlinkSync(tmp); }
      bytes = readFileSync(masterFile);
    }
    if (bytes.length !== 32) problem(503, 'The protected credential store is unavailable. Contact your accountant.');
    return bytes;
  }
  const context = (scope, provider) => Buffer.from('Nexgen_accounting:provider:' + scope + ':' + provider +
    (provider === 'vllm' ? ':' + base.vllm : ''));
  function seal(key, scope, provider) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', masterKey(true), iv);
    cipher.setAAD(context(scope, provider));
    const ciphertext = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join('.');
  }
  function unseal(record) {
    if (!record?.credential) return '';
    try {
      const [version, iv, tag, ciphertext] = record.credential.split('.');
      if (version !== 'v1') throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', masterKey(false), Buffer.from(iv, 'base64'));
      decipher.setAAD(context(record.scope, record.provider));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
    } catch { problem(503, 'The protected credential store is unavailable. Contact your accountant.'); }
  }
  const read = db.prepare('SELECT * FROM providers WHERE scope=? AND provider=?');
  const save = db.prepare(`INSERT INTO providers(scope,provider,credential,models,scanned,version)
    VALUES(?,?,?,?,?,1) ON CONFLICT(scope,provider) DO UPDATE SET credential=excluded.credential,
    models=excluded.models,scanned=excluded.scanned,version=providers.version+1`);
  function effective(provider, userId) {
    if (provider === 'vllm') return read.get(0, provider);
    const scoped = userId ? read.get(userId, provider) : undefined;
    return scoped?.credential ? scoped : read.get(0, provider);
  }
  const probes = new Map();
  // Discover the actual served names, including aliases, even when Ollama
  // isn't configured. Only the operator CLI can set/rotate the shared key.
  async function refreshVllm(pairingKey) {
    if (!vllm) problem(400, 'vLLM Remote is not configured.');
    const previous = read.get(0, 'vllm');
    const key = pairingKey ?? unseal(previous);
    const models = await discover('vllm', key);
    const catalog = JSON.stringify(models);
    if (key && catalog.includes(key)) problem(502, 'vLLM Remote returned an invalid catalog.');
    if (read.get(0, 'vllm')?.version !== previous?.version) problem(409, 'The model list changed. Refresh and try again.');
    if (pairingKey || previous?.models !== catalog) {
      const credential = pairingKey ? seal(key, 0, 'vllm') : previous?.credential || '';
      save.run(0, 'vllm', credential, catalog, new Date().toISOString());
    }
    return models;
  }
  async function pairVllm(key) {
    if (typeof key !== 'string' || !/^[\x21-\x7e]{8,1024}$/.test(key)) problem(400, 'Invalid vLLM credential.');
    const models = await refreshVllm(key);
    probes.delete('vllm');
    return models;
  }
  function probeVllm(force = false) {
    const cached = probes.get('vllm');
    if (cached?.pending || (!force && cached?.until > Date.now())) return cached.done;
    const state = {pending:true};
    state.done = refreshVllm().then(models => {
      state.installed = new Set(models.map(model => model.id));
    }, err => {
      state.offline = true;
      throw err;
    }).finally(() => {
      state.pending = false;
      state.until = Date.now() + (state.offline ? 5000 : 15000);
    });
    probes.set('vllm', state);
    return state.done;
  }
  async function checkLocalHosts() {
    const checks = (ollama ? ['ollama','local'] : []).filter(id=>base[id]).map(id=>{
      const existing=probes.get(id);
      if (existing?.until>Date.now()) return existing.done;
      const check={until:Date.now()+60000};
      check.done=request(id,'',id==='ollama'?'/api/tags':'/models',{timeout:1800})
        .then(result=>{
          check.offline=false;
          if (id==='ollama') check.installed=new Set((installedModels(result) || []).map(m=>m.id));
        },e=>{check.offline=![401,403].includes(e.upstreamStatus);});
      probes.set(id,check);
      return check.done;
    });
    if (vllm) checks.push(probeVllm().catch(() => {}));
    await Promise.all(checks);
  }
  const probe=id=>probes.get(id)?.until>Date.now() ? probes.get(id) : null;
  const offline=(id,model)=>{
    const status=probe(id);
    return !!(status?.offline || (status?.installed && (model ? !status.installed.has(model) : !status.installed.size)));
  };
  function settings(userId) {
    return { providers: Object.entries(LABELS).filter(([id])=>(id!=='ollama' || ollama) && (id!=='vllm' || vllm)).map(([id, label]) => {
      if (id==='local' && ollama) label='Local · '+(local.runtime==='vllm'?'vLLM':'OpenAI compatible');
      const row = effective(id, userId);
      const keySaved = id !== 'vllm' && !!read.get(userId || 0, id)?.credential;
      const configured = isLocal(id) ? !!base[id] : !!row?.credential;
      const installed=probe(id)?.installed;
      return { id, label, configured, keySaved, ...(installed?.size===0 ? {empty:true} : offline(id)?{offline:true}:{}), keySource: id !== 'vllm' && row?.credential ? (row.scope ? 'client' : 'shared') : null,
        models: configured && row && !(id === 'vllm' && offline(id)) ? JSON.parse(row.models).filter(m=>!installed || installed.has(m.id)).map(({id,label,efforts,defaultEffort,chatCompletions}) =>
          ({id,label,efforts,defaultEffort,...(chatCompletions ? {agents:false} : {})})) : [], updatedAt: row?.scanned || null };
    }) };
  }
  function validated(selection, userId, forAgent = false) {
    const provider = knownProvider(selection?.provider);
    const row = effective(provider, userId);
    if (!row || !(isLocal(provider) ? base[provider] : row.credential)) problem(400, 'Configure this provider and refresh its models first.');
    const model = JSON.parse(row.models).find(m => m.id === selection.model);
    if (!model) problem(400, 'Select an available model.');
    if (forAgent && model.chatCompletions) problem(400, 'Choose an OpenAI model with Responses API support.');
    const effort = selection.effort;
    if (effort != null && effort !== '' && !model.efforts.includes(effort)) problem(400, 'Choose a supported reasoning level.');
    return { provider, model: model.id, ...(effort ? { effort } : {}) };
  }
  async function request(provider, key, path, { payload, signal, onDelta, timeout = 20000 } = {}) {
    // A transient outage should fail inference without invalidating a saved
    // selection or changing the revision of its scheduled tasks.
    if (provider === 'vllm' && payload && offline(provider, payload.model)) problem(503, 'vLLM Remote is unavailable. Refresh the model list and try again.');
    if (!base[provider]) problem(400, 'The local AI service address has not been configured.');
    const headers = provider === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : key ? { Authorization: 'Bearer ' + key } : {};
    if (payload) headers['Content-Type'] = 'application/json';
    // No upstream body, headers, prompts, URLs or credential fragments enter a client error or log.
    let listenerFailure;
    try {
      const deadline = AbortSignal.timeout(timeout);
      const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const res = await transport(base[provider] + path, { method: payload ? 'POST' : 'GET', headers,
        ...(payload ? { body: JSON.stringify(payload) } : {}), redirect: 'error', signal: stop });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const label = LABELS[provider];
        if ([401,403,404,405].includes(res.status)) {
          const message = res.status === 401 || res.status === 403 ? ' rejected the credential or model access.' : ' does not offer that endpoint or model.';
          throw Object.assign(new Error(label + message), { status: 400, upstreamStatus: res.status });
        }
        if (res.status === 429) problem(429, label + ' has reached a rate or usage limit.');
        problem(502, label + ' could not complete the request (HTTP ' + res.status + ').');
      }
      const mime = res.headers?.get?.('content-type')?.split(';')[0].trim().toLowerCase();
      if (onDelta && (mime === 'text/event-stream' || (provider === 'ollama' && ['application/x-ndjson','application/ndjson'].includes(mime)))) {
        return await readAgentStream(provider, res.body, key, stop, text => {
          try { onDelta(text); }
          catch (error) { listenerFailure = {error}; throw error; }
        });
      }
      // A compatible server can answer stream:true with a normal JSON reply.
      // Use that reply once, never retry a request that may already be billed.
      return await res.json();
    } catch (err) {
      if (listenerFailure) throw listenerFailure.error;
      if (signal?.aborted) throw signal.reason;
      if (err.status) throw err;
      problem(502, LABELS[provider] + ' could not be reached or returned an unreadable response.');
    }
  }
  async function discover(provider, key) {
    let path = provider === 'ollama' ? '/api/tags' : provider === 'xai' ? '/language-models' : provider === 'anthropic' ? '/models?limit=1000' : '/models';
    const found = new Map();
    const visited = new Set();
    while (path) {
      if (visited.has(path) || visited.size >= 20) problem(502, 'The provider returned an invalid model catalog.');
      visited.add(path);
      let page;
      try { page = await request(provider, key, path, provider === 'vllm' ? {timeout:4000} : {}); }
      catch (err) {
        if (provider === 'xai' && path === '/language-models' && [401,403,404,405].includes(err.upstreamStatus)) {
          path = '/models';
          continue;
        }
        throw err;
      }
      const rows = provider==='ollama' ? installedModels(page) : path === '/language-models' ? page?.models : page?.data;
      if (!Array.isArray(rows)) problem(502, 'The provider returned an invalid model catalog.');
      for (const row of rows) if (chatModel(provider, row)) found.set(row.id, modelInfo(provider, row, local.runtime));
      path = provider === 'anthropic' && page.has_more && page.last_id ? '/models?limit=1000&after_id=' + encodeURIComponent(page.last_id) : null;
    }
    if (!found.size && provider !== 'vllm') problem(400, provider==='ollama' ? 'Ollama is online with no compatible local models. Refresh after installing a model with tool support.' : 'The provider returned no compatible text models.');
    const preferred = (provider==='ollama' ? ollama : provider==='vllm' ? vllm : local).preferredModel;
    return [...found.values()].sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred) || a.label.localeCompare(b.label));
  }
  async function update(provider, body, userId, recheck = () => {}) {
    knownProvider(provider);
    const action = body?.action;
    if (!['save-key', 'remove-key', 'refresh', 'test'].includes(action)) problem(400, 'Choose a supported provider action.');
    if (provider === 'vllm') {
      if (!vllm || !['refresh','test'].includes(action)) problem(400, 'vLLM Remote uses the operator’s connection.');
      await probeVllm(true);
      recheck();
      return settings(userId);
    }
    if (provider==='ollama' && (!ollama || !['refresh','test'].includes(action))) problem(400, 'Ollama uses the operator’s local connection.');
    const inputKey = typeof body.key === 'string' ? body.key.trim() : '';
    if (action === 'save-key' && (inputKey.length < 8 || inputKey.length > 1024 || /[^\x21-\x7e]/.test(inputKey))) problem(400, 'Enter a valid provider API key.');
    const scope = userId || 0;
    if (action === 'remove-key') {
      recheck();
      save.run(scope, provider, '', '[]', null);
      return settings(userId);
    }
    const previous = effective(provider, userId);
    const target = action === 'save-key' ? scope : previous?.scope || 0;
    const originalVersion = read.get(target, provider)?.version;
    const key = action === 'save-key' ? inputKey : unseal(previous);
    if (!isLocal(provider) && !key) problem(400, 'Save an API key first.');
    const models = await discover(provider, key);
    if (isLocal(provider)) probes.delete(provider);
    recheck();
    if (read.get(target, provider)?.version !== originalVersion || (action !== 'save-key' && effective(provider, userId)?.scope !== previous?.scope)) {
      problem(409, 'The provider configuration changed. Refresh and try again.');
    }
    const encrypted = action === 'save-key' ? seal(inputKey, target, provider) : previous?.credential || '';
    save.run(target, provider, encrypted, JSON.stringify(models), new Date().toISOString());
    return settings(userId);
  }
  function localCompletion({ provider, model, effort, messages, tools, key, signal, details }) {
    const config = provider === 'vllm' ? vllm : local;
    const body = {
      model, messages, max_tokens: config.maxTokens, temperature: config.temperature,
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
    };
    const payload = provider === 'vllm' ? vllmPayload(vllm, body, details) : body;
    return request(provider, key, '/chat/completions', { signal, timeout: 180000, payload });
  }
  // Only the accountant's server-side assistant supplies a tool catalog. Client chats remain text-only.
  async function localAccountantModel({ provider = 'local', model, effort, messages, tools, signal }) {
    if (!['local','vllm'].includes(provider)) problem(400, 'Choose a local assistant provider.');
    validated({ provider, model, effort });
    const record = effective(provider);
    const key = unseal(record);
    const details = JSON.parse(record.models).find(m => m.id === model);
    const result = await localCompletion({ provider, model, effort, messages, tools, signal, key, details });
    if (key && JSON.stringify(result?.choices || []).includes(key)) problem(502, 'The local model returned an unusable response.');
    return result;
  }
  async function complete({ provider, model, effort, system, messages, signal, userId }) {
    validated({ provider, model, effort }, userId);
    const record = effective(provider, userId);
    const key = unseal(record);
    const details = JSON.parse(record.models).find(m => m.id === model);
    if (!Array.isArray(messages) || !messages.length || messages.some(m => !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string')) {
      problem(400, 'Provide a text conversation for the assistant.');
    }
    const history = messages.map(({ role, content }) => ({ role, content }));
    let text;
    if (isLocal(provider)) {
      const conversation = system ? [{ role: 'system', content: system }, ...history] : history;
      const result = provider==='ollama'
        ? await ollamaChat(ollama,{model,messages:conversation},payload=>request(provider,'','/api/chat',{payload,signal,timeout:180000}))
        : await localCompletion({ provider, model, effort, messages: conversation, key, signal, details });
      if (key && JSON.stringify(result?.choices || []).includes(key)) problem(502, 'The local model returned an unusable response.');
      text = result.choices?.[0]?.message?.content;
    } else if (provider === 'anthropic') {
      const result = await request(provider, key, '/messages', { signal, timeout: 180000, payload: {
        model, ...(system ? { system } : {}), messages: history, max_tokens: Math.min(12000, details.maxOutputTokens || 12000),
        ...(details.adaptive ? { thinking: { type: 'adaptive' } } : {}),
        ...(effort ? { output_config: { effort } } : {}),
      } });
      text = (result.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
    } else if (provider === 'openai' && details.chatCompletions) {
      const conversation = system ? [{ role: 'system', content: system }, ...history] : history;
      const result = await request(provider, key, '/chat/completions', { signal, timeout: 180000, payload: {
        model, messages: conversation, store: false, ...(effort ? { reasoning_effort: effort } : {}),
      } });
      text = result.choices?.[0]?.message?.content;
    } else {
      const result = await request(provider, key, '/responses', { signal, timeout: 180000, payload: {
        model, input: system ? [{ role: 'system', content: system }, ...history] : history, store: false,
        max_output_tokens: 12000, ...(effort ? { reasoning: { effort } } : {}),
      } });
      text = responseText(result);
    }
    if (typeof text !== 'string' || !text.trim()) problem(502, 'The model returned no reply. Try a lower reasoning level or another model.');
    return text.trim();
  }
  // This namespace is inaccessible to provider management routes (knownProvider).
  // AAD binds the encrypted connection to its owner, business and random connection ID.
  function agentConnection(userId, tenant, id, value) {
    const name = 'agent/' + tenant + '/' + id;
    if (value === null) {
      db.prepare('DELETE FROM providers WHERE scope=? AND provider=?').run(userId, name);
    } else if (value !== undefined) {
      save.run(userId, name, seal(JSON.stringify(value), userId, name), '[]', new Date().toISOString());
    } else {
      const row = read.get(userId, name);
      return row ? JSON.parse(unseal(row)) : null;
    }
  }
  async function agent(options) {
    const { provider, model, userId } = options;
    validated(options, userId, true);
    const record = effective(provider, userId);
    const key = unseal(record);
    const details = JSON.parse(record.models).find(m => m.id === model);
    let published = false;
    const onDelta = options.onDelta && (text => {
      options.signal?.throwIfAborted();
      published = true;
      options.onDelta(text);
      options.signal?.throwIfAborted();
    });
    const step = await agentStep({ ...options, onDelta, provider:isLocal(provider)?'local':provider,
      local:provider==='ollama'?ollama:provider==='vllm'?vllm:local, details, request: async (path, payload, signal, notify) => {
        if (provider==='ollama') return ollamaChat(ollama,payload,body=>request(provider,'','/api/chat',
          {payload:body,signal,onDelta:notify,timeout:240000}));
        if (provider === 'vllm') payload = vllmPayload(vllm, payload, details);
        const result = await request(provider, key, path, { payload, signal, onDelta:notify, timeout:provider==='vllm'?240000:90000 });
        if (key && JSON.stringify(result).includes(key)) problem(502, 'The provider returned an unusable response.');
        return result;
      } });
    if (key && step.text.includes(key)) problem(502, 'The provider returned an unusable response.');
    if (!published && step.text && !step.calls.length && !step.paused) onDelta?.(step.text);
    return step;
  }
  return { settings, pairVllm, checkLocalHosts, offline, validated, update, complete, localAccountantModel, agent, agentConnection, close: () => db.close() };
}

let singleton;
const service = () => singleton ||= createAiProviderService();
export const checkLocalHosts = () => service().checkLocalHosts();
export const localHostOffline = (id,model) => service().offline(id,model);
export const providerSettings = userId => service().settings(userId);
export const validateSelection = (selection, userId) => service().validated(selection, userId);
export const runAgentStep = options => service().agent(options);
export const validateAgentModel = (selection,userId) => service().validated(selection,userId,true);
export const agentConnection = (...args) => service().agentConnection(...args);
export const completeAiChat = options => service().complete(options);
export const runLocalAccountantModel = options => service().localAccountantModel(options);

export function registerAiProviders(on, { requireClientAccount }) {
  const root = '/api/ai/providers';
  const scoped = '/api/access/users/:id/ai/providers';
  for (const [path, individual] of [[root, false], [scoped, true]]) {
    const scope = c => individual ? requireClientAccount(Number(c.params.id)).id : undefined;
    on('GET', path, async c => {
      await checkLocalHosts();
      c.reauthorize();
      return providerSettings(scope(c));
    }, { quiet: true });
    on('POST', path + '/:provider', async c => {
      const id = scope(c);
      const body = await c.json();
      return service().update(c.params.provider, body, id, () => { c.reauthorize(); scope(c); });
    }, { quiet: true });
  }
}
