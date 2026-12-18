import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverTools, callTool } from '../server/agent-mcp.js';

// No external traffic. The fixture replaces only the pinned HTTPS transport.
const config = { url: 'https://example.test/mcp', token: 'synthetic-credential' };
const tool = {
  name: 'forms.preview', description: 'Preview a draft',
  inputSchema: { type: 'object', properties: { state: { type: 'string' } }, required: ['state'] },
};
const expectedTool = { name: tool.name, description: tool.description, parameters: tool.inputSchema };
const args = { state: 'FL' };
function json(id, result, headers = {}) {
  return { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    text: JSON.stringify({ jsonrpc: '2.0', id, result }) };
}
const list = id => json(id, { tools: [tool] });
function fixture(handler) {
  const calls = [];
  const request = async (url, opts) => {
    const msg = opts.body ? JSON.parse(opts.body) : {};
    calls.push({ url, ...opts, msg });
    return handler(msg, calls.length);
  };
  return { calls, request };
}

test('MCP discovery uses stateless metadata and reads paginated JSON and SSE replies', async () => {
  const { request, calls } = fixture(({ id, params }) => {
    if (!params.cursor) return json(id, { resultType: 'complete', tools: [], nextCursor: 'page-two' });
    return { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' }, text: [
      ': comment', '', 'data:', '', 'data: {"jsonrpc":"2.0","method":"notifications/progress"}', '',
      'data: {"jsonrpc":"2.0","id":99,"result":{"tools":[]}}', '',
      'event: message', 'data: {"jsonrpc":"2.0",', 'data: "id":' + id + ',"result":{"tools":[' + JSON.stringify(tool) + ']}}', '',
    ].join('\r\n') };
  });
  assert.deepEqual(await discoverTools(config, request), [expectedTool]);
  assert.equal(calls.length, 2);
  for (const { url, headers, method, msg, body } of calls) {
    assert.equal(url, config.url);
    assert.equal(method, 'POST');
    assert.equal(msg.method, 'tools/list');
    assert.equal(headers['Mcp-Method'], msg.method);
    assert.equal(headers['MCP-Protocol-Version'], '2026-07-28');
    assert.equal(headers['MCP-Protocol-Version'], msg.params._meta['io.modelcontextprotocol/protocolVersion']);
    assert.deepEqual(msg.params._meta['io.modelcontextprotocol/clientCapabilities'], {});
    assert.equal(headers.Authorization, 'Bearer ' + config.token);
    assert.equal(headers.Accept, 'application/json, text/event-stream');
    assert.ok(!body.includes(config.token));
  }
  assert.equal(calls[1].msg.params.cursor, 'page-two');
});

test('MCP calls rediscover and recheck permission before a single approved action', async () => {
  const { request, calls } = fixture(({ method, id }) => method === 'tools/list' ? list(id)
    : json(id, { resultType: 'complete', content: [{ type: 'image', data: 'ignore' }, { type: 'text', text: 'Draft ready' }] }));
  let checkedAt;
  const cfg = { ...config, expectedTool, recheck() { checkedAt = calls.length; } };
  assert.equal(await callTool(cfg, tool.name, args, request), 'Draft ready');
  assert.equal(checkedAt, 1);
  assert.deepEqual(calls.map(c => c.msg.method), ['tools/list','tools/call']);
  const { headers, msg } = calls.at(-1);
  assert.equal(headers['Mcp-Method'], 'tools/call');
  assert.equal(headers['Mcp-Name'], tool.name);
  assert.equal(msg.params.name, tool.name);
  assert.deepEqual(msg.params.arguments, args);
});

test('MCP legacy protocol negotiates a fresh isolated session and closes it after each operation', async () => {
  const { request, calls } = fixture(({ method, id }, n) => {
    if (id === 1) return { status: 400, headers: {}, text: 'Missing session' };
    if (method === 'initialize') return json(id, { protocolVersion: '2025-06-18', capabilities: { tools: {} } }, { 'mcp-session-id': 'session-' + n });
    if (method === 'notifications/initialized') return { status: 202, headers: {}, text: '' };
    if (method === 'tools/list') return list(id);
    if (method === 'tools/call') return json(id, { structuredContent: { draft: true } });
    return { status: 204, headers: {}, text: '' };
  });
  const cfg = { url: config.url };
  await discoverTools(cfg, request);
  assert.equal(await callTool(cfg, tool.name, args, request), '{"draft":true}');
  assert.deepEqual(calls.map(c => c.msg.method || c.method), [
    'tools/list','initialize','notifications/initialized','tools/list','DELETE',
    'tools/list','initialize','notifications/initialized','tools/list','tools/call','DELETE',
  ]);
  assert.ok(calls.every(c => !c.headers.Authorization));
  for (const offset of [0,5]) {
    const init = calls[offset + 1];
    assert.equal(init.headers['MCP-Session-Id'], undefined);
    assert.equal(init.headers['MCP-Protocol-Version'], undefined);
    assert.equal(init.msg.params.protocolVersion, '2025-11-25');
    assert.equal(calls[offset + 2].msg.id, undefined);
    for (const c of calls.slice(offset + 2, offset === 0 ? 5 : 11)) {
      assert.equal(c.headers['MCP-Session-Id'], 'session-' + (offset + 2));
      assert.equal(c.headers['MCP-Protocol-Version'], '2025-06-18');
      assert.equal(c.msg.params?._meta, undefined);
    }
  }
});

