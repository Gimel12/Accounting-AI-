// Simulated webhooks only. All service calls and all secret storage are injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { createGrokBridge } from '../server/agent-grok.js';

const origin = 'https://accounting.example.org';
const owner = { uid: 1, tenant: 'pine' };
const peer = { uid: 2, tenant: 'pine' };
const other = { uid: 1, tenant: 'orchard' };
const hook = 'https://api2.cursor.sh/automations/webhook/';
const link = { name: 'Research', email: 'bot@example.org', confirmed: true,
  key: 'test-only-bearer', url: hook + 'synthetic-A' };
const task = 'Find the registration form.';
const recheck = () => {};

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2);');
  const secrets = new Map(), requests = [];
  const secret = (uid, tenant, id, value) => {
    const key = JSON.stringify([uid, tenant, id]);
    if (value === undefined) return secrets.get(key);
    if (value === null) secrets.delete(key);
    else secrets.set(key, value);
  };
  const request = async (url, init) => {
    requests.push({ url, ...init, payload: JSON.parse(init.body) });
    return { status: 200, text: '{"answer":"READY"}' }; // trigger response is never the callback
  };
  const config = { db, secret, request, origin, ...options };
  const bridge = createGrokBridge(config);
  const view = (scope = owner, allowed = true) => bridge.view(scope, allowed);
  const ticket = () => requests.at(-1).payload.ticket;
  const verify = async (scope = owner, settings = link) => {
    bridge.link(scope, settings, recheck);
    bridge.receive(ticket(), { answer: 'READY' });
    await nextTurn();
    return view(scope).grok.id;
  };
  t.after(async () => {
    for (const scope of db.prepare('SELECT uid,tenant FROM agent_grok_links').all()) bridge.remove(scope);
    await nextTurn();
    db.close();
  });
  return { ...bridge, config, db, view, secrets, requests, verify, ticket };
}

test('verification requires the exact callback, stores only digests in the link table and hides private settings', async t => {
  const b = fixture(t);
  assert.ok(b.view().grokInstructions.includes(origin + '/api/agents/grok/result'));
  b.link(owner, link, recheck);
  await nextTurn();
  assert.equal(b.view().grok, null);
  assert.equal(b.view().grokSetup.status, 'testing');
  assert.throws(() => b.test(owner, recheck), { status: 409 });
  const { payload, url, method, headers } = b.requests[0];
  assert.equal(url, link.url);
  assert.equal(method, 'POST');
  assert.equal(headers.Authorization, 'Bearer ' + link.key);
  assert.equal(headers['Content-Type'], 'application/json');
  assert.match(payload.ticket, /^[\w-]{43}$/);
  assert.deepEqual(payload, { format: 'accounting.task.v1', kind: 'test', ticket: payload.ticket, task: 'Return READY only.' });
  b.receive(payload.ticket, { answer: 'READY', status: 'review' });
  await nextTurn();
  assert.equal(b.view().grokSetup.status, 'failed');
  assert.equal(b.view().grok, null);
  const row = b.db.prepare('SELECT * FROM agent_grok_links').get();
  await assert.rejects(b.run(owner, row.id, { task, recheck }), { status: 409 });
  b.test(owner, recheck);
  const second = b.ticket();
  assert.notEqual(second, payload.ticket);
  b.receive(second, { answer: 'READY' });
  await nextTurn();
  assert.equal(b.view().grokSetup.status, 'verified');
  assert.deepEqual(b.view().grok, { name: link.name, id: row.id });
  assert.equal(b.view(owner, false).grok, null);
  const visible = JSON.stringify([b.view(), row]);
  for (const value of [link.email, link.key, link.url, payload.ticket, second]) assert.ok(!visible.includes(value));
  assert.deepEqual([...b.secrets.values()], [{ url: link.url, key: link.key }]);
});

