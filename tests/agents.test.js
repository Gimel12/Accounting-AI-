// End-to-end agent tests. Temporary books, password-protected sessions, a loopback
// model and no outbound calls. External actions are only proposed, never executed.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from './helpers.js';

let app, provider, first, second, restricted, unrelated, peer;
const selection = { provider: 'local', model: 'qwen3.8-27b-demo' };
const requests = [];
const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const path = bid => '/b/' + bid + '/agents';
const grant = business_id => ({ business_id, permissions: ['use_agents'] });
const send = (extra = {}) => ({ ...selection, agent: 'books', message: 'What is in my books?',
  books: true, requestId: randomUUID(), ...extra });
const chat = (client, thread, bid = first) => client.call(path(bid) + (thread ? '?thread=' + thread : ''));
const reply = content => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
const tool = (name, input) => ({ choices: [{ finish_reason: 'tool_calls', message: {
  role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'call_1',
    function: { name, arguments: JSON.stringify(input) } }],
} }] });
let answer = () => reply('Ready');

async function poll(client, thread, predicate = state => !state.job) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = ok(await chat(client, thread));
    if (predicate(state)) return state;
    await delay(25);
  }
  assert.fail('Agent did not reach the expected state');
}

async function login(username, ai = { ...selection, dailyLimit: 1 }) {
  const account = ok(await app.post('/access/users', { username, ...(ai ? { ai } : {}),
    grants: [grant(first), grant(second), { business_id: restricted, permissions: [] }] }));
  const client = app.session();
  ok(await client.login(username, account.temporaryPassword));
  assert.equal((await chat(client)).status, 403);
  ok(await client.post('/auth/password', { password: randomUUID() }));
  return { ...client, id: account.id };
}

before(async () => {
  provider = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: selection.model }] }));
    if (req.url !== '/v1/chat/completions') { res.statusCode = 404; return res.end('{}'); }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    requests.push(body);
    try { res.end(JSON.stringify(await answer(body))); }
    catch { res.statusCode = 503; res.end('{"error":"provider-private"}'); }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  app = await startServer({ env: { NEXGEN_LOCAL_AI_URL: 'http://127.0.0.1:' + provider.address().port + '/v1' } });
  ok(await app.post('/ai/providers/local', { action: 'refresh' }));
  const business = async name => ok(await app.post('/businesses', { name })).id;
  first = await business('Moss Books');
  second = await business('Pebble Studio');
  restricted = await business('Sunrise Store');
  unrelated = await business('Private peer');
  ok(await app.post('/b/' + first + '/accounts', { name: 'Moss operations', type: 'checking' }));
  ok(await app.post('/b/' + second + '/accounts', { name: 'Pebble operations', type: 'checking' }));
  assert.equal(ok(await chat(app)).selection, null);
  assert.equal((await app.post(path(first) + '/send', send())).status, 409);
  ok(await app.post(path(first) + '/model', selection));
  peer = await login('agents-peer');
});

after(async () => {
  await app?.stop();
  provider?.closeAllConnections();
  provider?.close();
});

test('Agents requires an authenticated, enabled login, business access and an assigned model', async () => {
  assert.equal((await chat(app.session())).status, 401);
  assert.equal((await chat(peer, null, unrelated)).status, 404);
  assert.equal((await chat(peer, null, restricted)).status, 403);
  assert.equal((await peer.post(path(restricted) + '/send', send())).status, 403);
  const noModel = await login('agents-disabled', null);
  assert.equal((await chat(noModel)).status, 403);
  assert.equal((await noModel.post(path(first) + '/send', send())).status, 403);
  assert.equal((await peer.post(path(first) + '/model', selection)).status, 403);
  assert.equal(ok(await chat(app)).selection.model, selection.model);
  assert.equal(ok(await chat(app, null, second)).selection, null);
  assert.equal((await peer.post(path(first) + '/send', send({ model: 'different' }))).status, 409);
  assert.equal(requests.length, 0);
});

