// Public HTTPS MCP, one isolated connection per discovery or approved tool call.
// The model never supplies the endpoint, credentials, session ID or HTTP headers.
import { isDeepStrictEqual } from 'node:util';
import { publicRequest, publicUrl } from './agent-network.js';

const VERSION = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const CLIENT = { name: 'nexgen-accounting', version: '1.0.0' };
const MAX_TOOLS = 20, MAX_RESULT = 12000;
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const validName = name => typeof name === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(name);
const badKey = key => ['__proto__', 'constructor', 'prototype'].includes(key) || /[\u0000-\u001f\u007f]/.test(key);
const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];

class ConnectorError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
function fail(message = 'The connector returned an invalid response.', status = 502) {
  throw new ConnectorError(message, status);
}

function safeTree(value, depth = 0) {
  if (depth > 16) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (!value || typeof value !== 'object') return ['string','number','boolean'].includes(typeof value) || value === null;
  return Object.entries(value).every(([key, child]) => !badKey(key) && safeTree(child, depth + 1));
}

// A bounded subset suitable for both model APIs. Skip tools that require references,
// custom request headers (potentially exposing client fields in logs) or callbacks.
function supportedSchema(schema, root = true) {
  if (!object(schema) || (root && schema.type !== 'object')) return false;
  if (['$ref', '$dynamicRef', 'x-mcp-header', 'allOf', 'oneOf', 'not', 'if', 'then', 'else', 'patternProperties'].some(k => k in schema)) return false;
  if ('type' in schema && ![schema.type].flat().every(t => TYPES.includes(t))) return false;
  if ('description' in schema && typeof schema.description !== 'string') return false;
  if ('properties' in schema && (!object(schema.properties) || !Object.values(schema.properties).every(s => supportedSchema(s, false)))) return false;
  if ('required' in schema && (!Array.isArray(schema.required) || !schema.required.every(k => typeof k === 'string' && !badKey(k)))) return false;
  if ('additionalProperties' in schema && typeof schema.additionalProperties !== 'boolean' && !supportedSchema(schema.additionalProperties, false)) return false;
  if ('enum' in schema && (!Array.isArray(schema.enum) || !schema.enum.length)) return false;
  if ('items' in schema && !supportedSchema(schema.items, false)) return false;
  if ('anyOf' in schema && (root || !Array.isArray(schema.anyOf) || !schema.anyOf.length || !schema.anyOf.every(s => supportedSchema(s, false)))) return false;
  return true;
}

function definition(tool) {
  if (!validName(tool?.name) || badKey(tool.name) || !safeTree(tool.inputSchema)) return null;
  const parameters = tool.inputSchema;
  if (!supportedSchema(parameters) || Buffer.byteLength(JSON.stringify(parameters)) > 8192) return null;
  const description = typeof tool.description === 'string' ? tool.description.slice(0, 600) : tool.name;
  return { name: tool.name, description, parameters };
}

