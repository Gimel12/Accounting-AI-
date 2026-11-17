// Undo across a restart of the app. The assistant counts changes to the books to know whether
// anything else moved since its own edit; that count starts over when the app restarts, so
// nothing from before a restart may be offered for undo afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { startServer } from './helpers.js';
import { startMockClaude, GOOD_KEY } from './mock-anthropic.js';

const CSV = ['Date,Description,Amount,Balance', '03/01/2026,MONTHLY SERVICE FEE,-15.00,985.00', '03/05/2026,UBER TRIP HELP.UBER.COM,-40.00,945.00'].join('\n');

test('a change made before a restart is not offered for undo after it', async () => {
  const claude = await startMockClaude();
  const env = { CUADRA_AI_BASE_URL: claude.url, CUADRA_AI_KEY: GOOD_KEY };
  let s = await startServer({ env });
  const data = s.data;
  try {
    const bid = (await s.post('/businesses', { name: 'Restart Co' })).data.id;
    await s.upload(bid, 'march.csv', CSV);
    const [fee, uber] = (await s.call(`/b/${bid}/transactions?sort=date&order=asc`)).data.rows;
    const temp = (await s.post(`/b/${bid}/categories`, { name: 'Temporary', type: 'expense' })).data;
    const chat = (await s.post(`/b/${bid}/assistant/chats`)).data.id;
    // One change, then a question that stays open.
    claude.script({ tools: [{ name: 'update_transaction', input: { id: fee.id, note: 'by the assistant' } }, { name: 'delete_category', input: { id: temp.id } }] });
    const asked = await s.stream(`/b/${bid}/assistant/chats/${chat}/messages`, { text: 'note the fee, delete Temporary' });
    const card = asked.chat.items.find((i) => i.status === 'ask');
    assert.ok(card);

    await s.stop({ keep: true });
    s = await startServer({ env, data });
    // The question survived the restart. Meanwhile the person makes exactly one change of their own.
    assert.equal((await s.call(`/b/${bid}/assistant/chats/${chat}`)).data.waiting, true);
    await s.patch(`/b/${bid}/transactions/${uber.id}`, { note: 'by a person, after the restart' });
    claude.script({ text: 'Deleted.' });
    const done = await s.stream(`/b/${bid}/assistant/chats/${chat}/confirm`, { decisions: { [card.id]: true } });
    assert.equal(done.chat.items.find((i) => i.id === card.id).status, 'ok');
    assert.equal(done.chat.canUndo, false, 'the backup predates the restart and the person\'s change');
    assert.equal((await s.post(`/b/${bid}/assistant/chats/${chat}/undo`)).status, 409);
    const rows = (await s.call(`/b/${bid}/transactions?sort=date&order=asc`)).data.rows;
    assert.equal(rows[1].note, 'by a person, after the restart'); assert.equal(rows[0].note, 'by the assistant');
    assert.equal(claude.requests.filter((r) => r.key !== GOOD_KEY).length, 0);
  } finally {
    await s.stop({ keep: true }); await claude.stop(); rmSync(data, { recursive: true, force: true });
  }
});