test('tenant-scoped read tools and retries share a single Client AI allowance across businesses', async () => {
  const client = await login('agents-books');
  const base = path(first);
  const start = requests.length;
  answer = body => body.messages.at(-1).role === 'tool' ? reply('One account.') : tool('list_accounts', {});
  const input = send();
  const { thread } = ok(await client.post(base + '/send', input));
  const state = await poll(client, thread);
  assert.equal(state.turns.length, 1);
  assert.equal(state.turns[0].answer, 'One account.', JSON.stringify(state.turns));
  assert.ok(state.turns[0].events.some(e => /accounts/i.test(e.label)));
  assert.equal(state.remaining, 0);
  const [initial, continuation] = requests.slice(start);
  assert.ok(initial.tools.some(t => t.function.name === 'list_accounts'));
  assert.ok(!initial.tools.some(t => /^(delete|create|edit|update|submit)_/.test(t.function.name)));
  assert.match(continuation.messages.at(-1).content, /Moss operations/);
  assert.doesNotMatch(JSON.stringify(continuation), /Pebble operations/);
  assert.equal(ok(await client.post(base + '/send', input)).thread, thread);
  assert.equal((await client.post(base + '/send', { ...input, message: 'Tampered' })).status, 409);
  assert.equal((await client.post(path(second) + '/send', send())).status, 429);
  assert.equal((await client.post('/b/' + first + '/client-ai/messages', {
    requestId: randomUUID(), message: 'Another model call',
  })).status, 429);
  assert.equal(requests.length, start + 2);
  ok(await client.post(base + '/save', { thread, turn: state.turns[0].id, saved: true }));
  assert.equal(ok(await chat(client)).library.length, 1);
  for (const [user, bid] of [[client, second], [peer, first], [app, first]]) {
    assert.equal((await chat(user, thread, bid)).status, 404);
    assert.equal(ok(await chat(user, null, bid)).library.length, 0);
    assert.equal((await user.post(path(bid) + '/threads/remove', { thread })).status, 404);
    assert.equal((await user.post(path(bid) + '/send', send({ thread }))).status, 404);
  }
  ok(await client.post(base + '/threads/remove', { thread }));
  assert.equal((await chat(client, thread)).status, 404);
  assert.equal(ok(await chat(client)).library.length, 0);
});

test('pending reviews bind the exact request to the user and thread and cannot be replayed', async () => {
  const client = await login('agents-review', { ...selection, dailyLimit: 2 });
  const base = path(first);
  const start = requests.length;
  const query = 'Official registration checklist';
  answer = () => tool('search_web', { query });
  const input = send({ agent: 'formation', message: 'Find registration steps.' });
  const { thread } = ok(await client.post(base + '/send', input));
  const waiting = await poll(client, thread, s => !s.job || s.job.review);
  assert.ok(waiting.job?.review, JSON.stringify(waiting.turns));
  const { id, details, destination } = waiting.job.review;
  assert.deepEqual(details, { query });
  assert.equal(destination, 'Exa Search');
  assert.equal(waiting.remaining, 1);
  assert.equal(ok(await client.post(base + '/send', input)).thread, thread);
  assert.equal((await client.post(base + '/send', send({ thread }))).status, 409);
  assert.equal((await client.post(base + '/threads/remove', { thread })).status, 409);
  const decision = { thread, id, allow: false };
  for (const [user, bid] of [[client, second], [peer, first], [app, first]]) {
    assert.equal((await user.post(path(bid) + '/decision', decision)).status, 404);
    assert.equal((await user.post(path(bid) + '/stop', { thread })).status, 404);
  }
  assert.equal((await client.post(base + '/decision', { ...decision, id: randomUUID() })).status, 409);
  assert.equal((await client.post(base + '/decision', { ...decision, allow: 'false' })).status, 409);
  assert.deepEqual(ok(await chat(client, thread)).job.review, waiting.job.review);
  ok(await client.post(base + '/decision', decision));
  const denied = await poll(client, thread);
  assert.match(denied.turns[0].error, /declined/i);
  assert.equal(denied.turns[0].answer, null);
  assert.equal(denied.remaining, 1);
  assert.equal((await client.post(base + '/decision', decision)).status, 409);

  answer = () => tool('open_page', { url: 'https://example.org/form' });
  ok(await client.post(base + '/send', send({ thread, message: 'Open the form.' })));
  const next = await poll(client, thread, s => !s.job || s.job.review);
  assert.notEqual(next.job.review.id, id);
  assert.equal(next.job.review.details.address, 'https://example.org/form');
  assert.equal((await client.post(base + '/decision', decision)).status, 409);
  ok(await client.post(base + '/stop', { thread }));
  const stopped = await poll(client, thread);
  assert.match(stopped.turns.at(-1).error, /stopped/i);
  assert.equal(stopped.remaining, 0);
  assert.equal(requests.length, start + 2);
});