// Accept a single JSON reply or the matching final event in a request-scoped SSE
// stream. Ignore progress, comments, keep-alives and unrelated messages.
function response({ text, headers }, id) {
  const mime = headers['content-type']?.split(';')[0].trim().toLowerCase();
  const frames = mime === 'text/event-stream'
    ? text.replace(/\r\n?/g, '\n').split('\n\n').map(event => event.split('\n')
      .filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n'))
    : mime === 'application/json' ? [text] : [];
  for (const data of frames) {
    if (!data.trim()) continue;
    const msg = JSON.parse(data);
    if (msg?.jsonrpc === '2.0' && msg.id === id && !('method' in msg)) return msg;
  }
  return null;
}

async function connect({ url, token = '', signal }, request, run) {
  let endpoint;
  try { endpoint = publicUrl(url); } catch { fail('Use a public HTTPS connector endpoint on port 443.', 400); }
  if (endpoint.search || endpoint.hash || endpoint.href.length > 2048) fail('Use an endpoint without a query string or fragment. Enter the bearer token separately.', 400);
  if (typeof token !== 'string' || !/^[\x21-\x7e]{0,4096}$/.test(token)) fail('Enter a valid bearer token.', 400);
  const deadline = AbortSignal.timeout(30000);
  const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
  let version = VERSION, session, seq = 0, attempted = false;
  const baseHeaders = () => ({
    Accept: 'application/json, text/event-stream',
    ...(token && { Authorization: 'Bearer ' + token }),
    ...(version && { 'MCP-Protocol-Version': version }),
    ...(session && { 'MCP-Session-Id': session }),
  });

  async function rpc(method, params = {}, probe = false) {
    const notify = method === 'notifications/initialized';
    const id = notify ? undefined : ++seq;
    const headers = { ...baseHeaders(), 'Content-Type': 'application/json' };
    if (version === VERSION) {
      headers['Mcp-Method'] = method;
      if (method === 'tools/call') headers['Mcp-Name'] = params.name;
      params._meta = {
        'io.modelcontextprotocol/protocolVersion': VERSION,
        'io.modelcontextprotocol/clientInfo': CLIENT,
        'io.modelcontextprotocol/clientCapabilities': {},
      };
    }
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    stop.throwIfAborted();
    if (method === 'tools/call') attempted = true;
    const reply = await request(endpoint.href, { method: 'POST', headers, body, signal: stop, maxBytes: 1000000, timeoutMs: 15000 });
    if ([401,403].includes(reply.status)) fail('The connector denied access. Check its bearer token and permissions.', 400);
    if (reply.status === 429) fail('The connector has reached a usage limit.', 429);
    if (reply.status >= 300 && reply.status < 400) fail('Enter the connector’s final HTTPS endpoint. Redirects are disabled.', 400);
    if (notify && reply.status === 202) return;
    let message;
    try { message = response(reply, id); } catch { /* Treat malformed replies as untrusted. */ }
    const code = message?.error?.code;
    // Version fallback is confined to discovery. Never repeat an action, even on disconnect.
    if (probe && ((reply.status === 400 && ![-32020,-32021,-32022].includes(code)) ||
      (reply.status === 200 && [-32600,-32601,-32002].includes(code)))) return null;
    if (reply.status !== 200 || message?.error || !object(message?.result)) fail();
    const result = message.result;
    if (result.resultType && result.resultType !== 'complete') fail('The connector requires an unsupported interactive step.');
    if (method === 'initialize') {
      if (!LEGACY.includes(result.protocolVersion) || !object(result.capabilities?.tools)) fail('This endpoint does not offer a supported MCP tools service.');
      version = result.protocolVersion;
      const sid = reply.headers['mcp-session-id'];
      if (sid !== undefined && (typeof sid !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(sid))) fail();
      session = sid;
    }
    // Block credential echoes before trimming schema descriptions or result content.
    const serialized = JSON.stringify(result);
    if ([token, session].some(secret => secret && serialized.includes(JSON.stringify(secret).slice(1,-1)))) fail();
    return result;
  }

  try {
    let page = await rpc('tools/list', {}, true);
    if (!page) {
      version = null;
      await rpc('initialize', { protocolVersion: LEGACY[0], capabilities: {}, clientInfo: CLIENT });
      await rpc('notifications/initialized');
      page = await rpc('tools/list');
    }
    const tools = [], seen = new Set();
    let bytes = 0;
    for (let n = 1; ; n++) {
      if (!Array.isArray(page.tools)) fail();
      for (const raw of page.tools) {
        const tool = definition(raw);
        if (!tool) continue;
        if (seen.has(tool.name)) fail('The connector returned duplicate tool names.');
        seen.add(tool.name);
        bytes += Buffer.byteLength(JSON.stringify(tool)) + 1;
        if (bytes > 32767) break;
        tools.push(tool);
        if (tools.length === MAX_TOOLS) break;
      }
      if (!page.nextCursor || n === 4 || tools.length === MAX_TOOLS || bytes > 32767) break;
      if (typeof page.nextCursor !== 'string' || page.nextCursor.length > 4096) fail();
      page = await rpc('tools/list', { cursor: page.nextCursor });
    }
    if (!tools.length) fail('No compatible tools were found. Check the endpoint and permissions.', 400);
    return await run(tools, rpc);
  } catch (error) {
    if (attempted) fail('The connector did not confirm the action. Check the connected service before trying again.');
    if (error instanceof ConnectorError) throw error;
    fail(stop.aborted ? 'The connector request stopped.' : 'Could not read the connector. Check the public HTTPS endpoint.');
  } finally {
    if (session && !stop.aborted) {
      try {
        await request(endpoint.href, { method: 'DELETE', headers: baseHeaders(), timeoutMs: 2000, maxBytes: 4096, signal: stop });
      } catch { /* Session cleanup cannot change the outcome of an action. */ }
    }
  }
}

export function discoverTools(config, request = publicRequest) {
  return connect(config, request, tools => tools);
}

export async function callTool(config, name, args, request = publicRequest) {
  if (!validName(name) || !object(args) || !safeTree(args) || Buffer.byteLength(JSON.stringify(args)) > 16384) {
    fail('Invalid connector action or arguments.', 400);
  }
  return connect(config, request, async (tools, rpc) => {
    const tool = tools.find(t => t.name === name);
    if (!tool || (config.expectedTool && !isDeepStrictEqual(tool, config.expectedTool))) {
      fail('This tool changed or is unavailable. Refresh the connector and review a new request.', 409);
    }
    config.recheck?.();
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) fail();
    let content = (result.content ?? []).filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
    if (!content && 'structuredContent' in result) content = JSON.stringify(result.structuredContent);
    if (!content) return 'The connector returned no readable content. Verify the outcome in the connected service.';
    return content.length > MAX_RESULT ? content.slice(0, MAX_RESULT - 12) + '\n[truncated]' : content;
  });
}
