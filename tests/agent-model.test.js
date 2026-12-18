// Synthetic model replies only. No account, API key, network or business data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAiProviderService } from '../server/ai-providers.js';
import { agentStep } from '../server/agent-model.js';

const tool = { name: 'read_totals', description: 'Read a report', input_schema: {
  type: 'object', properties: { year: { type: 'integer' } }, required: ['year'],
} };
const context = { model: 'fixture', system: 'Help with a report.', tools: [tool], effort: 'low',
  messages: [{ role: 'user', content: 'How did we do?' }] };
const result = id => ({ role: 'tool', id, content: '{"income":73}' });
const reply = (text, annotations = []) => ({ type: 'message', role: 'assistant',
  content: [{ type: 'output_text', text, annotations }] });
const fn = { type: 'function_call', call_id: 'call_1', name: tool.name, arguments: '{"year":2026}' };
const citation = { url: 'https://example.org/report', title: 'Example report' };
const privateText = 'internal-only';
const local = { maxTokens: 4096, temperature: 0.4 };
const completion = (message, finish_reason = 'stop') => ({
  choices: [{ message: { role: 'assistant', reasoning_content: privateText, ...message }, finish_reason }],
  usage: { prompt_tokens: 120, completion_tokens: 10 },
});

test('local uses the configured endpoint format, strips thinking and round-trips tool IDs', async () => {
  const options = { ...context, provider: 'local', local };
  const step = await agentStep({ ...options, request: async (path, data) => {
    assert.equal(path, '/chat/completions');
    assert.equal(data.temperature, local.temperature);
    assert.equal(data.max_tokens, local.maxTokens);
    assert.equal(data.reasoning_effort, 'low');
    assert.deepEqual(data.messages, [{ role: 'system', content: context.system }, ...context.messages]);
    assert.deepEqual(data.tools, [{ type: 'function', function: {
      name: tool.name, description: tool.description, parameters: tool.input_schema,
    } }]);
    return completion({ content: '<think>' + privateText + '</think>Checking.',
      tool_calls: [{ id: 'untrusted', type: 'function', function: { name: fn.name, arguments: fn.arguments } }] }, 'tool_calls');
  } });
  const id = step.calls[0].id;
  assert.notEqual(id, 'untrusted');
  assert.deepEqual(step.calls, [{ id, name: fn.name, input: { year: 2026 } }]);
  assert.equal(step.text, 'Checking.');
  assert.deepEqual(step.usage, { inputTokens: 120, outputTokens: 10, searches: 0 });
  assert.ok(!JSON.stringify(step).includes(privateText));
  const next = await agentStep({ ...options, messages: [...step.messages, result(id)], request: async (path, data) => {
    assert.equal(data.messages.at(-2).tool_calls[0].id, id);
    assert.deepEqual(data.messages.at(-1), { role: 'tool', tool_call_id: id, content: result(id).content });
    assert.ok(!JSON.stringify(data).includes(privateText));
    return completion({ content: 'Income was $73.' });
  } });
  assert.equal(next.text, 'Income was $73.');
  assert.deepEqual(next.calls, []);
  assert.ok(!JSON.stringify(next).includes(privateText));
});

