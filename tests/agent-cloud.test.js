// The temporary server's fetch never falls through to the network. Script both
// providers' entire turn and check what the application actually sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from './helpers.js';

const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const query = 'Official state registration directory';
const source = { title: 'Public directory', url: 'https://example.org/registry' };
const message = 'For Private Harbor, look up my accounts and research registration.';
const finalText = 'Directory found. [example.org](' + source.url + ')';
const account = 'Private operating account';
const openaiMessage = (text, annotations = []) => ({ type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text, annotations }] });
const responses = output => ({ status: 'completed', output });
const claude = (stop_reason, content) => ({ stop_reason, content });

function script(openai) {
  const call = (id, name, input) => openai
    ? responses([{ type: 'reasoning', encrypted_content: 'opaque-' + id },
      { type: 'function_call', call_id: id, name, arguments: JSON.stringify(input) }])
    : claude('tool_use', [{ type: 'thinking', thinking: 'opaque-' + id, signature: 'private-signature' },
      { type: 'tool_use', id, name, input }]);
  return [
    call('read', 'list_accounts', {}),
    call('lookup', 'search_web', { query }),
    ...(openai ? [
      responses([{ type: 'web_search_call', status: 'completed' }, openaiMessage('Found.[1]', [
        { type: 'url_citation', start_index: 6, end_index: 9, ...source },
      ])]),
      responses([openaiMessage(finalText)]),
    ] : [
      claude('pause_turn', [
        { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query } },
        { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [
          { type: 'web_search_result', encrypted_content: 'opaque-search', ...source },
        ] },
      ]),
      claude('end_turn', [{ type: 'text', text: 'Found.', citations: [
        { type: 'web_search_result_location', ...source },
      ] }]),
      claude('end_turn', [{ type: 'text', text: finalText }]),
    ]),
  ];
}

async function fixture(t, provider, model, key, replies) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-cloud-'));
  const mock = join(directory, 'mock.mjs');
  const log = join(directory, 'requests.jsonl');
  const openai = provider === 'openai';
  const base = openai ? 'https://api.openai.com/v1' : 'https://api.anthropic.com/v1';
  const config = { key, model, replies, log, models: base + (openai ? '/models' : '/models?limit=1000'),
    completion: base + (openai ? '/responses' : '/messages') };
  let app;
  t.after(async () => {
    await app?.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(mock, `
    import { appendFileSync } from 'node:fs';
    const { key, model, replies, log, models, completion } = ${JSON.stringify(config)};
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init.headers);
      const valid = ${openai} ? headers.get('authorization') === 'Bearer ' + key :
        headers.get('x-api-key') === key && !!headers.get('anthropic-version');
      if (!valid || init.redirect !== 'error') return new Response(null, {status:401});
      if (url === models && init.method === 'GET') return Response.json({data:[{id:model}]});
      if (url !== completion || init.method !== 'POST' || !replies.length) throw new Error('Unexpected fetch');
      appendFileSync(log, init.body + '\\n');
      return Response.json(replies.shift());
    };
  `);
  app = await startServer({ env: { NODE_OPTIONS: '--import=' + pathToFileURL(mock).href } });
  return { app, requests: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

for (const provider of ['openai', 'anthropic']) {
  test(provider + ' runs an isolated approved search, retains source links and resumes the original tool thread', async t => {
    const openai = provider === 'openai';
    const model = openai ? 'gpt-5.4' : 'claude-sonnet-4-6';
    const key = 'synthetic-' + randomUUID();
    const replies = script(openai);
    const { app, requests } = await fixture(t, provider, model, key, replies);
    const cfg = ok(await app.post('/ai/providers/' + provider, { action: 'save-key', key }));
    assert.ok(!JSON.stringify(cfg).includes(key));
    const saved = cfg.providers.find(p => p.id === provider);
    assert.ok(saved.keySaved);
    assert.equal(saved.models[0].id, model);
    const bid = ok(await app.post('/businesses', { name: 'Private Harbor' })).id;
    const path = '/b/' + bid + '/agents';
    ok(await app.post('/b/' + bid + '/accounts', { name: account, type: 'checking' }));
    ok(await app.post(path + '/model', { provider, model }));
    const { thread } = ok(await app.post(path + '/send', {
      agent: 'books', provider, model, message, books: true, requestId: randomUUID(),
    }));
    const poll = async () => {
      for (let i = 0; i < 150; i++) {
        const state = ok(await app.call(path + '?thread=' + thread));
        if (!state.job || state.job.review) return state;
        await delay(20);
      }
      assert.fail('Agent did not finish or ask for review');
    };
    const waiting = await poll();
    assert.ok(waiting.job?.review, JSON.stringify(waiting.turns));
    const review = waiting.job.review;
    assert.equal(review.destination, provider);
    assert.deepEqual(review.details, { query });
    assert.equal(requests().length, 2);
    ok(await app.post(path + '/decision', {
      thread, id: review.id, allow: true, details: { query: 'Injected replacement query' },
    }));
    const done = await poll();
    assert.equal(done.job, null);
    assert.equal(done.turns[0].error, null);
    assert.equal(done.turns[0].answer, finalText);
    assert.deepEqual(done.turns[0].sources, [source]);
    assert.doesNotMatch(JSON.stringify(done), /opaque-|private-signature|synthetic-/);
    const calls = requests();
    assert.equal(calls.length, replies.length);
    assert.ok(calls.every(c => c.model === model && (!openai || c.store === false)));
    const history = call => openai ? call.input.filter(m => m.role !== 'system') : call.messages;
    const result = (call, id) => {
      const last = history(call).at(-1);
      const item = openai ? last : last.content[0];
      assert.equal(openai ? item.call_id : item.tool_use_id, id);
      return JSON.parse(openai ? item.output : item.content);
    };
    assert.equal(result(calls[1], 'read')[0].name, account);
    const search = calls[2];
    assert.deepEqual(history(search), [{ role: 'user', content: query }]);
    assert.equal(search.tools.length, 1);
    assert.match(search.tools[0].type, /^web_search/);
    assert.doesNotMatch(JSON.stringify(calls.slice(2, -1)), /Private|opaque-read|opaque-lookup|Injected|list_accounts/);
    if (!openai) assert.deepEqual(calls[3].messages.at(-1), { role: 'assistant', content: replies[2].content });
    const resumed = calls.at(-1);
    assert.deepEqual(history(resumed)[0], { role: 'user', content: message });
    assert.match(JSON.stringify(resumed), /opaque-read/);
    assert.match(JSON.stringify(resumed), /opaque-lookup/);
    assert.ok(!resumed.tools.some(t => /^web_search/.test(t.type)));
    assert.deepEqual(result(resumed, 'lookup'), { text: 'Found. [example.org](' + source.url + ')', sources: [source] });
  });
}
