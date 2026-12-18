// Temporary books and access.sqlite, a loopback model, and no real Grok credentials.
// Scheduling is exercised at startup by advancing only the fixture's next_run.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from './helpers.js';

let app, modelServer, env, first, second, client, peer;
const calls = [];
const selection = { provider: 'local', model: 'test-first' };
const alternate = { provider: 'local', model: 'test-second' };
const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
const access = business_id => ({ business_id, permissions: ['use_agents', 'use_grok'] });
const base = (id = first) => '/b/' + id + '/agents';
const api = (action, bid) => base(bid) + '/routines/' + action;
const state = async (user, bid) => ok(await user.call(base(bid)));
const plan = (fields = {}) => ({
  name: 'Daily report', agent: 'books', mode: 'overview', frequency: 'daily', timezone: 'UTC',
  time: new Date(Date.now() + 7200000).toISOString().slice(11,16), ...fields,
});
const management = user => '/access/users/' + user.id + '/agents/' + first;
const computers = user => '/access/users/' + user.id + '/computers/' + first;
async function clientPlan(user, fields = {}) {
  const agent = (await state(user)).assigned.find(a => a.id === 'books');
  assert.ok(agent?.ready && agent.schedule && agent.revision, JSON.stringify(agent));
  return plan({ agent:agent.id, mode:agent.mode, revision:agent.revision, message:'Review the latest report', ...fields });
}
const manual = ({ id, message, revision }) => ({ id, message, revision });
function store(read) {
  const db = new DatabaseSync(join(app.data, 'access.sqlite'));
  try { return read(db); } finally { db.close(); }
}
async function login(username, grants) {
  const { id, temporaryPassword } = ok(await app.post('/access/users', { username, grants }));
  const session = app.session(), password = randomUUID();
  ok(await session.login(username, temporaryPassword));
  assert.equal((await session.call(base())).status, 403);
  ok(await session.post('/auth/password', { password }));
  return { ...session, id, username, password };
}
async function finished(session, id, run) {
  for (let i = 0; i < 150; i++) {
    const routine = (await state(session)).routines.find(r => r.id === id);
    if (!routine.running && routine.history.length && (!run || routine.history[0].id === run)) return routine;
    await delay(20);
  }
  assert.fail('Routine did not complete');
}

before(async () => {
  modelServer = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: [selection, alternate].map(s => ({ id: s.model })) }));
    }
    if (req.url !== '/v1/chat/completions') { res.statusCode = 404; return res.end('{}'); }
    const data = [];
    for await (const part of req) data.push(part);
    calls.push(JSON.parse(Buffer.concat(data)));
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Private prior answer.' } }] }));
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  env = { NEXGEN_LOCAL_AI_URL: 'http://127.0.0.1:' + modelServer.address().port + '/v1' };
  app = await startServer({ env });
  ok(await app.post('/ai/providers/local', { action: 'refresh' }));
  first = ok(await app.post('/businesses', { name: 'Maple' })).id;
  second = ok(await app.post('/businesses', { name: 'Oak' })).id;
  client = await login('routine-user', [access(first), access(second)]);
  peer = await login('routine-peer', [access(first)]);
});
after(async () => {
  await app?.stop();
  modelServer?.closeAllConnections();
  modelServer?.close();
});

test('the Agents grant permits an empty workspace, and the Grok grant alone does not', async () => {
  assert.deepEqual((await state(client)).assigned, []);
  ok(await app.patch('/access/users/' + peer.id, { grants: [{ business_id: first, permissions:['use_agents'] }] }));
  assert.deepEqual((await state(peer)).assigned, []);
  assert.equal((await peer.post(api('save'), plan())).status, 403);
  ok(await app.patch('/access/users/' + peer.id, { grants: [{ business_id: first, permissions:['use_grok'] }] }));
  assert.equal((await peer.call(base())).status, 403);
  assert.equal((await peer.post(api('save'), plan())).status, 403);
  ok(await app.patch('/access/users/' + peer.id, { grants: [access(first)] }));
});

