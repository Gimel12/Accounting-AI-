// Exercise the Hermes wire contract without a running gateway or network access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createHermes } from '../server/agent-hermes.js';

const owner = { uid: 1, tenant: 'pine' };
const peer = { uid: 2, tenant: 'pine' };
const other = { uid: 1, tenant: 'orchard' };
const settings = { name: 'Research', confirmed: true, url: 'https://pine.example.org/v1', key: 'fixture-pine-credential' };
const second = { ...settings, url: 'https://orchard.example.org/v1', key: 'fixture-orchard-credential' };
const capabilities = {
  object: 'hermes.api_server.capabilities', platform: 'hermes-agent', model: 'test-model',
  auth: { type: 'bearer', required: true }, features: {
    run_submission: true, run_status: true, run_stop: true,
    runs_idempotency: { supported: true, durable: true, retention_seconds: 86400 },
  },
};
const task = 'Find the public registration form.';
const recheck = () => {};
const reply = (data, status = 200) => ({ status, text: JSON.stringify(data) });
const accepted = (id = 'run_a') => reply({ run_id: id, status: 'started', replayed: false }, 202);
const state = (status, fields = {}) => reply({ object: 'hermes.run', run_id: 'run_a', status, ...fields });
const completed = (output = 'Found the form.') => state('completed', { output, completed: true });

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2);');
  t.after(() => db.close());
  const secrets = new Map(), requests = [], responses = [];
  const secret = (uid, tenant, id, value) => {
    const key = JSON.stringify([uid, tenant, id]);
    if (value === undefined) return secrets.get(key);
    if (value === null) secrets.delete(key);
    else secrets.set(key, value);
  };
  const request = async (url, init) => {
    const req = { url, ...init };
    requests.push(req);
    if (url.endsWith('/capabilities')) {
      if (!init.headers.Authorization) return reply({}, options.probe ?? 401);
      return options.caps ?? reply(capabilities);
    }
    if (url.endsWith('/stop')) return reply({ run_id: 'run_a', status: 'stopping' });
    const next = responses.shift();
    return typeof next === 'function' ? next(req) : next || reply({}, 500);
  };
  const service = createHermes({ db, request, secret: options.secret || secret, pollMs: 1 });
  const connect = async (w = owner, body = settings) => {
    await service.link(w, body, recheck);
    return service.get(w).id;
  };
  const run = (id, opts = {}, w = owner) => service.run(w, id, { task, requestId: randomUUID(), recheck, ...opts });
  return { ...service, run, connect, db, secrets, requests, responses };
}

test('Hermes requires a dedicated public HTTPS server and verifies real bearer enforcement before sending the key', async t => {
  const f = fixture(t);
  for (const body of [
    { url: 'http://example.org' }, { url: 'https://127.0.0.1/' }, { url: 'https://example.org/p/shared/v1' },
    { url: settings.url + '?token=private' }, { url: settings.url + '#path' }, { url: 'https://user:pass@example.org' },
    { key: 'too-short' }, { key: settings.key + '\nvalue' }, { confirmed: 'true' }, { name: ' ' },
  ]) await assert.rejects(f.connect(owner, { ...settings, ...body }), { status: 400 });
  assert.deepEqual(f.requests, []);
  for (const status of [200, 302, 500]) {
    const open = fixture(t, { probe: status });
    await assert.rejects(open.connect(), { status: 400 });
    assert.equal(open.requests.length, 1);
    assert.equal(open.requests[0].headers.Authorization, undefined);
    assert.equal(open.secrets.size, 0);
  }
  for (const caps of [
    reply({}, 401), reply({}, 403), reply({ ...capabilities, auth: { type: 'bearer', required: false } }),
    reply({ ...capabilities, platform: 'other' }), reply({ ...capabilities, object: 'other' }),
    reply({ ...capabilities, features: { ...capabilities.features, run_stop: false } }),
    reply({ ...capabilities, model: settings.key }), { status: 200, text: 'not JSON' },
  ]) {
    const invalid = fixture(t, { caps });
    await assert.rejects(invalid.connect(), e => e.status === 400 && !e.message.includes(settings.key));
    assert.equal(invalid.get(owner), null);
    assert.equal(invalid.secrets.size, 0);
  }
  const broken = fixture(t, { secret: () => { throw new Error('Credential storage failed'); } });
  await assert.rejects(broken.connect(), /Credential storage failed/);
  assert.equal(broken.get(owner), null);
});

