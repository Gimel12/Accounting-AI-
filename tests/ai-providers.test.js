// Verify provider contracts without sending credentials or books to any external service.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAiProviderService } from '../server/ai-providers.js';
import { startServer } from './helpers.js';

const qwen = 'qwen3.8-27b-uncensored';
const localUrl = 'http://127.0.0.1:9/v1'; // transport is replaced for every call
const env = { NEXGEN_LOCAL_AI_URL: localUrl, NEXGEN_LOCAL_AI_MODEL: qwen, NEXGEN_LOCAL_AI_RUNTIME: 'vllm',
  NEXGEN_LOCAL_AI_TEMPERATURE: '0.6', NEXGEN_LOCAL_AI_MAX_TOKENS: '40960' };
const response = data => Response.json(data);
const newKey = () => 'test-' + randomBytes(20).toString('hex');
const context = { system: 'Answer bookkeeping questions.', messages: [{ role: 'user', content: 'What is a receipt?' }] };
const selection = { provider: 'openai', model: 'gpt-6.2-sol', effort: 'low' };

function fixture(t, transport) {
  const directory = mkdtempSync(join(tmpdir(), 'nexgen-provider-test-'));
  const master = join(directory, 'test-protected-master');
  const options = { directory, transport, env: { ...env, NEXGEN_PROVIDER_MASTER_KEY_FILE: master } };
  const svc = createAiProviderService(options);
  t.after(() => { svc.close(); rmSync(directory, { recursive: true, force: true }); });
  return { svc, directory, master, options };
}