test('one-use tickets isolate tasks from malformed, stale and duplicate returns', async t => {
  const b = fixture(t);
  const id = await b.verify();
  const previous = b.ticket();
  const accepted = [];
  const result = b.run(owner, id, { task, recheck, onAccepted: text => accepted.push(text),
    books: { bank: 'private' }, messages: ['private history'] });
  await nextTurn();
  const ticket = b.ticket();
  assert.equal(accepted.length, 1);
  assert.deepEqual(b.requests.at(-1).payload, { format: 'accounting.task.v1', kind: 'task', ticket, task });
  await assert.rejects(b.run(owner, id, { task, recheck }), { status: 409 });
  assert.throws(() => b.test(owner, recheck), { status: 409 });
  for (const wrong of [null, '', 'not-a-ticket', 'a'.repeat(43), previous]) {
    assert.throws(() => b.receive(wrong, { answer: 'fake' }), { status: 404 });
  }
  for (const body of [{}, { answer: ' ' }, { answer: 'x'.repeat(12001) }, { answer: 'x', status: 'invalid' },
    { answer: 3 }, { answer: 'ticket ' + ticket }]) assert.throws(() => b.receive(ticket, body), { status: 400 });
  assert.deepEqual(b.receive(ticket, { answer: '  Review the form.  ', status: 'review' }), { received: true });
  assert.throws(() => b.receive(ticket, { answer: 'replay' }), { status: 404 });
  assert.deepEqual(await result, { answer: 'Review the form.', status: 'review' });
  for (const status of ['completed', 'failed']) {
    const next = b.run(owner, id, { task, recheck });
    b.receive(b.ticket(), { answer: 'Result', status });
    assert.deepEqual(await next, { answer: 'Result', status });
  }
});

test('the same login or webhook cannot be assigned twice, and concurrent owners get only their own replies', async t => {
  const b = fixture(t);
  const id = await b.verify();
  for (const scope of [peer, other]) {
    assert.equal(b.view(scope).grokSetup, null);
    await assert.rejects(b.run(scope, id, { task, recheck }), { status: 409 });
    assert.throws(() => b.link(scope, { ...link, email: ' BOT@example.ORG ', url: hook + 'another' }, recheck), { status: 409 });
    assert.throws(() => b.link(scope, { ...link, email: 'second@example.org', url: link.url.toLowerCase() }, recheck), { status: 409 });
    b.remove(scope);
  }
  assert.equal(b.requests.length, 1);
  const second = { ...link, key: 'second-fake-key', email: 'other@example.org', url: hook + 'synthetic-B' };
  const otherId = await b.verify(other, second);
  await assert.rejects(b.run(owner, otherId, { task, recheck }), { status: 409 });
  const a = b.run(owner, id, { task, recheck });
  const aTicket = b.ticket();
  const c = b.run(other, otherId, { task: 'Other task', recheck });
  assert.equal(b.requests.at(-1).headers.Authorization, 'Bearer ' + second.key);
  assert.equal(b.requests.at(-1).url, second.url);
  b.receive(b.ticket(), { answer: 'Second workspace' });
  b.receive(aTicket, { answer: 'First workspace' });
  assert.equal((await a).answer, 'First workspace');
  assert.equal((await c).answer, 'Second workspace');
});

test('unlink, abort and permission revocation invalidate pending results and prevent stale reuse', async t => {
  const b = fixture(t);
  const old = await b.verify();
  const pending = b.run(owner, old, { task, recheck });
  const stale = b.ticket();
  await nextTurn();
  b.remove(owner);
  assert.equal(b.secrets.size, 0);
  assert.equal(b.view().grokSetup, null);
  assert.throws(() => b.receive(stale, { answer: 'Too late' }), { status: 404 });
  await assert.rejects(pending, { status: 409 });
  const id = await b.verify();
  assert.notEqual(id, old);
  await assert.rejects(b.run(owner, old, { task, recheck }), { status: 409 });
  const controller = new AbortController();
  const stopped = b.run(owner, id, { task, recheck, signal: controller.signal });
  await nextTurn();
  controller.abort();
  await assert.rejects(stopped, { status: 409 });
  assert.throws(() => b.receive(b.ticket(), { answer: 'Late' }), { status: 404 });
  let allowed = true;
  const check = () => { if (!allowed) throw Object.assign(new Error('Access denied'), { status: 403 }); };
  const revoked = b.run(owner, id, { task, recheck: check });
  await nextTurn();
  allowed = false;
  b.receive(b.ticket(), { answer: 'Withheld' });
  await assert.rejects(revoked, { status: 403 });
  const count = b.requests.length;
  await assert.rejects(b.run(owner, id, { task, recheck: check }), { status: 403 });
  assert.equal(b.requests.length, count);
});