test('MCP excludes unsafe names and schema shapes, caps definitions and bounds results', async () => {
  const invalid = [
    { ...tool, name: 'foo\nbar' }, { ...tool, name: '__proto__' },
    ...[null, [], { type: 'array' }, { type: 'object', properties: [] }, { type: 'object', required: [1] },
      { type: 'object', properties: { q: { type: 'string', 'x-mcp-header': 'Query' } } },
      { type: 'object', properties: { q: { $ref: 'https://example.test/schemas' } } },
      { type: 'object', properties: JSON.parse('{"__proto__":{}}') },
      { type: 'object', title: 'x'.repeat(8200) },
    ].map((inputSchema, i) => ({ name: 'invalid_' + i, inputSchema })),
  ];
  const { request } = fixture(({ method, id }) => method === 'tools/list' ? json(id, {
    tools: [...invalid, tool, ...Array.from({ length: 30 }, (_, i) => ({ ...tool, name: 'read' + i }))],
  }) : json(id, { content: [{ type: 'text', text: 'x'.repeat(24000) }] }));
  const tools = await discoverTools(config, request);
  assert.equal(tools.length, 20);
  assert.deepEqual(tools[0], expectedTool);
  const result = await callTool(config, tool.name, args, request);
  assert.equal(result.length, 12000);
  assert.ok(result.endsWith('[truncated]'));
});

test('MCP never sends arguments if a tool disappeared, changed, or access was revoked', async () => {
  const { request, calls } = fixture(({ id }) => list(id));
  await assert.rejects(callTool(config, 'missing', args, request), { status: 409 });
  const expected = { ...expectedTool, description: 'Something else' };
  await assert.rejects(callTool({ ...config, expectedTool: expected }, tool.name, args, request), { status: 409 });
  await assert.rejects(callTool({ ...config, recheck() { throw new Error('revoked'); } }, tool.name, args, request));
  assert.ok(calls.length === 3 && calls.every(c => c.msg.method === 'tools/list' && !c.body.includes('FL')));
});

test('MCP blocks invalid destinations, token injection, unsafe arguments and cancelled connections before I/O', async () => {
  const { request, calls } = fixture(() => {});
  for (const url of ['http://example.test', 'https://localhost', 'https://127.0.0.1', 'https://a:b@example.test',
    'https://example.test:8800', 'https://example.test/?key=hidden', 'https://example.test/#fragment']) {
    await assert.rejects(discoverTools({ url }, request), { status: 400 });
  }
  await assert.rejects(discoverTools({ ...config, token: 'bad\r\na:b' }, request), { status: 400 });
  for (const bad of [[], null, { text: 'x'.repeat(20000) }, JSON.parse('{"__proto__":{}}')]) {
    await assert.rejects(callTool(config, tool.name, bad, request), { status: 400 });
  }
  await assert.rejects(discoverTools({ ...config, signal: AbortSignal.abort() }, request));
  assert.equal(calls.length, 0);
});

test('MCP fails closed on redirects, credential echoes, mismatched replies and connector errors without retrying actions', async () => {
  const secret = config.token;
  const safeError = e => !e.message.includes(secret) && !e.message.includes(config.url) && !!e.status;
  for (const reply of [
    { status: 302, headers: { location: 'https://elsewhere.test' }, text: '' },
    { status: 401, headers: {}, text: secret },
    json(1, { tools: [{ ...tool, description: secret }] }),
    list(99),
    { status: 200, headers: { 'content-type': 'application/json' }, text: secret },
  ]) {
    const { request, calls } = fixture(() => reply);
    await assert.rejects(discoverTools(config, request), safeError);
    assert.equal(calls.length, 1);
  }
  for (const reply of [
    () => { throw new Error(secret + ' ' + config.url); },
    id => json(id, { content: [{ type: 'text', text: secret }] }),
    id => json(id, { isError: true, content: [{ type: 'text', text: 'failure' }] }),
    id => json(id, { resultType: 'input_required', inputRequests: {} }),
    () => ({ status: 400, headers: {}, text: 'restart' }),
  ]) {
    const { request, calls } = fixture(({ id, method }) => method === 'tools/list' ? list(id) : reply(id));
    await assert.rejects(callTool(config, tool.name, args, request), e => safeError(e) && /did not confirm/.test(e.message));
    assert.deepEqual(calls.map(c => c.msg.method), ['tools/list','tools/call']);
  }
});