for (const provider of ['openai', 'xai']) {
  test(provider + ' stateless Responses replays all items and links to HTTPS citations', async () => {
    const signal = AbortSignal.timeout(5000);
    const options = { ...context, provider, signal };
    const output = [{ type: 'reasoning', encrypted_content: privateText }, fn];
    const step = await agentStep({ ...options, request: async (path, data, passedSignal) => {
      assert.equal(path, '/responses');
      assert.equal(data.store, false);
      assert.deepEqual(data.include, provider === 'openai' ? ['reasoning.encrypted_content'] : undefined);
      assert.equal(passedSignal, signal);
      assert.deepEqual(data.input, [{ role: 'system', content: context.system }, ...context.messages]);
      assert.deepEqual(data.tools, [{ type: 'function', name: tool.name, description: tool.description,
        parameters: tool.input_schema, strict: false }]);
      assert.deepEqual(data.reasoning, { effort: 'low' });
      return { status: 'completed', output };
    } });
    assert.deepEqual(step.calls, [{ id: fn.call_id, name: fn.name, input: { year: 2026 } }]);
    assert.equal(step.text, '');
    const prefix = '💡 Income was $73.';
    const marker = '[[1]](' + citation.url + ')';
    const text = prefix + marker;
    const next = await agentStep({ ...options, messages: [...step.messages, result(fn.call_id)], web: true,
      request: async (path, data) => {
        assert.deepEqual(data.input, [{ role: 'system', content: context.system }, ...context.messages, ...output,
          { type: 'function_call_output', call_id: fn.call_id, output: result(fn.call_id).content }]);
        assert.deepEqual(data.tools.at(-1), { type: 'web_search' });
        return { status: 'completed', usage: { input_tokens: 240, output_tokens: 45 },
          output: [{ type: 'web_search_call', status: 'completed' }, reply(text, [
            { type: 'url_citation', ...citation, start_index: [...prefix].length, end_index: [...text].length },
            { type: 'url_citation', ...citation }, { type: 'url_citation', url: 'javascript:alert(1)' },
            { type: 'url_citation', url: 'https://user:password@example.org/' },
          ])] };
      } });
    assert.deepEqual(next.sources, [citation]);
    assert.equal(next.text, prefix + ' [example.org](' + citation.url + ')');
    assert.deepEqual(next.usage, { inputTokens: 240, outputTokens: 45, searches: 1 });
  });
}

test('Claude preserves server-side search pauses, batches tool results, and returns only cited links', async () => {
  const options = { ...context, provider: 'anthropic', web: true, details: { adaptive: true, maxOutputTokens: 8000 } };
  const search = [
    { type: 'thinking', thinking: privateText },
    { type: 'server_tool_use', name: 'web_search', id: 'svr_1', input: { query: 'example' } },
    { type: 'web_search_tool_result', tool_use_id: 'svr_1', content: [{ ...citation, encrypted_content: privateText }] },
  ];
  const paused = await agentStep({ ...options, request: async (path, data) => {
    assert.equal(path, '/messages');
    assert.equal(data.system, context.system);
    assert.equal(data.max_tokens, 8000);
    assert.deepEqual(data.output_config, { effort: 'low' });
    assert.deepEqual(data.thinking, { type: 'adaptive' });
    assert.deepEqual(data.tools, [tool, { type: 'web_search_20250305', name: 'web_search', max_uses: 4 }]);
    return { stop_reason: 'pause_turn', content: search, usage: { input_tokens: 101, output_tokens: 5,
      cache_read_input_tokens: 10, server_tool_use: { web_search_requests: 1 } } };
  } });
  assert.equal(paused.paused, true);
  assert.equal(paused.text, '');
  assert.deepEqual(paused.calls, []);
  assert.deepEqual(paused.sources, []);
  assert.deepEqual(paused.usage, { inputTokens: 111, outputTokens: 5, searches: 1 });
  const ids = ['tool_1', 'tool_2'];
  const step = await agentStep({ ...options, messages: paused.messages, request: async (path, data) => {
    assert.deepEqual(data.messages.at(-1), { role: 'assistant', content: search });
    return { stop_reason: 'tool_use', content: ids.map((id, i) => ({
      type: 'tool_use', id, name: tool.name, input: { year: 2025 + i },
    })) };
  } });
  assert.deepEqual(step.calls.map(c => c.id), ids);
  const next = await agentStep({ ...options, messages: [...step.messages, ...ids.map(result)], request: async (path, data) => {
    assert.deepEqual(data.messages.at(-1), { role: 'user', content: ids.map(id => ({
      type: 'tool_result', tool_use_id: id, content: result(id).content,
    })) });
    return { stop_reason: 'end_turn', content: [
      { type: 'text', text: 'See report.', citations: [{ type: 'web_search_result_location', ...citation }] },
      { type: 'text', text: ' Income was $73.' },
    ] };
  } });
  assert.deepEqual(next.sources, [citation]);
  assert.equal(next.text, 'See report. [example.org](' + citation.url + ') Income was $73.');
  assert.equal(next.paused, false);
});