test('accountants may run summaries without a model and clients cannot access those routines', async () => {
  const routine = ok(await app.post(api('save'), plan({
    enabled: false, settings: { mode: 'chat', key: 'private-fixture-key' }, connectors: true, books: true,
  })));
  assert.equal(routine.enabled, false);
  assert.equal(routine.mode, 'overview');
  assert.equal(routine.books, false);
  const { id } = routine;
  assert.deepEqual(store(db => JSON.parse(db.prepare('SELECT config FROM agent_routines WHERE id=?').get(id).config).settings),
    { mode: 'overview' });
  const run = ok(await app.post(api('run'), { id }));
  const summary = await finished(app, id, run.id);
  assert.equal(summary.enabled, false);
  const last = summary.history[0];
  assert.equal(last.status, 'completed', JSON.stringify(last));
  assert.equal(last.manual, true);
  assert.ok(last.thread);
  const chat = ok(await app.call(base() + '?thread=' + last.thread));
  assert.match(chat.turns[0].answer, /No transactions/);
  for (const [user, bid] of [[app, second], [peer, first], [client, first]]) {
    assert.ok(!(await state(user, bid)).routines.some(r => r.id === id));
    for (const action of ['toggle', 'run', 'remove']) {
      assert.equal((await user.post(api(action, bid), plan({ id, enabled: false }))).status, 404);
    }
    assert.equal((await user.call(base(bid) + '?thread=' + last.thread)).status, 404);
  }
  const enabled = ok(await app.post(api('toggle'), { id, enabled: true }));
  assert.ok(enabled.nextRun > Date.now());
  ok(await app.post(api('remove'), { id }));
  assert.equal(calls.length, 0);
});

test('invalid and stale plans do not get scheduled or dispatch requests', async () => {
  const user = await login('routine-invalid', [access(first)]);
  ok(await app.patch('/access/users/' + user.id, { ai: { ...selection, dailyLimit: 3 } }));
  const valid = await clientPlan(user);
  for (const values of [
    { mode:'overview' }, { revision:randomUUID() }, { revision:undefined }, { provider:'local' },
    { model:selection.model }, { hermesId:randomUUID() }, { grokId:randomUUID() },
    { mode: 'delete' }, { mode: 'page', message: 'https://127.0.0.1/' }, { agent: '__proto__' },
    { mode: 'search', message: 'password: sample-only' }, { mode: 'search', message: 'q'.repeat(501) },
    { mode: 'chat', message: 'Read books', ...selection }, { mode: 'grok', message: 'Look up notices', grokId: randomUUID() },
  ]) {
    const result = await user.post(api('save'), { ...valid, ...values });
    assert.equal(result.status, 403, JSON.stringify(result.data));
  }
  assert.equal((await user.post(api('save'), { ...valid, message:'password: sample-only' })).status,400);
  assert.deepEqual((await state(user)).routines, []);
  assert.equal((await app.post(api('save'), plan({ mode:'page', message:'https://127.0.0.1/' }))).status,400);
  assert.equal((await app.post(api('save'), plan({ mode:'search', message:'q'.repeat(501) }))).status,400);
  assert.equal(calls.length,0);
});

test('the public callback requires a single-use ticket even when a signed-in browser calls it', async () => {
  const route = '/agents/grok/result';
  const unknown = 'x'.repeat(43);
  const anon = app.session();
  assert.equal((await anon.call(base())).status, 401);
  assert.equal((await anon.post(api('save'), plan())).status, 401);
  for (const user of [anon, client, app]) {
    for (const ticket of ['', 'bad-ticket', unknown]) {
      const response = await user.call(route, { method: 'POST', body: JSON.stringify({ answer: 'READY', ticket: unknown }),
        headers: { 'Content-Type': 'application/json', 'X-MFB-Result': ticket } });
      assert.equal(response.status, 404);
      assert.match(response.data.error, /return ticket/i);
    }
  }
  assert.equal((await anon.call(route, { method: 'POST', headers: { 'X-MFB-Result': unknown },
    body: JSON.stringify({ answer: 'x'.repeat(65536) }) })).status, 413);
  assert.equal((await anon.call(route, { method: 'POST', headers: { Origin: 'https://other.example.org' }, body: '{}' })).status, 403);
});