test('Hermes credentials, server assignments, link IDs and concurrent replies are scoped to the login and business', async t => {
  const f = fixture(t, { probe: 403 });
  const id = await f.connect();
  assert.deepEqual(f.requests.map(r => [r.url, r.method, r.headers.Authorization]), [
    [settings.url + '/capabilities', 'GET', undefined],
    [settings.url + '/capabilities', 'GET', 'Bearer ' + settings.key],
  ]);
  assert.deepEqual({ ...f.get(owner) }, { id, name: settings.name, hostname: 'pine.example.org', model: 'test-model' });
  assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM agent_hermes_links').all()).includes(settings.key));
  for (const w of [peer, other]) {
    assert.equal(f.get(w), null);
    await assert.rejects(f.run(id, {}, w), { status: 409 });
    await assert.rejects(f.connect(w, { ...second, key: settings.key }), { status: 409 });
    await assert.rejects(f.connect(w, { ...second, url: settings.url + '/' }), { status: 409 });
  }
  const secondId = await f.connect(other, second);
  assert.notEqual(id, secondId);
  const waiting = Promise.withResolvers();
  f.responses.push(() => waiting.promise, accepted('run_b'), state('completed', { run_id: 'run_b', output: 'Other' }));
  const first = f.run(id);
  await assert.rejects(f.run(id), { status: 409 });
  assert.equal((await f.run(secondId, {}, other)).answer, 'Other');
  assert.equal(f.requests.at(-1).url, second.url + '/runs/run_b');
  assert.equal(f.requests.at(-1).headers.Authorization, 'Bearer ' + second.key);
  f.responses.push(completed('First'));
  waiting.resolve(accepted());
  assert.equal((await first).answer, 'First');
  assert.equal(f.requests.at(-1).url, settings.url + '/runs/run_a');
  f.remove(owner);
  assert.equal(f.get(owner), null);
  assert.equal(f.get(other).id, secondId);
  assert.deepEqual([...f.secrets.values()], [{ hostname: 'orchard.example.org', key: second.key }]);
  const replacement = await f.connect();
  assert.notEqual(replacement, id);
  await assert.rejects(f.run(id), { status: 409 });
});

test('run sends only the task and policy, polls the returned ID, and reuses an opaque key for idempotent replay', async t => {
  const f = fixture(t);
  const id = await f.connect();
  const requestId = randomUUID();
  const acceptedEvents = [];
  const options = { requestId, session_id: 'private-session', messages: ['prior conversation'], books: true,
    onAccepted: text => acceptedEvents.push(text) };
  f.responses.push(accepted(), state('queued'), state('running'), completed(),
    reply({ run_id: 'run_a', status: 'completed', replayed: true }, 202), completed(),
    accepted(), completed('REVIEW: Check your draft.'));
  for (let i = 0; i < 2; i++) assert.deepEqual(await f.run(id, options), { status: 'completed', answer: 'Found the form.' });
  assert.equal(acceptedEvents.length, 2);
  assert.deepEqual(await f.run(id), { status: 'review', answer: 'Check your draft.' });
  const posts = f.requests.filter(r => r.method === 'POST');
  assert.equal(posts.length, 3);
  const keys = posts.map(p => p.headers['Idempotency-Key']);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  for (const post of posts) {
    assert.equal(post.url, settings.url + '/runs');
    assert.equal(post.headers.Authorization, 'Bearer ' + settings.key);
    const body = JSON.parse(post.body);
    assert.deepEqual(Object.keys(body).sort(), ['input', 'instructions']);
    assert.equal(body.input, task);
    assert.match(body.instructions, /Do not file/);
    assert.ok(!post.body.includes(settings.key) && !post.body.includes(requestId));
  }
  assert.ok(f.requests.filter(r => r.method === 'GET').slice(2).every(r => r.url === settings.url + '/runs/run_a'));
});