test('model lists contain text models with provider-specific reasoning controls', async t => {
  const calls = [];
  const { svc } = fixture(t, async (target, opts) => {
    calls.push({ target, headers: opts.headers, redirect: opts.redirect, method: opts.method });
    const url = new URL(target);
    if (url.host === 'api.openai.com') return response({ data: [
      { id: 'gpt-6.2-sol' }, { id: 'gpt-4o' }, { id: 'text-embedding-3-small' }, { id: 'gpt-image-1' }, { id: 'gpt-4o-realtime' },
    ] });
    if (url.host === 'api.x.ai') return response({ models: [{ id: 'grok-4.7' }, { id: 'grok-4.3' }, { id: 'grok-imagine-image-2' }] });
    if (url.host === 'api.anthropic.com') {
      if (url.searchParams.has('after_id')) return response({ data: [{ id: 'claude-example', capabilities: { effort: { supported: false } } }] });
      return response({ has_more: true, last_id: 'first', data: [{ id: 'claude-sonnet-5', display_name: 'Claude Sonnet',
        capabilities: { effort: { supported: true, low: { supported: true }, max: { supported: false }, medium: { supported: true } } } }] });
    }
    return response({ data: [{ id: qwen }, { id: 'other-local' }, { id: 'embed-v2' }] });
  });
  for (const id of ['openai', 'anthropic', 'xai']) await svc.update(id, { action: 'save-key', key: newKey() });
  const { providers } = await svc.update('local', { action: 'refresh' });
  const models = id => providers.find(p => p.id === id).models;
  assert.deepEqual(models('openai').map(m => m.id).sort(), ['gpt-4o', 'gpt-6.2-sol']);
  assert.deepEqual(models('openai').find(m => m.id === 'gpt-6.2-sol').efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(models('anthropic').find(m => m.id === 'claude-sonnet-5').efforts, ['low', 'medium']);
  assert.deepEqual(models('anthropic').find(m => m.id === 'claude-example').efforts, []);
  assert.deepEqual(models('xai').find(m => m.id === 'grok-4.7').efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(models('local')[0], { id: qwen, label: qwen, efforts: ['low', 'medium', 'xhigh'], defaultEffort: null });
  assert.ok(calls.every(c => c.method === 'GET' && c.redirect === 'error'));
  assert.equal(calls.at(-1).target, localUrl + '/models');
  assert.equal(calls.at(-1).headers.Authorization, undefined);
  assert.throws(() => svc.validated({ provider: 'local', model: qwen, effort: 'high' }), { status: 400 });
  assert.throws(() => svc.validated({ provider: 'openai', model: 'gpt-image-1' }), { status: 400 });
});

test('client keys override shared keys, failed updates preserve them, and keys are encrypted outside the books', async t => {
  const sharedKey = newKey(), clientKey = newKey(), rejectedKey = newKey();
  const calls = [];
  const { svc, directory, master, options } = fixture(t, async (url, opts) => {
    calls.push(opts.headers.Authorization);
    if (opts.headers.Authorization === 'Bearer ' + rejectedKey) return new Response(rejectedKey, { status: 401 });
    if (url.endsWith('/models')) return response({ data: [{ id: 'gpt-6.2-sol' }, { id: opts.headers.Authorization === 'Bearer ' + clientKey ? 'gpt-5.6-client' : 'gpt-5.6-shared' }] });
    const req = JSON.parse(opts.body);
    assert.equal(req.store, false);
    assert.deepEqual(req.reasoning, { effort: 'low' });
    assert.deepEqual(req.input, [{ role: 'system', content: context.system }, ...context.messages]);
    return response({ output: [{ type: 'reasoning', content: [] }, { type: 'message', content: [{ type: 'output_text', text: 'Reply.' }] }] });
  });
  await svc.update('openai', { action: 'save-key', key: sharedKey });
  await svc.update('openai', { action: 'save-key', key: clientKey }, 7);
  const cfg = id => svc.settings(id).providers.find(p => p.id === 'openai');
  assert.equal(cfg(8).keySource, 'shared');
  assert.equal(cfg(8).keySaved, false);
  assert.equal(cfg(7).keySource, 'client');
  assert.equal(cfg(7).keySaved, true);
  const savedJson = JSON.stringify(svc.settings(7));
  assert.ok(!savedJson.includes(clientKey));
  assert.ok(!savedJson.includes(sharedKey));
  const before = cfg(7).updatedAt;
  await assert.rejects(svc.update('openai', { action: 'save-key', key: rejectedKey }, 7), e => e.status === 400 && !e.message.includes(rejectedKey));
  assert.equal(cfg(7).updatedAt, before);
  assert.throws(() => svc.validated({ provider: 'openai', model: 'gpt-5.6-shared' }, 7), { status: 400 });
  assert.equal(await svc.complete({ ...selection, ...context, userId: 7 }), 'Reply.');
  assert.equal(calls.at(-1), 'Bearer ' + clientKey);
  assert.equal(await svc.complete({ ...selection, ...context, userId: 8 }), 'Reply.');
  assert.equal(calls.at(-1), 'Bearer ' + sharedKey);
  const path = join(directory, 'provider-settings.sqlite');
  for (const key of [sharedKey, clientKey, rejectedKey]) assert.equal(readFileSync(path).includes(key), false);
  assert.equal(statSync(master).mode & 0o777, 0o600);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const reopened = createAiProviderService(options);
  try { assert.equal(await reopened.complete({ ...selection, ...context, userId: 7 }), 'Reply.'); }
  finally { reopened.close(); }
  const db = new DatabaseSync(path);
  try {
    const copy = db.prepare("SELECT credential FROM providers WHERE provider='openai' AND scope=0").get().credential;
    assert.match(copy, /^v1\./);
    db.prepare("UPDATE providers SET credential=? WHERE provider='openai' AND scope=7").run(copy);
  } finally { db.close(); }
  const priorRequests = calls.length;
  await assert.rejects(svc.complete({ ...selection, ...context, userId: 7 }), { status: 503 });
  assert.equal(calls.length, priorRequests);
  await svc.update('openai', { action: 'remove-key' }, 7);
  assert.equal(cfg(7).keySource, 'shared');
  assert.equal(await svc.complete({ ...selection, ...context, userId: 7 }), 'Reply.');
  assert.equal(calls.at(-1), 'Bearer ' + sharedKey);
  await svc.update('openai', { action: 'remove-key' });
  assert.equal(cfg(7).configured, false);
  await assert.rejects(svc.complete({ ...selection, ...context, userId: 7 }), { status: 400 });
});

test('each transport uses its own text response, effort parameters and fixed endpoint', async t => {
  const calls = [];
  const { svc } = fixture(t, async (target, options) => {
    const req = options.body && JSON.parse(options.body);
    calls.push({ target, req, headers: options.headers });
    if (options.method === 'GET') {
      if (target.includes('x.ai')) return response({ models: [{ id: 'grok-4.7' }] });
      return response({ data: [{ id: target.includes('anthropic') ? 'claude-opus-5' : qwen }] });
    }
    if (target.endsWith('/messages')) return response({ content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text: 'Claude reply.' }] });
    if (target.endsWith('/responses')) return response({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Grok reply.' }] }] });
    return response({ choices: [{ message: { content: 'Local reply.', reasoning_content: 'internal' } }] });
  });
  await svc.update('local', { action: 'refresh' });
  assert.equal(await svc.complete({ provider: 'local', model: qwen, effort: 'low', ...context }), 'Local reply.');
  assert.equal(calls.at(-1).target, localUrl + '/chat/completions');
  assert.equal(calls.at(-1).req.max_tokens, 40960);
  assert.equal(calls.at(-1).req.temperature, 0.6);
  assert.equal(calls.at(-1).req.reasoning_effort, 'low');
  assert.equal(calls.at(-1).req.messages[0].role, 'system');
  await svc.update('xai', { action: 'save-key', key: newKey() });
  assert.equal(await svc.complete({ provider: 'xai', model: 'grok-4.7', effort: 'xhigh', ...context }), 'Grok reply.');
  assert.equal(calls.at(-1).target, 'https://api.x.ai/v1/responses');
  assert.equal(calls.at(-1).req.store, false);
  assert.deepEqual(calls.at(-1).req.reasoning, { effort: 'xhigh' });
  const key = newKey();
  await svc.update('anthropic', { action: 'save-key', key });
  assert.equal(await svc.complete({ provider: 'anthropic', model: 'claude-opus-5', effort: 'high', ...context }), 'Claude reply.');
  assert.equal(calls.at(-1).target, 'https://api.anthropic.com/v1/messages');
  assert.equal(calls.at(-1).headers['x-api-key'], key);
  assert.equal(calls.at(-1).req.system, context.system);
  assert.deepEqual(calls.at(-1).req.thinking, { type: 'adaptive' });
  assert.deepEqual(calls.at(-1).req.output_config, { effort: 'high' });
});

test('fine tunes, coding models and new aliases are discovered, and restricted Grok catalogs use the compatible endpoint', async t => {
  const calls = [];
  const { svc } = fixture(t, async (target, options) => {
    calls.push({ target, request: options.body && JSON.parse(options.body) });
    if (target.endsWith('/language-models')) return new Response(null, { status: 403 });
    if (target === 'https://api.x.ai/v1/models') return response({ data: [
      { id: 'grok-new', output_modalities: ['text'], supported_reasoning_efforts: ['LOW','XHIGH'] },
      { id: 'grok-special', output_modalities: ['video'] },
    ] });
    if (target.endsWith('/models')) return response({ data: [
      { id: 'ft:gpt-4.1-mini:example:accounting:123' }, { id: 'gpt-5-codex' },
      { id: 'future-text-alias', supported_endpoints: ['/v1/responses'] }, { id: 'future-music', output_modalities: ['audio'] },
    ] });
    return response({ choices: [{ message: { content: 'Customized reply.' } }] });
  });
  await svc.update('xai', { action: 'save-key', key: newKey() });
  assert.deepEqual(calls.map(c => c.target), ['https://api.x.ai/v1/language-models', 'https://api.x.ai/v1/models']);
  assert.deepEqual(svc.settings().providers.find(p => p.id === 'xai').models.map(m => [m.id, m.efforts]), [['grok-new', ['low','xhigh']]]);
  await svc.update('openai', { action: 'save-key', key: newKey() });
  const tuned = 'ft:gpt-4.1-mini:example:accounting:123';
  assert.deepEqual(svc.settings().providers.find(p => p.id === 'openai').models.map(m => m.id).sort(), [tuned,'future-text-alias','gpt-5-codex'].sort());
  assert.equal(await svc.complete({ provider: 'openai', model: tuned, ...context }), 'Customized reply.');
  assert.equal(calls.at(-1).target, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls.at(-1).request.model, tuned);
});

test('an earlier refresh cannot restore a removed provider key', async t => {
  let started, finish;
  const entered = new Promise(resolve => { started = resolve; });
  const waiting = new Promise(resolve => { finish = resolve; });
  let count = 0;
  const { svc } = fixture(t, async () => {
    if (++count === 2) { started(); await waiting; }
    return response({ data: [{ id: 'gpt-6.2-sol' }] });
  });
  await svc.update('openai', { action: 'save-key', key: newKey() });
  const refresh = svc.update('openai', { action: 'refresh' });
  await entered;
  await svc.update('openai', { action: 'remove-key' });
  finish();
  await assert.rejects(refresh, { status: 409 });
  assert.equal(svc.settings().providers.find(p => p.id === 'openai').configured, false);
});

test('only the accountant manages provider settings, and book backups exclude the credential database and key', async t => {
  const endpoint = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: qwen }] }));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const owner = await startServer({ env: { NEXGEN_LOCAL_AI_URL: 'http://127.0.0.1:' + endpoint.address().port + '/v1' } });
  t.after(() => owner.stop());
  const password = newKey();
  const who = await owner.post('/access/users', { username: 'provider-client', password, grants: [] });
  assert.equal(who.status, 200);
  const path = '/access/users/' + who.data.id + '/ai/providers';
  const key = newKey();
  const saved = await owner.post(path + '/local', { action: 'save-key', key });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.providers.find(p => p.id === 'local').keySource, 'client');
  assert.equal((await owner.call('/ai/providers')).data.providers.find(p => p.id === 'local').keySaved, false);
  const visitor = owner.session();
  assert.equal((await visitor.call(path)).status, 401);
  assert.equal((await visitor.login('provider-client',password)).status, 200);
  for (const url of ['/ai/providers', path]) {
    assert.equal((await visitor.call(url)).status, 403);
    assert.equal((await visitor.post(url + '/local', { action: 'remove-key' })).status, 403);
  }
  assert.equal((await owner.call('/access/users/999999/ai/providers')).status, 404);
  const zip = await owner.call('/backups/download');
  assert.equal(zip.status, 200);
  const archive = join(owner.data, 'provider-backup-check.zip');
  writeFileSync(archive, zip.data);
  const files = execFileSync('unzip', ['-Z1', archive], {encoding:'utf8'});
  assert.match(files, /cuadra\.db/);
  assert.doesNotMatch(files, /provider-settings|provider-master|access\.sqlite/);
  assert.equal(execFileSync('unzip', ['-p', archive, 'cuadra.db']).includes(key), false);
});

test('an online Ollama host with removed models cannot advertise stale catalog entries',async t=>{
  let models=[{name:'gemma4:latest',size:100},{name:'qwen3.8:27b',size:200}];
  const {directory,options}=fixture(t,async url=>response(url.endsWith('/api/tags')?{models}:{data:[]}));
  writeFileSync(join(directory,'ollama-connection.json'),JSON.stringify({baseUrl:localUrl}));
  const svc=createAiProviderService(options);
  t.after(()=>svc.close());
  const current=()=>svc.settings().providers.find(p=>p.id==='ollama');
  await svc.update('ollama',{action:'refresh'});
  assert.equal(current().models.length,2);
  models=[];
  await svc.checkLocalHosts();
  assert.deepEqual(current().models,[]);
  assert.equal(current().empty,true);
  assert.equal(svc.offline('ollama','qwen3.8:27b'),true);
  assert.equal(svc.offline('openai','gpt-6.2-sol'),false);
  await assert.rejects(svc.update('ollama',{action:'refresh'}),/online with no compatible/);
  models=[{name:'gemma4:latest',size:100}];
  await svc.update('ollama',{action:'refresh'});
  assert.deepEqual(current().models.map(m=>m.id),['gemma4:latest']);
});
