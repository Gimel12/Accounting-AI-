import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createClientAiAccess, budgetDay } from '../server/client-ai-access.js';

test('daily AI reservations share one budget across books, expire, and commit a single reply', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('../server/access.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO users(username,role,password_hash) VALUES('test','client','unused'); CREATE TABLE replies(request_id TEXT PRIMARY KEY)");
    let now = Date.parse('2026-04-21T16:00:00Z');
    const keys = new Map([[10,'tenant-A'],[20,'tenant-B']]);
    const atomic = fn => {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    };
    const a = createClientAiAccess(db, atomic, (userId, bid) => userId === 1 ? keys.get(bid) ?? null : null, () => now);
    const configure = patch => atomic(() => a.configure(1, patch, value => value));
    const isStatus = status => e => e.status === status;
    configure({provider:'local',model:'unit-model',effort:null,dailyLimit:1});
    const first = a.reserve(1,10,'req-first');
    assert.equal(first.provider, 'local');
    assert.equal(a.status(1).remaining, 0);
    assert.throws(() => a.reserve(1,10,'req-first'), isStatus(409));
    assert.throws(() => a.reserve(1,20,'req-other'), isStatus(429));
    assert.throws(() => a.reserve(1,20,'req-first'), isStatus(409));
    assert.throws(() => a.reserve(1,30,'req-other'), isStatus(403));
    assert.equal(a.release(first), true);
    assert.equal(a.status(1).remaining, 1);
    const retry = a.reserve(1,10,'req-first');
    assert.notEqual(retry.leaseId, first.leaseId);
    assert.equal(a.finish(first), false);
    assert.equal(a.release(first), false);
    assert.throws(() => a.finish(retry, store => {store.exec("INSERT INTO replies VALUES('bad')"); throw new Error('rollback');}), /rollback/);
    assert.equal(db.prepare('SELECT count(*) n FROM replies').get().n, 0);
    assert.equal(a.finish(retry, store => store.prepare('INSERT INTO replies VALUES(?)').run(retry.requestId)), true);
    assert.equal(a.finish(retry), false);
    assert.equal(a.reserve(1,10,'req-first').state, 'completed');
    assert.equal(a.release(retry), false);
    assert.equal(a.status(1).usedToday, 1);

    configure({dailyLimit:null});
    const disabled = a.reserve(1,20,'req-disable');
    configure({dailyLimit:0});
    assert.equal(a.finish(disabled), false);
    assert.equal(a.release(disabled), true);
    assert.throws(() => a.reserve(1,10,'req-zero'), isStatus(429));
    configure({dailyLimit:2});
    const expired = a.reserve(1,20,'req-expires');
    now += 16 * 60 * 1000;
    const replacement = a.reserve(1,20,'req-expires');
    assert.equal(a.finish(expired), false);
    assert.equal(a.release(expired), false);
    keys.set(20, 'a-different-business-after-restore');
    assert.equal(a.finish(replacement), false);
    assert.throws(() => a.reserve(1,20,'req-expires'), isStatus(409));
    a.release(replacement);
    now = Date.parse(a.status(1).resetAt);
    assert.equal(a.status(1).usedToday, 0);
    assert.equal(a.status(1).remaining, 2);
    assert.equal(a.reserve(1,10,'req-first').state, 'completed');
    assert.throws(() => configure({dailyLimit:-1}), isStatus(400));
    assert.throws(() => configure({dailyLimit:1.5}), isStatus(400));
    configure({provider:null,model:null,effort:null});
    assert.throws(() => a.reserve(1,10,'req-off'), isStatus(403));
  } finally { db.close(); }
});

test('AI daily limits reset at New York midnight on both daylight-saving transitions', () => {
  assert.equal(budgetDay(Date.parse('2026-03-08T05:01:00Z')).resetAt, '2026-03-09T04:00:00.000Z');
  assert.equal(budgetDay(Date.parse('2026-11-01T04:01:00Z')).resetAt, '2026-11-02T05:00:00.000Z');
});