test('invalid destinations, unconfirmed logins and malformed credentials never reach the transport', t => {
  const b = fixture(t);
  for (const values of [{ name: '  ' }, { name: 'invalid\nname' }, { email: 'invalid' }, { confirmed: 'true' },
    { key: 'short' }, { key: 'bad key value' }, { url: 'https://localhost/' }, { url: hook + 'short?token=1' },
    { url: hook + 'abcde#redirect' }, { url: 'https://api2.cursor.sh.example.org/automations/webhook/abcde' }]) {
    assert.throws(() => b.link(owner, { ...link, ...values }, recheck), { status: 400 });
  }
  assert.throws(() => b.test(owner, recheck), { status: 404 });
  assert.equal(b.requests.length, 0);
  assert.equal(b.secrets.size, 0);
  const disabled = createGrokBridge({ ...b.config, origin: null });
  assert.throws(() => disabled.link(owner, link, recheck), { status: 409 });
  const broken = createGrokBridge({ ...b.config, secret: () => { throw new Error('Storage unavailable'); } });
  assert.throws(() => broken.link(owner, link, recheck), /Storage unavailable/);
  assert.equal(b.view().grokSetup, null);
});

test('failed triggers, missing secrets, private echoes, and expired replies fail safely without retry', async t => {
  const b = fixture(t, { timeoutMs: 30 });
  const id = await b.verify();
  for (const answer of ['secret ' + link.key, 'endpoint ' + link.url]) {
    const pending = b.run(owner, id, { task, recheck });
    b.receive(b.ticket(), { answer });
    await assert.rejects(pending, e => e.status === 409 && !e.message.includes(link.key) && !e.message.includes(link.url));
  }
  const pending = b.run(owner, id, { task, recheck });
  const timeout = assert.rejects(pending, { status: 409 });
  await delay(60);
  await timeout;
  assert.throws(() => b.receive(b.ticket(), { answer: 'Too late' }), { status: 404 });
  for (const response of [null, { status: 302 }, { status: 503 }]) {
    let calls = 0;
    const broken = createGrokBridge({ ...b.config, request: async () => {
      calls++;
      if (!response) throw new Error(link.key);
      return response;
    } });
    await assert.rejects(broken.run(owner, id, { task, recheck }), e => e.status === 502 && !e.message.includes(link.key));
    assert.equal(calls, 1);
  }
  b.secrets.clear();
  await assert.rejects(b.run(owner, id, { task, recheck }), { status: 409 });
  assert.equal(b.requests.length, 4);
});

test('a restart fails closed on interrupted verification and rejects tickets from the previous process', async t => {
  const b = fixture(t);
  b.link(owner, link, recheck);
  const oldTicket = b.ticket();
  await nextTurn();
  const restarted = createGrokBridge(b.config);
  const state = restarted.view(owner, true);
  assert.equal(state.grokSetup.status, 'failed');
  assert.equal(state.grok, null);
  assert.throws(() => restarted.receive(oldTicket, { answer: 'READY' }), { status: 404 });
  // Tear down the original in-memory operation before closing the fake store.
  b.remove(owner);
  await nextTurn();
  assert.equal(restarted.view(owner, true).grokSetup, null);
});