test('disconnect pauses Grok plans and a replacement bot never inherits prior authorization', async () => {
  const tenant = store(db => db.prepare('SELECT tenant_key FROM grants WHERE user_id=? AND business_id=?').get(client.id, first).tenant_key);
  // A verified row with no matching secret cannot reach the network, even if a check regresses.
  const install = id => store(db => db.prepare(`INSERT INTO agent_grok_links(uid,tenant,id,account,hook,name,state)
    VALUES(?,?,?,?,?,'Example','verified')`).run(client.id, tenant, id, randomUUID(), randomUUID()));
  const grokId = randomUUID();
  install(grokId);
  const config = ok(await app.call(management(client)));
  const bookAgent = config.agents.find(a => a.id === 'books');
  ok(await app.post(management(client) + '/save', { ...bookAgent, version:config.version, enabled:true,
    backend:'grok', grokId, books:false, web:false, schedule:true }));
  const assignment = await clientPlan(client, { message:'Find the public directory' });
  assert.equal(assignment.mode,'grok');
  const routine = ok(await client.post(api('save'), assignment));
  assert.equal(routine.enabled, true);
  assert.equal(routine.revision, assignment.revision);
  assert.ok(!JSON.stringify(await state(client)).includes(grokId));
  assert.deepEqual((await state(peer)).assigned, []);
  assert.deepEqual((await state(client, second)).assigned, []);
  assert.equal((await client.post(base() + '/grok/remove', {})).status,403);
  ok(await app.post(computers(client) + '/grok/remove', {}));
  assert.equal((await state(client)).routines.find(r => r.id === routine.id).enabled, false);
  install(randomUUID());
  for (const action of ['toggle', 'run']) {
    const result = await client.post(api(action), { ...manual(routine), enabled:true });
    assert.equal(result.status,403,JSON.stringify(result.data));
  }
  assert.equal((await state(client)).routines.find(r => r.id === routine.id).history.length, 0);
  ok(await app.post(computers(client) + '/grok/remove', {}));
  ok(await client.post(api('remove'), { id: routine.id }));
});

test('scheduled model use is metered, keeps the report thread, and never replays prior answers or interactive tools', async () => {
  const modelClient = await login('routine-model', [{ business_id: first, permissions: ['use_agents'] }]);
  ok(await app.patch('/access/users/' + modelClient.id, { ai: { ...selection, dailyLimit: 2 } }));
  assert.ok(!(await state(modelClient)).assigned.some(a=>a.mode==='grok'));
  assert.equal((await modelClient.post(base() + '/grok/test', {})).status, 403);
  const message = 'Summarize the review queue';
  const input = await clientPlan(modelClient, { message, books:true });
  const routine = ok(await modelClient.post(api('save'), {
    ...input, settings:{ mode:'grok', grokId:randomUUID(), provider:'untrusted', key:'fixture-only' },
  }));
  const saved = store(db => JSON.parse(db.prepare('SELECT config FROM agent_routines WHERE id=?').get(routine.id).config));
  assert.deepEqual(saved.settings, {mode:input.mode,revision:input.revision});
  assert.equal(routine.revision,input.revision);
  assert.equal(routine.message,message);
  for (const action of ['toggle','run']) {
    for (const stale of [{message:'Different task'},{revision:randomUUID()},{revision:undefined}]) {
      const attempt = await modelClient.post(api(action), { ...manual(routine), enabled:true, ...stale });
      assert.equal(attempt.status,409,JSON.stringify(attempt.data));
    }
  }
  ok(await modelClient.post(api('toggle'), {id:routine.id,enabled:false}));
  ok(await modelClient.post(api('toggle'), {...manual(routine),enabled:true}));
  const before = calls.length;
  for (let n = 0; n < 2; n++) {
    const run = ok(await modelClient.post(api('run'), manual(routine)));
    const state = await finished(modelClient, routine.id, run.id);
    const last = state.history[0];
    assert.equal(last.status, 'completed', JSON.stringify(state));
    assert.equal(state.history.length, n + 1);
    assert.equal(last.thread, state.history.at(-1).thread);
    const chat = ok(await modelClient.call(base() + '?thread=' + last.thread));
    assert.equal(chat.remaining, 1 - n);
    assert.equal(chat.turns.length, n + 1);
    assert.equal(last.turn,chat.turns.at(-1).id);
    assert.equal(state.history.at(-1).turn,chat.turns[0].id);
    const request = calls.at(-1);
    assert.equal(request.model, selection.model);
    assert.ok(request.tools.some(t => t.function.name === 'list_accounts'));
    assert.ok(!request.tools.some(t => /^(search_web|open_page|draft_fields|connector_)/.test(t.function.name)));
    assert.deepEqual(request.messages.filter(m => m.role !== 'system'), [{ role: 'user', content: message }]);
  }
  const over = ok(await modelClient.post(api('run'), manual(routine)));
  const limited = await finished(modelClient, routine.id, over.id);
  assert.equal(limited.history[0].status, 'failed');
  assert.match(limited.history[0].error, /daily/i);
  assert.equal(calls.length, before + 2);
  ok(await app.patch('/access/users/' + modelClient.id, { ai: { ...alternate, dailyLimit: 5 } }));
  ok(await modelClient.post(api('toggle'), { id: routine.id, enabled: false }));
  for (const action of ['run','toggle']) {
    const result = await modelClient.post(api(action), { ...manual(routine), enabled:true });
    assert.equal(result.status,403,JSON.stringify(result.data));
  }
  assert.equal(calls.length, before + 2);
});