test('unknown submission, redirects and invalid run IDs do not trigger retries or untrusted follow-up paths', async t => {
  const f = fixture(t);
  const id = await f.connect();
  for (const response of [
    () => { throw new Error(settings.key); }, reply({}, 302), reply({}, 500), accepted('../escape'),
    accepted('https://elsewhere.example.org'), accepted(''), { status: 202, text: 'invalid' },
  ]) {
    const before = f.requests.length;
    f.responses.push(response);
    await assert.rejects(f.run(id), e => e.status === 502 && !e.message.includes(settings.key));
    assert.equal(f.requests.length, before + 1);
    assert.equal(f.requests.at(-1).url, settings.url + '/runs');
  }
  const calls = f.requests.length;
  f.secrets.clear();
  await assert.rejects(f.run(id), { status: 409 });
  assert.equal(f.requests.length, calls);
});

test('terminal failures never expose upstream details and uncertain polls request a stop on the original run only', async t => {
  const f = fixture(t);
  const id = await f.connect();
  for (const response of [
    ...['cancelled', 'failed', 'interrupted'].map(status => state(status, { error: 'private error' })), completed(' '),
  ]) {
    f.responses.push(accepted(), response);
    await assert.rejects(f.run(id), e => e.status === 409 && !e.message.includes('private error'));
    assert.equal(f.requests.at(-1).method, 'GET');
  }
  for (const response of [
    reply({}, 404), state('other'), state('running', { run_id: 'other' }), state('running', { object: 'other' }),
    completed(settings.key), () => { throw new Error(settings.key); },
  ]) {
    f.responses.push(accepted(), response);
    await assert.rejects(f.run(id), e => [409, 502].includes(e.status) && !e.message.includes(settings.key));
    assert.equal(f.requests.at(-1).url, settings.url + '/runs/run_a/stop');
    assert.equal(f.requests.at(-1).method, 'POST');
  }
});

test('remote approval or clarification requests stop for human review without posting any approval', async t => {
  const f = fixture(t);
  const id = await f.connect();
  for (const response of [state('waiting_for_approval'), state('waiting_for_clarification'),
    state('running', { pending_controls: [{ prompt: 'private prompt' }] })]) {
    f.responses.push(accepted(), response);
    const result = await f.run(id);
    assert.equal(result.status, 'review');
    assert.ok(!result.answer.includes('private prompt'));
    const stop = f.requests.at(-1);
    assert.equal(stop.url, settings.url + '/runs/run_a/stop');
    assert.equal(stop.method, 'POST');
    assert.deepEqual(JSON.parse(stop.body), {});
  }
  assert.ok(!f.requests.some(r => /approval|clarify/.test(r.url)));
});

test('revocation, abort and unlink withhold late answers and stop the known remote task', async t => {
  const f = fixture(t);
  const id = await f.connect();
  const denied = () => { throw Object.assign(new Error('Access revoked'), { status: 403 }); };
  await assert.rejects(f.run(id, { recheck: denied }), { status: 403 });
  assert.equal(f.requests.length, 2);
  for (const action of ['revoke', 'abort', 'remove']) {
    let allowed = true;
    const control = new AbortController();
    f.responses.push(accepted(), () => {
      if (action === 'revoke') allowed = false;
      if (action === 'abort') control.abort();
      if (action === 'remove') f.remove(owner);
      return completed('Withheld');
    });
    await assert.rejects(f.run(id, { signal: control.signal, recheck: () => { if (!allowed) denied(); } }),
      { status: action === 'revoke' ? 403 : 409 });
    const stop = f.requests.at(-1);
    assert.equal(stop.url, settings.url + '/runs/run_a/stop');
    assert.equal(stop.signal, undefined);
  }
  assert.equal(f.secrets.size, 0);
  assert.equal(f.get(owner), null);
});
