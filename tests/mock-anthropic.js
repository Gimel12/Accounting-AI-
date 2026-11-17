// A stand-in for the Claude API, so the assistant can be tested without a key, without the
// internet and without sending anything anywhere. It speaks the same streaming protocol as
// POST /v1/messages and records every request it receives.
//
//   const claude = await startMockClaude();
//   claude.script({ text: 'Hello' });                                   // one scripted reply
//   claude.script({ tools: [{ name: 'get_overview', input: {} }] }, { text: 'Done' });
//   claude.script((body) => ({ text: `You sent ${body.messages.length} messages` }));
//   claude.script({ error: [429, 'rate_limit_error', 'slow down', { 'retry-after': '1' }] });  // an HTTP error
//   claude.script({ text: 'Half an ans', breaks: ['overloaded_error', 'Overloaded'] });         // fails mid-reply
//   claude.requests                                                     // what the app sent
import { createServer } from 'node:http';

export const GOOD_KEY = 'sk-ant-test-0123456789abcdefghij';
export const BAD_KEY = 'sk-ant-test-rejected-0123456789';

export async function startMockClaude() {
  const queue = []; const requests = []; let serial = 0;
  const state = { countTokensError: null };

  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://mock');
    const key = (req.headers.authorization || '').replace(/^Bearer /, '') || req.headers['x-api-key'];
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'request-id': `req_${++serial}` }); res.end(JSON.stringify(value)); };
    const fail = (status, type, message) => json(status, { type: 'error', error: { type, message } });
    requests.push({ path: url.pathname, beta: req.headers['anthropic-beta'] || '', key, body });

    if (key !== GOOD_KEY) return fail(401, 'authentication_error', 'invalid x-api-key');
    if (url.pathname === '/v1/messages/count_tokens') return state.countTokensError ? fail(...state.countTokensError) : json(200, { input_tokens: 4321 });
    if (url.pathname !== '/v1/messages') return fail(404, 'not_found_error', 'not found');

    let next = queue.shift();
    if (typeof next === 'function') next = next(body, requests.length);
    if (!next) return fail(400, 'invalid_request_error', 'The test did not script a reply for this request.');
    if (next.error) { const [status, type, message, headers = {}] = next.error; res.writeHead(status, { 'Content-Type': 'application/json', 'request-id': `req_${++serial}`, ...headers }); return res.end(JSON.stringify({ type: 'error', error: { type, message } })); }
    if (next.hang) return undefined; // never answers: for testing Stop

    const id = `msg_${++serial}`;
    const blocks = [];
    if (next.thinking) blocks.push({ start: { type: 'thinking', thinking: '', signature: '' }, deltas: [{ type: 'thinking_delta', thinking: next.thinking }, { type: 'signature_delta', signature: `sig-${id}` }] });
    if (next.text) blocks.push({ start: { type: 'text', text: '' }, deltas: (next.text.match(/[\s\S]{1,12}/g) || []).map((t) => ({ type: 'text_delta', text: t })) });
    for (const [k, t] of (next.tools || []).entries()) {
      const raw = t.raw ?? JSON.stringify(t.input ?? {});
      blocks.push({ start: { type: 'tool_use', id: t.id || `toolu_${id}_${k}`, name: t.name, input: {} }, deltas: (raw.match(/[\s\S]{1,20}/g) || []).map((p) => ({ type: 'input_json_delta', partial_json: p })) });
    }
    for (const extra of next.blocks || []) blocks.push({ start: extra, deltas: [] });
    const stop = next.stop_reason || (next.tools?.length ? 'tool_use' : 'end_turn');

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'request-id': `req_${serial}` });
    const send = (data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: next.input_tokens ?? 1000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
    for (const [index, b] of blocks.entries()) {
      // An error in the middle of a reply arrives as an event on the open stream, with no HTTP status.
      if (next.breaks && index === blocks.length - 1) { res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: next.breaks[0], message: next.breaks[1] } })}\n\n`); return res.end(); }
      send({ type: 'content_block_start', index, content_block: b.start });
      for (const delta of b.deltas) { send({ type: 'content_block_delta', index, delta }); if (next.slow) await new Promise((r) => setTimeout(r, next.slow)); }
      send({ type: 'content_block_stop', index });
    }
    send({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, ...(next.stop_details ? { stop_details: next.stop_details } : {}) }, usage: { output_tokens: 40 } });
    send({ type: 'message_stop' });
    res.end();
    return undefined;
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    /** Requests that asked for a reply (not the key checks). */
    get asked() { return requests.filter((r) => r.path === '/v1/messages'); },
    script: (...replies) => { queue.push(...replies); },
    pending: () => queue.length,
    failCountTokens: (...error) => { state.countTokensError = error.length ? error : null; },
    stop: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
