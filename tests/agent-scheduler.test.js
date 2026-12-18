import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createAgentScheduler, nextRoutineRun } from '../server/agent-scheduler.js';

const scope = { uid: 1, bid: 10, tenant: 'summer' };
const daily = { name: 'Review', agent: 'books', message: 'Review these books.', books: true, settings: { mode: 'chat' },
  frequency: 'daily', timezone: 'America/New_York', time: '09:00' };
const start = Date.parse('2026-01-02T13:59:00Z');
const due = start + 60000;
const day = 86400000;

function fixture(t, execute = async () => ({})) {
  let now = start;
  const dir = mkdtempSync(join(tmpdir(), 'agent-scheduler-'));
  const file = join(dir, 'access.sqlite');
  const workers = [];
  function connect(run = execute) {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO users VALUES (1),(2),(3),(4);
      CREATE TABLE IF NOT EXISTS agent_threads (id TEXT PRIMARY KEY, user_id INTEGER, tenant TEXT);
      INSERT OR IGNORE INTO agent_threads VALUES ('owned',1,'summer'),('other',2,'summer'),('different',1,'winter');`);
    const scheduler = createAgentScheduler({ db, execute: run, clock: () => now });
    workers.push({ db, scheduler });
    return { db, ...scheduler };
  }
  t.after(async () => {
    for (const { db, scheduler } of workers) {
      await scheduler.stop();
      db.close();
    }
    rmSync(dir, { force: true, recursive: true });
  });
  return { ...connect(), connect, at: ms => { now = ms; } };
}

test('wall-clock recurrences honor DST gaps, repeated hours, non-hour offsets, weekdays and month ends', () => {
  function expect(after, expected, config) {
    assert.equal(nextRoutineRun({ ...daily, ...config }, Date.parse(after)), Date.parse(expected));
  }
  expect('2026-03-08T02:00Z', '2026-03-08T07:30Z', { time: '02:30' });
  expect('2026-11-01T02:00Z', '2026-11-01T05:30Z', { time: '01:30' });
  expect('2026-11-01T05:30Z', '2026-11-02T06:30Z', { time: '01:30' });
  expect('2026-03-06T14:00Z', '2026-03-09T13:00Z', { frequency: 'weekdays' });
  expect('2026-03-08T12:59Z', '2026-03-08T13:00Z', { frequency: 'weekly', weekday: 0 });
  expect('2026-03-08T13:00Z', '2026-03-15T13:00Z', { frequency: 'weekly', weekday: 0 });
  expect('2028-02-01T00:00Z', '2028-02-29T14:00Z', { frequency: 'monthly', monthday: 31 });
  expect('2026-02-28T14:00Z', '2026-03-31T13:00Z', { frequency: 'monthly', monthday: 31 });
  expect('2026-12-31T15:00Z', '2026-12-31T18:15Z', { time: '00:00', timezone: 'Asia/Kathmandu' });
  expect('2026-12-31T15:00Z', '2027-01-01T09:00Z', { timezone: 'UTC' });
});

test('configuration, pause/resume, edits, limits and lookups stay within the exact workspace', async t => {
  const f = fixture(t);
  for (const bad of [{ time: '24:00' }, { timezone: 'Not/AZone' }, { timezone: '-05:00' }, { frequency: 'hourly' },
    { frequency: 'monthly', monthday: 0 }, { frequency: 'weekly', weekday: 7 }, { frequency: 'weekly' }, { enabled: 'true' },
    { message: '' }, { agent: '' }, { settings: { data: 'x'.repeat(16385) } }]) {
    assert.throws(() => f.save(scope, { ...daily, ...bad }), { status: 400 });
  }
  const { id, enabled, nextRun } = f.save(scope, daily);
  assert.equal(enabled, true);
  assert.equal(nextRun, due);
  for (const other of [{ ...scope, uid: 2 }, { ...scope, tenant: 'winter' }, { ...scope, bid: 12 }]) {
    assert.deepEqual(f.list(other), []);
    for (const fn of [() => f.save(other, { ...daily, id }), () => f.setEnabled(other, id, false),
      () => f.get(other, id), () => f.remove(other, id), () => f.runNow(other, id)]) {
      assert.throws(fn, { status: 404 });
    }
  }
  assert.equal(f.setEnabled(scope, id, false).nextRun, null);
  f.at(due + 1);
  await f.tick();
  assert.deepEqual(f.get(scope, id).history, []);
  assert.equal(f.save(scope, { ...daily, id, time: '08:30' }).enabled, false);
  assert.equal(f.setEnabled(scope, id, true).nextRun, due + day - 30 * 60000);
  f.remove(scope, id);
  assert.deepEqual(f.list(scope), []);
  const overview = { ...daily, message: '', settings: { mode: 'overview' } };
  for (let i = 0; i < 20; i++) f.save(scope, overview);
  assert.throws(() => f.save(scope, daily), { status: 400 });
  f.db.exec('DELETE FROM users WHERE id=1');
  assert.deepEqual(f.list(scope), []);
});

test('separate database connections race a delayed schedule exactly once and coalesce outages', async t => {
  const calls = [];
  const gate = Promise.withResolvers();
  const f = fixture(t, async task => { calls.push(task); await gate.promise; return { thread: 'owned' }; });
  const { id } = f.save(scope, daily);
  const peer = f.connect();
  await f.tick();
  assert.equal(calls.length, 0);
  f.at(due + day * 4);
  const running = f.tick();
  await peer.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].scope, scope);
  assert.equal(calls[0].routine.id, id);
  assert.equal(calls[0].manual, false);
  const state = peer.get(scope, id);
  assert.equal(state.running, true);
  assert.equal(state.nextRun, due + day * 5);
  assert.equal(state.history[0].scheduledAt, due);
  assert.equal(state.history[0].id, calls[0].runId);
  for (const fn of [() => peer.runNow(scope, id), () => peer.save(scope, { ...daily, id }), () => peer.remove(scope, id)])
    assert.throws(fn, { status: 409 });
  gate.resolve();
  await running;
  await peer.tick();
  assert.equal(calls.length, 1);
  const latest = peer.get(scope, id).history[0];
  assert.equal(latest.status, 'completed');
  assert.equal(latest.thread, 'owned');
  assert.equal(latest.manual, false);
  f.db.exec("DELETE FROM agent_threads WHERE id='owned'");
  assert.equal(f.get(scope, id).history[0].thread, null);
  peer.remove(scope, id);
  assert.equal(f.db.prepare('SELECT count(*) n FROM agent_routine_runs').get().n, 0);
});

test('manual start consumes a due slot, preserves paused state and cannot link another workspace', async t => {
  const calls = [];
  const f = fixture(t, async task => {
    calls.push(task);
    return { thread: calls.length === 1 ? 'other' : 'different' };
  });
  const { id } = f.save(scope, daily);
  f.at(due);
  const run = f.runNow(scope, id);
  assert.equal(f.get(scope, id).running, true);
  assert.throws(() => f.runNow(scope, id), { status: 409 });
  await nextTurn();
  await f.tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].runId, run.id);
  assert.equal(calls[0].manual, true);
  assert.equal(f.get(scope, id).nextRun, due + day);
  assert.equal(f.get(scope, id).history[0].thread, null);
  f.setEnabled(scope, id, false);
  for (let i = 0; i < 22; i++) {
    f.runNow(scope, id);
    await nextTurn();
  }
  const state = f.get(scope, id);
  assert.equal(state.enabled, false);
  assert.equal(state.history.length, 20);
  assert.ok(state.history.every(h => !h.thread && h.manual && h.status === 'completed'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM agent_routine_runs').get().n, 20);
});

test('after a crash a lease blocks duplicate execution and late results cannot overwrite interruption', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, () => pending.promise);
  const { id } = f.save(scope, daily);
  f.at(due);
  const first = f.tick();
  const executions = [];
  const restarted = f.connect(async task => { executions.push(task); return { thread: 'owned' }; });
  f.at(due + 30 * 60000);
  await restarted.tick();
  assert.throws(() => restarted.runNow(scope, id), { status: 409 });
  f.at(due + 31 * 60000);
  await restarted.tick();
  assert.equal(restarted.get(scope, id).history[0].status, 'interrupted');
  assert.equal(executions.length, 0);
  pending.resolve({ thread: 'owned' });
  await first;
  assert.equal(restarted.get(scope, id).history[0].thread, null);
  f.at(due + day);
  await restarted.tick();
  assert.equal(executions.length, 1);
  assert.equal(restarted.get(scope, id).failures, 0);
});

test('authorization failures pause immediately, other errors are bounded and never expose raw exceptions', async t => {
  let reason;
  const f = fixture(t, async () => {
    if (reason) throw Object.assign(new Error('Access denied.'), { status: reason });
    throw new Error('private provider payload');
  });
  const { id } = f.save(scope, daily);
  for (let i = 0; i < 4; i++) {
    f.at(due + day * i);
    await f.tick();
  }
  const state = f.get(scope, id);
  assert.equal(state.enabled, false);
  assert.equal(state.history.length, 3);
  assert.equal(state.failures, 3);
  assert.doesNotMatch(JSON.stringify(state), /private provider payload/);
  for (reason of [401, 403, 404]) {
    const next = f.setEnabled(scope, id, true).nextRun;
    f.at(next);
    await f.tick();
    const paused = f.get(scope, id);
    assert.equal(paused.enabled, false);
    assert.equal(paused.failures, 1);
    assert.equal(paused.history[0].error, 'Access denied.');
  }
});

test('polling and manual calls share global and per-user capacity, shutdown signals executors', async t => {
  const calls = [];
  const f = fixture(t, async task => {
    calls.push(task);
    await new Promise(resolve => task.signal.addEventListener('abort', resolve, { once: true }));
  });
  const tasks = [];
  for (let uid = 1; uid <= 4; uid++) for (let i = 0; i < 3; i++) {
    const user = { ...scope, uid };
    tasks.push({ user, id: f.save(user, daily).id });
  }
  f.at(due);
  f.start();
  f.start();
  await nextTurn();
  assert.equal(calls.length, 6);
  for (const uid of [1, 2, 3]) assert.equal(calls.filter(t => t.scope.uid === uid).length, 2);
  assert.throws(() => f.runNow(tasks.at(-1).user, tasks.at(-1).id), { status: 429 });
  await f.stop();
  assert.ok(calls.every(t => t.signal.aborted));
  assert.equal(f.get(scope, tasks[0].id).history[0].status, 'failed');
});

for (const mode of ['grok', 'hermes']) {
  test(mode + ' preserves review links and pauses for user action, including after an uncertain remote failure', async t => {
    const outcomes = [{ thread: 'owned', review: true }, { thread: 'owned' },
      { thread: 'owned', error: 'No callback', status: 502 }];
    const f = fixture(t, async () => outcomes.shift());
    const { id } = f.save(scope, { ...daily, settings: { mode } });
    f.at(due);
    await f.tick();
    const review = f.get(scope, id);
    assert.equal(review.enabled, false);
    assert.equal(review.history[0].status, 'review');
    assert.equal(review.history[0].thread, 'owned');
    assert.equal(review.history[0].error, null);
    assert.equal(review.failures, 0);
    f.at(due + day);
    await f.tick();
    assert.equal(outcomes.length, 2);
    const resumed = f.setEnabled(scope, id, true);
    f.at(resumed.nextRun);
    await f.tick();
    assert.equal(f.get(scope, id).history[0].status, 'completed');
    assert.equal(f.get(scope, id).enabled, true);

    f.runNow(scope, id);
    await nextTurn();
    const failed = f.get(scope, id);
    assert.equal(failed.history[0].status, 'failed');
    assert.equal(failed.history[0].error, 'No callback');
    assert.equal(failed.history[0].thread, 'owned');
    assert.equal(failed.failures, 1);
    assert.equal(failed.enabled, false);
    f.at(due + 5 * day);
    await f.tick();
    assert.equal(f.get(scope, id).history.length, 3);
  });

  test(mode + ' pauses on a lost claim even if the pending worker later returns successfully', async t => {
    const pending = Promise.withResolvers();
    const f = fixture(t, () => pending.promise);
    const { id } = f.save(scope, { ...daily, settings: { mode } });
    f.at(due);
    const running = f.tick();
    let replays = 0;
    const restarted = f.connect(async () => { replays++; });
    f.at(due + day);
    await restarted.tick();
    pending.resolve({ thread: 'owned' });
    await running;
    f.at(due + 2 * day);
    await restarted.tick();
    const state = restarted.get(scope, id);
    assert.equal(state.enabled, false);
    assert.equal(state.history[0].status, 'interrupted');
    assert.equal(state.history[0].thread, null);
    assert.equal(replays, 0);
  });
}