test('malformed, unknown, duplicate, or truncated calls never reach the executor', async () => {
  const call = { type: 'function', function: { name: fn.name, arguments: fn.arguments } };
  for (const [provider, response] of [
    ['openai', { output: [{ ...fn, arguments: privateText }] }],
    ['openai', { output: [{ ...fn, arguments: '[]' }] }],
    ['openai', { output: [fn, fn] }],
    ['xai', { output: [{ ...fn, name: 'unknown' }] }],
    ['xai', { status: 'incomplete', output: [fn] }],
    ['openai', { output: [{ ...fn, status: 'incomplete' }] }],
    ['anthropic', { stop_reason: 'max_tokens', content: [{ type: 'tool_use', name: tool.name, id: 'id', input: {} }] }],
    ['anthropic', { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: tool.name, id: 'id', input: [] }] }],
    ['local', completion({ tool_calls: [call] }, 'length')],
    ['local', completion({ tool_calls: [{ type: 'function', function: { name: fn.name, arguments: privateText } }] }, 'tool_calls')],
  ]) {
    await assert.rejects(agentStep({ ...context, provider, local, request: async () => response }),
      e => e.status === 502 && !e.message.includes(privateText));
  }
});

test('standalone web searches cannot pass off uncited text as search results', async () => {
  const options = { ...context, tools: [], web: true };
  await assert.rejects(agentStep({ ...options, provider: 'local' }), { status: 400 });
  await assert.rejects(agentStep({ ...options, provider: 'openai', request: async (path, data) => {
    assert.equal(data.tool_choice, 'required');
    assert.deepEqual(data.tools, [{ type: 'web_search' }]);
    return { output: [reply('Unverified')] };
  } }), /no verifiable sources/);
  await assert.rejects(agentStep({ ...options, provider: 'anthropic', request: async () => ({
    stop_reason: 'end_turn', content: [{ type: 'text', text: 'Unverified' }],
  }) }), /no verifiable sources/);
});

test('cancellation after dispatch discards late tool calls', async () => {
  const controller = new AbortController();
  await assert.rejects(agentStep({ ...context, provider: 'openai', signal: controller.signal, request: async () => {
    controller.abort();
    return { output: [fn] };
  } }), { name: 'AbortError' });
});

test('provider integration scopes the selected key and suppresses both upstream errors and key echoes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-model-test-'));
  const shared = 'test-key-shared', client = 'test-key-client';
  const auth = [];
  const replies = [Response.json({ output: [reply('Done.')] }), Response.json({ output: [reply(client)] }),
    new Response(privateText + shared, { status: 401 })];
  const service = createAiProviderService({ directory, env: {}, transport: async (url, init) => {
    if (url === 'https://api.openai.com/v1/models') return Response.json({ data: [{ id: context.model }] });
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(init.redirect, 'error');
    assert.equal(JSON.parse(init.body).store, false);
    auth.push(init.headers.Authorization);
    return replies.shift();
  } });
  t.after(() => { service.close(); rmSync(directory, { recursive: true, force: true }); });
  await service.update('openai', { action: 'save-key', key: shared });
  await service.update('openai', { action: 'save-key', key: client }, 7);
  const ask = userId => service.agent({ ...context, provider: 'openai', effort: null, userId });
  assert.equal((await ask(7)).text, 'Done.');
  await assert.rejects(ask(7), e => e.status === 502 && !e.message.includes(client));
  await assert.rejects(ask(8), e => e.status === 400 && !e.message.includes(shared) && !e.message.includes(privateText));
  assert.deepEqual(auth, [client, client, shared].map(key => 'Bearer ' + key));
});