test('private identifiers, secret material and nonpublic destinations are refused before dispatch', async () => {
  const start = requests.length;
  const base = path(first);
  for (const message of ['SSN: 000-00-0000', 'password: do-not-send', 'sk-dummycredentialfortesting']) {
    assert.equal((await peer.post(base + '/send', send({ message }))).status, 400);
  }
  for (const url of ['https://127.0.0.1/', 'https://localhost/', 'file:///test', 'https://user:password@example.org/test']) {
    assert.equal((await peer.post(base + '/send', send({ mode: 'page', message: url, cloud: false }))).status, 400);
    assert.equal((await peer.post(base + '/connections', { name: 'Blocked', url })).status, 400);
  }
  assert.equal(requests.length, start);
  assert.deepEqual(ok(await chat(peer)).threads, []);
});

test('custom profiles and browser keys stay scoped to a login and business', async () => {
  const client = await login('agents-settings');
  const base = path(first);
  const profile = { name: 'Reporting', instructions: 'Use a concise monthly format.' };
  const { id } = ok(await client.post(base + '/profiles', profile));
  const apiKey = 'example-test-secret-' + randomUUID();
  ok(await client.post(base + '/browser/config', { apiKey, projectId: 'example-project' }));
  const config = ok(await chat(client));
  assert.equal(config.cloud, true);
  assert.deepEqual(config.profiles, [{ id, ...profile }]);
  assert.ok(!JSON.stringify(config).includes(apiKey));
  for (const [user, bid] of [[client, second], [peer, first], [app, first]]) {
    const other = ok(await chat(user, null, bid));
    assert.equal(other.cloud, false);
    assert.deepEqual(other.profiles, []);
    assert.equal((await user.post(path(bid) + '/send', send({ agent: id }))).status, 400);
  }
  answer = () => reply('Monthly details.');
  const { thread } = ok(await client.post(base + '/send', send({ agent: id, books: false })));
  const state = await poll(client, thread);
  assert.equal(state.turns[0].answer, 'Monthly details.');
  assert.doesNotMatch(requests.at(-1).messages[0].content, /concise monthly format/);
  assert.match(requests.at(-1).messages.at(-1).content, /concise monthly format/);
  assert.ok(!requests.at(-1).tools.some(t => t.function.name === 'list_accounts'));
  assert.ok(!JSON.stringify(requests.at(-1)).includes(apiKey));
  assert.ok(!app.logs().includes(apiKey));
  assert.equal((await client.post(base + '/profiles/remove', { id })).status, 409);
  ok(await client.post(base + '/threads/remove', { thread }));
  ok(await client.post(base + '/profiles/remove', { id }));
  ok(await client.post(base + '/browser/config', { apiKey: '' }));
  const removed = ok(await chat(client));
  assert.deepEqual(removed.profiles, []);
  assert.equal(removed.cloud, false);
});