test('restart runs a logged-out client’s scheduled report once and blocks revoked access and stale models', async () => {
  const owner=await login('routine-overnight', [access(first), access(second)]);
  for (const user of [owner,peer]) {
    ok(await app.patch('/access/users/' + user.id, { ai: { ...selection, dailyLimit: 3 } }));
  }
  const input = await clientPlan(owner, { name:'Overnight report' });
  const regular = ok(await owner.post(api('save'), input));
  const peerInput = await clientPlan(peer, { name:'Revoked report' });
  const revoked = ok(await peer.post(api('save'), peerInput));
  assert.equal((await peer.post(api('save'), { ...peerInput,id:regular.id })).status,404);
  assert.equal((await owner.post(api('remove',second), {id:regular.id})).status,404);
  ok(await app.patch('/access/users/' + peer.id, { grants: [] }));
  ok(await app.post(base() + '/model', selection));
  const stale = ok(await app.post(api('save'), plan({ name: 'Prior model', mode: 'chat', message: 'Prepare a report', ...selection })));
  ok(await app.post(base() + '/model', alternate));
  ok(await owner.post('/auth/logout', {}));
  assert.equal((await owner.call(base())).status, 401);
  const before = calls.length;
  await app.stop({ keep: true });
  const scheduled = Date.now() - 5000;
  store(db => {
    assert.equal(db.prepare('SELECT count(*) n FROM sessions WHERE user_id=?').get(owner.id).n, 0);
    assert.equal(db.prepare('UPDATE agent_routines SET next_run=? WHERE id IN (?,?,?)')
      .run(scheduled, regular.id, revoked.id, stale.id).changes, 3);
  });
  app = await startServer({ data: app.data, env });
  let runs = [];
  for (let i = 0; i < 150; i++) {
    runs = store(db => db.prepare(`SELECT r.id,r.next_run,h.status,h.thread,h.scheduled_at
      FROM agent_routines r JOIN agent_routine_runs h ON h.routine=r.id WHERE r.id IN (?,?,?)`)
      .all(regular.id, revoked.id, stale.id));
    if (runs.length === 3 && runs.every(r => ['completed','failed'].includes(r.status))) break;
    await delay(20);
  }
  assert.equal(runs.length, 3);
  const completed = runs.find(r => r.id === regular.id);
  assert.equal(completed.status, 'completed', JSON.stringify(runs));
  assert.equal(completed.scheduled_at, scheduled);
  assert.ok(completed.next_run > Date.now());
  assert.ok(completed.thread);
  for (const blocked of runs.filter(r => r !== completed)) {
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.next_run, null);
    assert.equal(blocked.thread, null);
  }
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).model,selection.model);
  assert.equal((await app.call(base() + '?thread=' + completed.thread)).status, 404);

  // Another restart at the same wall-clock time must not duplicate any run.
  await app.stop({ keep: true });
  app = await startServer({ data: app.data, env });
  const returning = app.session();
  ok(await returning.login(owner.username, owner.password));
  const saved = (await state(returning)).routines.find(r => r.id === regular.id);
  assert.equal(saved.history.length, 1);
  assert.equal(saved.history[0].thread, completed.thread);
  assert.equal(saved.history[0].manual, false);
  const chat = ok(await returning.call(base() + '?thread=' + completed.thread));
  assert.equal(chat.turns.length, 1);
  assert.equal(chat.turns[0].answer, 'Private prior answer.');
  assert.equal(calls.length, before + 1);
});