test('failed and unauthorized model actions release quota, and quick summaries never invoke a model', async () => {
  const client = await login('agents-failures');
  const base = path(first);
  const start = requests.length;
  const overview = ok(await client.post(base + '/send', send({ mode: 'overview' })));
  const summary = await poll(client, overview.thread);
  assert.match(summary.turns[0].answer, /No transactions/);
  assert.equal(summary.remaining, 1);
  assert.equal(requests.length, start);
  for (const step of [
    () => { throw new Error('unavailable'); },
    () => tool('list_accounts', {}),
    () => tool('delete_account', { id: 1 }),
    () => tool('search_web', { query: '000-00-0000' }),
  ]) {
    answer = step;
    const { thread } = ok(await client.post(base + '/send', send({ books: false })));
    const state = await poll(client, thread, s => !s.job || s.job.review);
    assert.equal(state.job, null);
    assert.equal(state.remaining, 1);
    assert.ok(state.turns[0].error);
    assert.equal(state.turns[0].answer, null);
    assert.doesNotMatch(JSON.stringify(state), /provider-private|000-00-0000/);
    assert.equal((await client.post(base + '/save', { thread, turn: state.turns[0].id, saved: true })).status, 404);
  }
  assert.equal(requests.length, start + 4);
  assert.equal(ok(await app.call('/b/' + first + '/accounts')).length, 1);
});

test('revoking a grant while a model is answering withholds the late reply and releases usage', async () => {
  const client = await login('agents-revoked');
  const base = path(first);
  const entered = Promise.withResolvers(), pending = Promise.withResolvers();
  answer = async () => { entered.resolve(); await pending.promise; return reply('Withheld reply'); };
  const { thread } = ok(await client.post(base + '/send', send()));
  try {
    await Promise.race([entered.promise, delay(4000, null, { ref: false }).then(() => assert.fail('Missing model call'))]);
    ok(await app.patch('/access/users/' + client.id, { grants: [grant(second)] }));
    assert.equal((await chat(client, thread)).status, 404);
  } finally { pending.resolve(); }
  // The still-authorized second business can see the shared allowance.
  let remaining = 0;
  for (let i = 0; i < 200 && !remaining; i++) {
    await delay(25);
    remaining = ok(await chat(client, null, second)).remaining;
  }
  assert.equal(remaining, 1);
  ok(await app.patch('/access/users/' + client.id, { grants: [grant(first), grant(second)] }));
  const state = await poll(client, thread);
  assert.ok(state.turns[0].error);
  assert.equal(state.turns[0].answer, null);
  assert.doesNotMatch(JSON.stringify(state), /Withheld reply/);
});

test('disabling book access drops previous answers and the summary from the next model request', async () => {
  const user = await login('agents-history', { ...selection, dailyLimit: 5 });
  const base = path(first);
  answer = () => reply('Confidential book answer.');
  const {thread}=ok(await user.post(base+'/send',send()));
  await poll(user,thread);
  ok(await user.post(base+'/send',send({mode:'overview',thread})));
  await poll(user,thread);
  answer=()=>reply('Fresh answer.');
  ok(await user.post(base+'/send',send({message:'Help me plan an agenda.',thread,books:false})));
  const state = await poll(user,thread);
  assert.equal(state.turns.at(-1).answer,'Fresh answer.');
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages),/Confidential book answer|No transactions yet|Show my book summary/);
  assert.equal(requests.at(-1).messages.filter(m=>m.role==='user').length,1);
});

test('book tools redact common private identifiers embedded in free text', async () => {
  const user=await login('agents-redact');
  ok(await app.post('/b/'+first+'/accounts',{ name:'Redact me 000-00-0000',type:'checking' }));
  answer=body=>body.messages.at(-1).role==='tool'?reply('Listed accounts.'):tool('list_accounts',{});
  const {thread}=ok(await user.post(path(first)+'/send',send()));
  const state=await poll(user,thread);
  assert.equal(state.turns.at(-1).answer,'Listed accounts.');
  const result=requests.at(-1).messages.at(-1).content;
  assert.match(result,/Redact me \[private\]/);
  assert.doesNotMatch(result,/000-00-0000/);
});
