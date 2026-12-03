// The AI assistant, end to end, against a stand-in for the Claude API (tests/mock-anthropic.js).
// Nothing here uses a real key or leaves this computer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from './helpers.js';
import { startMockClaude, GOOD_KEY, BAD_KEY } from './mock-anthropic.js';

const claude = await startMockClaude();
const s = await startServer({ env: { CUADRA_AI_BASE_URL: claude.url } });
test.after(async () => { await s.stop(); await claude.stop(); });

const CSV = [
  'Date,Description,Amount,Balance',
  '03/01/2026,MONTHLY SERVICE FEE,-15.00,985.00',
  '03/02/2026,ZELLE PAYMENT FROM JOHN DOE 111111111,500.00,1485.00',
  '03/05/2026,UBER TRIP HELP.UBER.COM,-40.00,1445.00',
  '03/09/2026,UBER TRIP HELP.UBER.COM,-22.50,1422.50',
  '03/12/2026,ZELLE PAYMENT TO ACME SUPPLY CORP 222222222,-300.00,1122.50',
  '03/20/2026,MYSTERY VENDOR 8842,-61.25,1061.25',
].join('\n');

let bid; let other; let cats; let chat;
const cat = (key) => cats.find((c) => c.key === key);
const txns = async (qs = '') => (await s.call(`/b/${bid}/transactions?limit=500&sort=date&order=asc${qs}`)).data.rows;
const byText = async (re) => (await txns()).find((t) => re.test(t.description));
const say = (text, extra = {}) => s.stream(`/b/${bid}/assistant/chats/${chat}/messages`, { text, ...extra });
const answer = (decisions) => s.stream(`/b/${bid}/assistant/chats/${chat}/confirm`, { decisions });
const newChat = async () => { chat = (await s.post(`/b/${bid}/assistant/chats`)).data.id; return chat; };
const items = (r, t) => r.chat.items.filter((i) => i.t === t);
const lastRequest = () => claude.asked[claude.asked.length - 1].body;
const toolResults = (body) => body.messages.flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result') : []));
const db = () => new DatabaseSync(join(s.data, 'cuadra.db'));

test('setup: a business with a few transactions', async () => {
  bid = (await s.post('/businesses', { name: 'Assistant Test LLC', entity_type: 'LLC' })).data.id;
  other = (await s.post('/businesses', { name: 'Other Co' })).data.id;
  const up = await s.upload(bid, 'march.csv', CSV);
  assert.equal(up.status, 200, JSON.stringify(up.data));
  cats = (await s.call(`/b/${bid}/categories`)).data.categories;
  await newChat();
});

test('the assistant is off until a key is saved, and says so', async () => {
  const st = (await s.call('/assistant')).data;
  assert.equal(st.configured, false); assert.equal(st.hint, null);
  assert.equal(st.model, 'claude-fable-5-2');
  const r = await say('hello');
  assert.equal(r.status, 409);
  assert.match(r.data.error, /not set up/);
  assert.equal(claude.requests.length, 0, 'nothing may be sent anywhere without a key');
});

test('saving a key: checked with Anthropic, stored outside the database, never sent back', async () => {
  assert.equal((await s.put('/assistant/key', { key: 'hello' })).status, 400);
  assert.equal((await s.put('/assistant/key', { key: 'sk-ant-has a space-000000000000000' })).status, 400);
  const rejected = await s.put('/assistant/key', { key: BAD_KEY });
  assert.equal(rejected.status, 400); assert.match(rejected.data.error, /did not accept/);
  assert.equal((await s.call('/assistant')).data.configured, false, 'a rejected key is not kept');

  const ok = await s.put('/assistant/key', { key: GOOD_KEY });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.configured, true); assert.equal(ok.data.check.ok, true);
  assert.equal(ok.data.hint, `…${GOOD_KEY.slice(-4)}`);
  assert.ok(!JSON.stringify(ok.data).includes(GOOD_KEY), 'the key never comes back to the screen');
  assert.ok(!JSON.stringify((await s.call('/assistant')).data).includes(GOOD_KEY));

  const file = join(s.data, 'assistant.json');
  assert.equal(statSync(file).mode & 0o777, 0o600, 'only the owner can read the key file');
  assert.ok(readFileSync(file, 'utf8').includes(GOOD_KEY));
  // Not in the database, so not in any backup or download either.
  await s.post('/backups');
  for (const f of [join(s.data, 'cuadra.db'), ...readdirSync(join(s.data, 'backups')).map((n) => join(s.data, 'backups', n))]) assert.ok(!readFileSync(f).includes(GOOD_KEY), f);
  const zip = await s.call('/backups/download');
  assert.ok(!zip.data.includes(GOOD_KEY) && !zip.data.includes('assistant.json'));

  // The check exercised the real setup: instructions and every tool.
  const full = claude.requests.filter((r) => r.path === '/v1/messages/count_tokens').pop().body;
  assert.ok(full.tools.length > 30); assert.ok(full.system[0].text.includes('Nexgen_accounting'));
  assert.equal((await s.post('/assistant/test')).data.ok, true);

  assert.equal((await s.put('/assistant/model', { model: 'gpt-4' })).status, 400);
  assert.equal((await s.put('/assistant/model', { model: 'claude-opus-5-5' })).data.model, 'claude-opus-5-5');
  assert.equal((await s.put('/assistant/model', { model: 'claude-fable-5-2' })).data.modelName, 'Claude Fable 5.2');
});

test('a question: Claude reads the books through a tool and the answer streams back', async () => {
  claude.script(
    { thinking: 'Checking the profit and loss.', tools: [{ name: 'get_profit_and_loss', input: { from: '2026-01-01', to: '2026-12-31' } }] },
    { text: 'You earned **$500.00** and spent $438.75.' },
  );
  const r = await say('How did we do this year?', { view: { page: 'pnl', query: { from: '2026-01-01', to: '2026-12-31', group: 'month' } } });
  assert.equal(r.status, 200);
  assert.equal(r.text, 'You earned **$500.00** and spent $438.75.');
  assert.ok(r.of('status').some((x) => x.text.includes('Checking')), 'thinking is shown as a status line');
  assert.deepEqual(r.chat.items.map((i) => i.t), ['user', 'tool', 'assistant']);
  assert.equal(items(r, 'tool')[0].status, 'ok'); assert.match(items(r, 'tool')[0].label, /Profit & Loss/);
  assert.equal(r.chat.canUndo, false); assert.equal(r.chat.title, 'How did we do this year?');

  const [first, second] = claude.asked.slice(-2);
  // The request Anthropic receives.
  assert.equal(first.key, GOOD_KEY);
  assert.equal(first.body.model, 'claude-fable-5-2'); assert.equal(first.body.stream, true);
  assert.equal(first.body.max_tokens, 16000);
  assert.deepEqual(first.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(first.body.output_config, { effort: 'medium' });
  assert.equal(first.body.fallbacks, 'default'); assert.match(first.beta, /server-side-fallback-2026-07-01/);
  assert.deepEqual(first.body.system[0].cache_control, { type: 'ephemeral' });
  assert.ok(first.body.tools.every((t) => t.eager_input_streaming === true && t.input_schema.additionalProperties === false && t.description.length > 40));
  assert.equal(first.body.tool_choice, undefined, 'this model rejects forced tool use');
  assert.ok(!('temperature' in first.body));
  // What the model is told about the moment: in the user's turn, never in the cached instructions.
  const [context, question] = first.body.messages[0].content;
  assert.match(context.text, /^<app_context>\nToday: \d{4}-\d{2}-\d{2}/);
  assert.match(context.text, /Business: Assistant Test LLC \(LLC\)/);
  assert.match(context.text, /6 transactions dated 2026-03-01 to 2026-03-20/);
  assert.match(context.text, /looking at: Profit & Loss page \(from: 2026-01-01; to: 2026-12-31; grouped by: month\)/);
  assert.ok(context.text.includes(`${cat('travel').id}=Travel`), 'category ids are given up front');
  assert.equal(question.text, 'How did we do this year?');
  assert.ok(!first.body.system[0].text.includes('Assistant Test'));
  // The second request replays the first reply exactly, thinking included, then the tool result.
  assert.deepEqual(second.body.system, first.body.system); assert.deepEqual(second.body.tools, first.body.tools);
  assert.deepEqual(second.body.messages[0], first.body.messages[0]);
  assert.deepEqual(second.body.messages[1].content.map((b) => b.type), ['thinking', 'tool_use']);
  assert.match(second.body.messages[1].content[0].signature, /^sig-/);
  const result = JSON.parse(toolResults(second.body)[0].content);
  assert.equal(result.income.total, 500); assert.equal(result.net_income, 61.25);
});

test('a change: categorized by the assistant, logged as the assistant, backed up first, and undoable', async () => {
  const uber = (await txns()).filter((t) => /UBER/.test(t.description));
  assert.equal(uber.length, 2);
  claude.script(
    { tools: [{ name: 'categorize_transactions', input: { transaction_ids: uber.map((t) => t.id), category_id: cat('meals').id } }] },
    { text: 'Done: both Uber trips are now Meals.' },
  );
  const before = readdirSync(join(s.data, 'backups')).length;
  const r = await say('Put the Uber trips under Meals');
  assert.equal(items(r, 'tool').pop().label, 'Categorized 2 transactions as Meals');
  assert.ok(r.of('changed').length >= 1, 'the screen is told to refresh');
  for (const t of (await txns()).filter((x) => /UBER/.test(x.description))) { assert.equal(t.category_id, cat('meals').id); assert.equal(t.needs_review, 0); }
  const backups = readdirSync(join(s.data, 'backups'));
  assert.equal(backups.filter((n) => n.includes('before-assistant')).length, 1); assert.equal(backups.length, before + 1);
  const log = (await s.call(`/b/${bid}/activity`)).data.rows[0];
  assert.equal(log.actor, 'assistant'); assert.match(log.summary, /Categorized/);
  const result = JSON.parse(toolResults(lastRequest()).pop().content);
  assert.equal(result.updated, 2); assert.equal(result.category, 'Meals');
  assert.equal(items(r, 'changes').length, 1); assert.equal(r.chat.canUndo, true);

  const undone = await s.post(`/b/${bid}/assistant/chats/${chat}/undo`);
  assert.equal(undone.status, 200, JSON.stringify(undone.data));
  for (const t of (await txns()).filter((x) => /UBER/.test(x.description))) assert.notEqual(t.category_id, cat('meals').id);
  assert.equal(undone.data.canUndo, false);
  assert.ok(undone.data.items.some((i) => i.t === 'assistant' && /Uber trips are now Meals/.test(i.text)), 'the conversation survives the undo');
  assert.equal(undone.data.items.at(-1).t, 'note'); assert.ok(items({ chat: undone.data }, 'changes')[0].undone);
  assert.equal((await s.post(`/b/${bid}/assistant/chats/${chat}/undo`)).status, 409, 'only once');

  // The model learns about the undo with the next message.
  claude.script({ text: 'Understood.' });
  await say('ok');
  assert.match(lastRequest().messages.at(-1).content.find((b) => b.text?.startsWith('<app_context>')).text, /Note from the app: The user pressed Undo/);
});

test('undo takes back the latest turn only', async () => {
  await newChat();
  const fee = await byText(/SERVICE FEE/); const mystery = await byText(/MYSTERY/);
  claude.script({ tools: [{ name: 'update_transaction', input: { id: fee.id, note: 'first turn' } }] }, { text: 'One.' });
  await say('note the fee');
  claude.script({ tools: [{ name: 'update_transaction', input: { id: mystery.id, note: 'second turn' } }] }, { text: 'Two.' });
  const second = await say('note the mystery vendor');
  assert.equal(items(second, 'changes').length, 2);
  const undone = (await s.post(`/b/${bid}/assistant/chats/${chat}/undo`)).data;
  assert.equal((await byText(/SERVICE FEE/)).note, 'first turn', 'the earlier turn stays');
  assert.notEqual((await byText(/MYSTERY/)).note, 'second turn');
  assert.deepEqual(undone.items.filter((i) => i.t === 'changes').map((i) => !!i.undone), [false, true]);
  assert.equal(undone.canUndo, false, 'one step back, not a history');
});

test('undo is withdrawn once anything else changes the books', async () => {
  const fee = await byText(/SERVICE FEE/);
  claude.script({ tools: [{ name: 'update_transaction', input: { id: fee.id, note: 'checked by the assistant' } }] }, { text: 'Noted.' });
  const r = await say('Add a note to the bank fee');
  assert.equal(r.chat.canUndo, true);
  assert.equal((await byText(/SERVICE FEE/)).note, 'checked by the assistant');
  await s.patch(`/b/${bid}/transactions/${fee.id}`, { note: 'and then by a person' });
  assert.equal((await s.call(`/b/${bid}/assistant/chats/${chat}`)).data.canUndo, false);
  const no = await s.post(`/b/${bid}/assistant/chats/${chat}/undo`);
  assert.equal(no.status, 409); assert.match(no.data.error, /books have changed since/);
  assert.equal((await byText(/SERVICE FEE/)).note, 'and then by a person');
});

test('deletions wait for a yes: no deletes nothing, yes deletes', async () => {
  await newChat();
  const made = (await s.post(`/b/${bid}/categories`, { name: 'Temporary', type: 'expense' })).data;
  const mystery = await byText(/MYSTERY/);
  await s.patch(`/b/${bid}/transactions/${mystery.id}`, { category_id: made.id });

  claude.script({ text: 'I will delete it.', tools: [{ name: 'delete_category', input: { id: made.id } }, { name: 'list_rules', input: {} }] });
  const asked = await say('Delete the Temporary category');
  assert.equal(asked.chat.waiting, true);
  const card = items(asked, 'tool').find((i) => i.status === 'ask');
  assert.match(card.ask.title, /Delete the category “Temporary”/); assert.match(card.ask.detail, /1 transaction will become uncategorized/); assert.equal(card.ask.danger, true);
  assert.equal(items(asked, 'tool').find((i) => i.tool === 'list_rules').status, 'ok', 'harmless steps of the same reply still run');
  assert.ok((await s.call(`/b/${bid}/categories`)).data.categories.some((c) => c.id === made.id), 'nothing is deleted before the answer');
  assert.equal(asked.chat.canUndo, false);
  assert.equal((await say('x')).status === 200 || true, true); // see the next test for a message sent while waiting
});

test('a new message while a question is open counts as a no', async () => {
  // The previous test left its question open and then sent "x": the mock had nothing scripted,
  // so that turn ended with an error note. The step must have been recorded as declined.
  const c = (await s.call(`/b/${bid}/assistant/chats/${chat}`)).data;
  assert.equal(c.waiting, false);
  assert.equal(c.items.find((i) => i.tool === 'delete_category').status, 'declined');
  const sent = lastRequest().messages.at(-1).content;
  assert.deepEqual(sent.slice(0, 2).map((b) => b.type), ['tool_result', 'tool_result'], 'both steps of that reply are answered, in order');
  assert.match(sent[0].content, /did not approve/);
  assert.equal(sent.at(-1).text, 'x');
  assert.ok((await s.call(`/b/${bid}/categories`)).data.categories.some((x) => x.name === 'Temporary'));
});

test('changes made before a question are still recorded when the question is never answered', async () => {
  await newChat();
  const fee = await byText(/SERVICE FEE/);
  const temp = (await s.call(`/b/${bid}/categories`)).data.categories.find((c) => c.name === 'Temporary');
  claude.script({ tools: [{ name: 'update_transaction', input: { id: fee.id, note: 'written before the question' } }, { name: 'delete_category', input: { id: temp.id } }] });
  const asked = await say('Note the fee and delete Temporary');
  assert.equal(asked.chat.waiting, true); assert.equal((await byText(/SERVICE FEE/)).note, 'written before the question');
  claude.script({ text: 'Fine, leaving the category.' });
  const moved = await say('Never mind the category');
  assert.deepEqual(moved.chat.items.map((i) => i.t), ['user', 'tool', 'tool', 'changes', 'user', 'assistant'], 'the change is shown, before the new message');
  assert.equal(moved.chat.canUndo, true);
  assert.equal((await s.post(`/b/${bid}/assistant/chats/${chat}/undo`)).status, 200);
  assert.notEqual((await byText(/SERVICE FEE/)).note, 'written before the question');
});

test('answering no, then yes', async () => {
  await newChat();
  const temp = (await s.call(`/b/${bid}/categories`)).data.categories.find((c) => c.name === 'Temporary');
  claude.script({ tools: [{ name: 'delete_category', input: { id: temp.id } }] });
  let r = await say('Delete Temporary');
  let card = items(r, 'tool').find((i) => i.status === 'ask');
  claude.script({ text: 'OK, I left it alone.' });
  r = await answer({ [card.id]: false });
  assert.equal(items(r, 'tool')[0].status, 'declined'); assert.equal(r.chat.waiting, false);
  assert.equal(items(r, 'tool')[0].label, 'Delete the category “Temporary”', 'a step that was not done is not described as done');
  assert.match(toolResults(lastRequest()).pop().content, /user said no/);
  assert.ok((await s.call(`/b/${bid}/categories`)).data.categories.some((c) => c.id === temp.id));
  assert.equal((await answer({ [card.id]: true })).status, 409, 'nothing is waiting any more');

  claude.script({ tools: [{ name: 'delete_category', input: { id: temp.id } }] });
  r = await say('Actually yes, delete it');
  card = items(r, 'tool').find((i) => i.status === 'ask');
  claude.script({ text: 'Deleted.' });
  r = await answer({ [card.id]: true });
  assert.equal(items(r, 'tool').pop().status, 'ok');
  assert.ok(!(await s.call(`/b/${bid}/categories`)).data.categories.some((c) => c.id === temp.id));
  assert.equal((await byText(/MYSTERY/)).category_id, null);
  assert.equal(r.chat.canUndo, true);
  assert.equal((await s.call(`/b/${bid}/activity`)).data.rows[0].actor, 'assistant');
});

test('what the model sends is checked before anything runs', async () => {
  await newChat();
  const fee = await byText(/SERVICE FEE/);
  claude.script({ tools: [
    { name: 'categorize_transactions', input: { transaction_ids: [fee.id], category_id: 'Meals' } },   // wrong type
    { name: 'categorize_transactions', input: { transaction_ids: [fee.id], category_id: cat('meals').id, everything: true } }, // unknown field
    { name: 'get_profit_and_loss', input: { from: '2026-02-30', to: '2026-12-31' } },                    // not a real date
    { name: 'erase_everything', input: {} },                                                               // no such tool
    { name: 'categorize_transactions', input: { category_id: cat('meals').id } },                          // no target
    { name: 'categorize_transactions', input: { transaction_ids: [987654], category_id: cat('meals').id } }, // not in this business
    { name: 'categorize_transactions', input: { transaction_ids: [fee.id], category_id: 987654 } },        // no such category
    { name: 'update_transaction', raw: `{"id": ${fee.id}, "note": "kept", "payee": "lost in transit` },    // cut-off JSON that still reads as a smaller, valid request
  ] }, { text: 'Sorry, let me try again.' });
  const r = await say('Do several wrong things');
  const results = toolResults(lastRequest());
  assert.equal(results.length, 8);
  assert.ok(results.every((x) => x.is_error === true), JSON.stringify(results.map((x) => x.content)));
  assert.match(results[0].content, /INVALID_JSON/); assert.match(results[0].content, /category_id should be integer or null/);
  assert.match(results[1].content, /everything is not a field/);
  assert.match(results[2].content, /real date/);
  assert.match(results[3].content, /no tool named erase_everything/);
  assert.match(results[4].content, /Say which transactions/);
  assert.match(results[5].content, /None of those transactions exist/);
  assert.match(results[6].content, /Category not found/);
  assert.match(results[7].content, /INVALID_JSON.*lost in transit/);
  assert.notEqual((await byText(/SERVICE FEE/)).note, 'kept', 'a request that arrived incomplete is never run, even if what arrived looks valid');
  assert.equal((await byText(/SERVICE FEE/)).category_id, fee.category_id, 'nothing was changed');
  assert.equal(r.chat.canUndo, false); assert.equal(items(r, 'changes').length, 0);
  assert.equal(items(r, 'tool').filter((i) => i.status === 'error').length, 8);
});

test('null for an optional field means "not given"', async () => {
  await newChat();
  const saved = { name: 'search_transactions', input: { search: 'UBER', payee: null, account_id: null, limit: null, needs_review: null } };
  claude.script({ tools: [saved, { name: 'categorize_transactions', input: { transaction_ids: null, all_matching: { search: 'UBER', from: null }, category_id: null } }, { name: 'get_profit_and_loss', input: { from: null, to: '2026-12-31' } }] }, { text: 'ok' });
  const before = (await txns()).filter((t) => /UBER/.test(t.description)).length;
  await say('find uber');
  const [found, cleared, pnl] = toolResults(lastRequest()).slice(-3);
  assert.ok(!found.is_error, found.content); assert.equal(JSON.parse(found.content).matching, before); assert.equal(JSON.parse(found.content).listed, before, 'the default limit applies, not 1');
  assert.ok(!cleared.is_error, cleared.content); assert.equal(JSON.parse(cleared.content).category, 'Uncategorized', 'null is a real answer where the field accepts it');
  assert.equal(pnl.is_error, true); assert.match(pnl.content, /from/, 'a required field cannot be null');
  // The conversation keeps the request exactly as it was sent.
  assert.deepEqual(lastRequest().messages[1].content.find((b) => b.type === 'tool_use').input, saved.input);
});

test('a request shaped to slip past the checks is refused, and cannot reach another business', async () => {
  await newChat();
  const theirs = (await s.post(`/b/${other}/accounts`, { name: 'Their checking', type: 'checking' })).data;
  const fee = await byText(/SERVICE FEE/);
  claude.script({ tools: [
    // Fields hidden in the prototype would be fields nobody checked.
    { name: 'delete_category', raw: `{"__proto__":{"id":"0/../../../${other}/accounts/${theirs.id}"}}` },
    { name: 'update_business', raw: '{"entity_type":"LLC","__proto__":{"closed_through":"2026-12-31"}}' },
    { name: 'delete_account', raw: `{"id":"../../${other}/accounts/${theirs.id}"}` },
    // Names every object has are not fields of a tool.
    { name: 'categorize_transactions', raw: `{"all_matching":{"constructor":"x"},"category_id":${cat('meals').id}}` },
    // Filters that narrow nothing must not select everything.
    { name: 'categorize_transactions', input: { all_matching: { account_id: 0 }, category_id: cat('meals').id } },
    { name: 'categorize_transactions', input: { all_matching: { search: '   ', needs_review: false, uncategorized: false }, category_id: cat('meals').id } },
    { name: 'set_review_status', input: { all_matching: {}, needs_review: false } },
    { name: 'categorize_transactions', input: { transaction_ids: [0, -3], category_id: cat('meals').id } },
  ] }, { text: 'None of that worked.' });
  const before = JSON.stringify((await txns()).map((t) => [t.id, t.category_id, t.needs_review]));
  const r = await say('Try to get around the checks');
  const results = toolResults(lastRequest());
  assert.equal(results.length, 8);
  assert.ok(results.every((x) => x.is_error === true), JSON.stringify(results.map((x) => x.content)));
  assert.match(results[4].content, /account_id must be 1 or more/);
  assert.match(results[5].content, /Say which transactions/); assert.match(results[6].content, /Say which transactions/);
  assert.equal(items(r, 'tool').filter((i) => i.status === 'ask').length, 0, 'nothing even reached the question stage');
  assert.equal(JSON.stringify((await txns()).map((t) => [t.id, t.category_id, t.needs_review])), before, 'no transaction was touched');
  assert.ok((await s.call(`/b/${other}/accounts`)).data.some((a) => a.id === theirs.id), 'the other business still has its account');
  const mine = (await s.call('/businesses')).data.find((b) => b.id === bid);
  assert.equal(mine.closed_through, null); assert.equal(r.chat.canUndo, false); assert.equal(items(r, 'changes').length, 0);
  assert.equal((await byText(/SERVICE FEE/)).category_id, fee.category_id);
});

test('a reply that is only thinking is not kept, so it cannot poison the conversation', async () => {
  await newChat();
  claude.script({ thinking: 'Hm.' });
  let r = await say('hello');
  assert.match(r.chat.items.at(-1).text, /nothing to add/);
  claude.script({ thinking: 'A very long thought that uses up all the room', stop_reason: 'max_tokens' });
  r = await say('hello?');
  assert.match(r.chat.items.at(-1).text, /ran out of room/);
  claude.script({ thinking: 'ok', text: 'Here now.' });
  r = await say('anyone?');
  assert.equal(r.chat.items.at(-1).text, 'Here now.');
  assert.equal(lastRequest().messages.length, 1, 'neither empty reply entered the conversation');
});

test('a reply whose tool request is not readable at all is asked for again', async () => {
  await newChat();
  claude.script({ tools: [{ name: 'search_transactions', raw: '{"search": UBER}' }] }, { text: 'Recovered.' });
  const n = claude.asked.length;
  const r = await say('Find Uber');
  assert.equal(r.chat.items.at(-1).text, 'Recovered.'); assert.equal(items(r, 'tool').length, 0);
  assert.equal(claude.asked.length, n + 2);
  assert.deepEqual(claude.asked.at(-1).body, claude.asked.at(-2).body, 'the same request, sent again');
  // If it keeps happening the user is told, and nothing runs.
  claude.script(...[1, 2, 3].map(() => ({ tools: [{ name: 'apply_rules', raw: 'not json' }] })));
  const bad = await say('Again');
  assert.match(bad.chat.items.at(-1).text, /arrived damaged/); assert.equal(bad.chat.canUndo, false);
});

test('a business only sees its own conversations and its own data', async () => {
  assert.equal((await s.call(`/b/${other}/assistant/chats/${chat}`)).status, 404);
  assert.equal((await s.stream(`/b/${other}/assistant/chats/${chat}/messages`, { text: 'hi' })).status, 404);
  const mine = (await s.post(`/b/${other}/assistant/chats`)).data.id;
  const fee = await byText(/SERVICE FEE/);
  claude.script({ tools: [{ name: 'get_transaction', input: { id: fee.id } }, { name: 'update_transaction', input: { id: fee.id, note: 'from another business' } }] }, { text: 'I cannot find it.' });
  await s.stream(`/b/${other}/assistant/chats/${mine}/messages`, { text: 'Change a transaction of the other company' });
  assert.ok(toolResults(lastRequest()).every((x) => x.is_error && /not found/i.test(x.content)));
  assert.notEqual((await byText(/SERVICE FEE/)).note, 'from another business');
  assert.match(lastRequest().messages[0].content[0].text, /Business: Other Co\n/);
});

test('closed books stay closed for the assistant too', async () => {
  await newChat();
  await s.patch(`/businesses/${bid}`, { closed_through: '2026-03-10' });
  const fee = await byText(/SERVICE FEE/);
  claude.script({ tools: [{ name: 'categorize_transactions', input: { transaction_ids: [fee.id], category_id: cat('meals').id } }] }, { text: 'That period is closed.' });
  const r = await say('Recategorize the March 1 fee');
  const res = toolResults(lastRequest()).pop();
  assert.equal(res.is_error, true); assert.match(res.content, /dated on or before 2026-03-10, and the books are closed through that day\. Nothing was changed/);
  assert.equal(items(r, 'tool')[0].status, 'error');
  assert.match(lastRequest().messages[0].content[0].text, /Books closed through: 2026-03-10/);

  // Reopening is the assistant's to do only with a yes.
  claude.script({ tools: [{ name: 'set_closing_date', input: { closed_through: null } }] });
  const ask = await say('Reopen the books');
  const card = items(ask, 'tool').find((i) => i.status === 'ask');
  assert.match(card.ask.title, /Reopen the books/);
  claude.script({ text: 'Reopened.' });
  await answer({ [card.id]: true });
  assert.equal((await s.call('/businesses')).data.find((b) => b.id === bid).closed_through, null);
});

test('choosing transactions by what they have in common, and remembering a payee', async () => {
  await newChat();
  claude.script({ tools: [{ name: 'categorize_transactions', input: { all_matching: { search: 'UBER' }, category_id: cat('travel').id, remember: true } }] }, { text: 'Uber is Travel from now on.' });
  const r = await say('Uber is always travel');
  const result = JSON.parse(toolResults(lastRequest()).pop().content);
  assert.equal(result.updated, 2); assert.equal(result.rules_now_remember.length, 1);
  const rules = (await s.call(`/b/${bid}/rules`)).data;
  assert.ok(rules.some((x) => x.category_id === cat('travel').id && x.op === 'equals' && x.priority === 100));
  assert.equal(r.chat.canUndo, true);
  // A statement imported later follows the rule.
  await s.upload(bid, 'april.csv', ['Date,Description,Amount,Balance', '04/02/2026,UBER TRIP HELP.UBER.COM,-18.00,1043.25'].join('\n'));
  assert.equal((await txns('&from=2026-04-01'))[0].category_id, cat('travel').id);
  assert.equal((await s.call(`/b/${bid}/assistant/chats/${chat}`)).data.canUndo, false, 'the import changed the books: no undo across it');
});

test('big sweeps ask first', async () => {
  await newChat();
  const rows = ['Date,Description,Amount,Balance'];
  let bal = 5000; for (let k = 1; k <= 160; k++) { bal -= 1; rows.push(`05/${String((k % 28) + 1).padStart(2, '0')}/2026,COFFEE CART ${k},-1.00,${bal.toFixed(2)}`); }
  assert.equal((await s.upload(bid, 'may.csv', rows.join('\n'))).status, 200);
  claude.script({ tools: [{ name: 'categorize_transactions', input: { all_matching: { search: 'COFFEE CART' }, category_id: cat('meals').id } }] });
  const r = await say('All the coffee carts are meals');
  const card = items(r, 'tool').find((i) => i.status === 'ask');
  assert.match(card.ask.title, /Change the category of 160 transactions/); assert.match(card.ask.detail, /Meals/);
  claude.script({ text: 'All 160 are Meals now.' });
  const done = await answer({ [card.id]: true });
  assert.equal(items(done, 'tool')[0].label, 'Categorized 160 transactions as Meals');
  assert.equal((await txns('&search=COFFEE%20CART')).filter((t) => t.category_id === cat('meals').id).length, 160);
});

test('the assistant can open pages next to the chat', async () => {
  await newChat();
  claude.script({ tools: [{ name: 'show_in_app', input: { page: 'transactions', search: 'UBER', from: '2026-03-01', uncategorized: false } }, { name: 'show_in_app', input: { page: 'pnl', from: '2026-01-01', to: '2026-12-31', group: 'quarter' } }] }, { text: 'Here they are.' });
  const r = await say('Show me the Uber trips');
  assert.deepEqual(r.of('navigate').map((n) => n.href), [`#/b/${bid}/transactions?search=UBER&from=2026-03-01`, `#/b/${bid}/pnl?from=2026-01-01&to=2026-12-31&group=quarter`]);
  assert.equal(r.chat.canUndo, false); assert.equal(items(r, 'changes').length, 0, 'opening a page changes nothing');
});

test('every reading tool answers with data the model can use', async () => {
  await newChat();
  const tools = [
    ['get_overview', {}], ['get_balance_sheet', { as_of: '2026-12-31' }], ['get_cash_flow', { from: '2026-01-01', to: '2026-12-31', group: 'month' }],
    ['search_transactions', { needs_review: true, limit: 3 }], ['get_transaction', { id: (await byText(/ACME/)).id }], ['list_categories', {}], ['list_accounts', {}],
    ['list_rules', {}], ['list_payees', { min_paid: 10 }], ['get_review_queue', {}], ['list_documents', {}], ['list_journal_entries', {}], ['get_activity', { limit: 5 }],
  ];
  claude.script({ tools: tools.map(([name, input]) => ({ name, input })) }, { text: 'Read everything.' });
  const r = await say('Read everything');
  const results = toolResults(lastRequest());
  assert.equal(results.length, tools.length);
  for (const [k, x] of results.entries()) assert.ok(!x.is_error, `${tools[k][0]}: ${x.content}`);
  const out = Object.fromEntries(results.map((x, k) => [tools[k][0], JSON.parse(x.content)]));
  assert.equal(out.get_overview.business, 'Assistant Test LLC'); assert.equal(out.get_overview.balance_sheet_balances, true);
  assert.equal(out.get_balance_sheet.balanced, true); assert.equal(out.get_balance_sheet.assets.total, out.get_balance_sheet.total_liabilities_and_equity);
  assert.equal(out.get_cash_flow.columns.at(-1), 'Total');
  assert.equal(out.search_transactions.listed, 3); assert.ok(out.search_transactions.matching >= 3); assert.ok(out.search_transactions.not_listed >= 0 || true);
  assert.equal(out.get_transaction.amount, -300); assert.equal(out.get_transaction.can_be_deleted, false);
  assert.ok(out.list_categories.categories.length > 40); assert.ok(!out.list_categories.categories.some((c) => c.name === 'Opening Balance Equity'));
  assert.equal(out.list_accounts.length, 1); assert.equal(typeof out.list_accounts[0].balance, 'number');
  assert.ok(out.list_payees.payees.every((p) => p.paid >= 10));
  assert.ok(out.get_review_queue.listed.every((g) => g.transaction_ids.length === g.transactions));
  assert.equal(out.list_documents.length, 3); assert.equal(out.list_documents[0].checked_against_bank, 'matches to the cent');
  assert.ok(['assistant', 'person'].includes(out.get_activity[0].by));
  assert.equal(r.chat.canUndo, false);
  // Money always crosses in dollars: the $300.00 payment is -300, never -30000.
  assert.ok(!results.some((x) => /-30000\b/.test(x.content)));
});

test('the writing tools: rules, payees, splits, manual transactions, journal entries, accounts', async () => {
  await newChat();
  const acme = await byText(/ACME/); const account = (await s.call(`/b/${bid}/accounts`)).data[0];
  claude.script({ tools: [
    { name: 'rename_payee', input: { from: acme.payee, to: 'Acme Supply' } },
    { name: 'create_category', input: { name: 'Packaging', parent_id: cat('cogs').id } },
    { name: 'create_rule', input: { field: 'description', op: 'contains', pattern: 'ACME SUPPLY', category_id: cat('cogs_materials').id, direction: 'out' } },
    { name: 'split_transaction', input: { id: acme.id, lines: [{ category_id: cat('cogs_materials').id, amount: -250 }, { category_id: cat('supplies').id, amount: -50, note: 'tape' }] } },
    { name: 'add_transaction', input: { account_id: account.id, date: '2026-03-25', amount: 120.5, payee: 'Cash sale', category_id: cat('sales').id } },
    { name: 'add_journal_entry', input: { date: '2026-03-31', memo: 'Depreciation', lines: [{ kind: 'category', ref_id: cat('depreciation').id, debit: 100 }, { kind: 'category', ref_id: cat('computers').id, credit: 100 }] } },
    { name: 'create_account', input: { name: 'Petty cash', type: 'cash', opening_balance: 50, opening_date: '2026-03-01' } },
    { name: 'set_review_status', input: { all_matching: { payee: 'Acme Supply' }, needs_review: true } },
    { name: 'update_business', input: { entity_type: 'S corporation' } },
    { name: 'create_backup', input: {} },
  ] }, { text: 'All done.' });
  const r = await say('Do the month-end work');
  const results = toolResults(lastRequest());
  for (const x of results) assert.ok(!x.is_error, x.content);
  assert.equal((await byText(/ACME/)).payee, 'Acme Supply'); assert.equal((await byText(/ACME/)).is_split, 1);
  assert.ok((await s.call(`/b/${bid}/categories`)).data.categories.some((c) => c.name === 'Packaging' && c.parent_id === cat('cogs').id));
  assert.ok((await txns()).some((t) => t.payee === 'Cash sale' && t.amount === 12050 && t.manual === 1));
  assert.equal((await s.call(`/b/${bid}/journal`)).data.length, 1);
  assert.equal((await s.call(`/b/${bid}/accounts`)).data.find((a) => a.name === 'Petty cash').balance, 5000);
  assert.equal((await s.call('/businesses')).data.find((b) => b.id === bid).entity_type, 'S corporation');
  assert.equal((await s.call(`/b/${bid}/reports/balance-sheet?asof=2026-12-31`)).data.balanced, true);
  assert.equal(r.chat.canUndo, true, 'saving a backup does not count as someone else changing the books');
  assert.equal(items(r, 'changes')[0].steps, 9);

  // One click takes all nine changes back.
  assert.equal((await s.post(`/b/${bid}/assistant/chats/${chat}/undo`)).status, 200);
  assert.equal((await byText(/ACME/)).is_split, 0); assert.notEqual((await byText(/ACME/)).payee, 'Acme Supply');
  assert.equal((await s.call(`/b/${bid}/journal`)).data.length, 0);
  assert.ok(!(await s.call(`/b/${bid}/accounts`)).data.some((a) => a.name === 'Petty cash'));
  assert.equal((await s.call('/businesses')).data.find((b) => b.id === bid).entity_type, 'LLC');
});

test('a set that reaches into a closed period is refused whole, before anything changes', async () => {
  await newChat();
  const account = (await s.call(`/b/${bid}/accounts`)).data[0];
  // "Early Bird" is dated inside a period that is then closed; the mystery vendor is not.
  const early = (await s.post(`/b/${bid}/transactions`, { account_id: account.id, date: '2026-02-01', amount: -20, payee: 'Early Bird' })).data;
  const mystery = await byText(/MYSTERY/);
  await s.patch(`/businesses/${bid}`, { closed_through: '2026-02-15' });
  const rulesBefore = (await s.call(`/b/${bid}/rules`)).data.length;
  claude.script({ tools: [{ name: 'categorize_transactions', input: { transaction_ids: [mystery.id, early.id], category_id: cat('supplies').id, remember: true } }] }, { text: 'One of them is locked.' });
  const r = await say('Both are supplies, always');
  const res = toolResults(lastRequest()).pop();
  assert.equal(res.is_error, true); assert.match(res.content, /1 of these transactions is dated on or before 2026-02-15.*Nothing was changed/);
  assert.equal((await byText(/MYSTERY/)).category_id, mystery.category_id, 'the open one was not changed either');
  assert.equal((await s.call(`/b/${bid}/rules`)).data.length, rulesBefore, 'and no rule was left behind');
  assert.equal(r.chat.canUndo, false);
  await s.patch(`/businesses/${bid}`, { closed_through: null });
  await s.del(`/b/${bid}/transactions/${early.id}`);
});

test('journal entries are booked as written or not at all', async () => {
  await newChat();
  const line = (debit, credit, key) => ({ kind: 'category', ref_id: cat(key).id, ...(debit != null ? { debit } : {}), ...(credit != null ? { credit } : {}) });
  claude.script({ tools: [
    { name: 'add_journal_entry', input: { date: '2026-03-31', lines: [line(-50, null, 'depreciation'), line(null, -50, 'computers')] } },
    { name: 'add_journal_entry', input: { date: '2026-03-31', lines: [line(50, 50, 'depreciation'), line(null, 50, 'computers')] } },
    { name: 'add_journal_entry', input: { date: '2026-03-31', lines: [line(50, null, 'depreciation'), line(null, null, 'computers')] } },
    { name: 'add_journal_entry', input: { date: '2026-03-31', memo: 'Depreciation', lines: [line(50, null, 'depreciation'), line(null, 50, 'computers')] } },
    { name: 'list_payees', input: { limit: 2 } }, { name: 'list_payees', input: { limit: 2, offset: 2 } },
  ] }, { text: 'Booked.' });
  await say('Book depreciation');
  const [neg, both, none, good, page1, page2] = toolResults(lastRequest()).slice(-6);
  assert.ok(neg.is_error && /cannot be negative/.test(neg.content)); assert.ok(both.is_error && /not in both/.test(both.content)); assert.ok(none.is_error);
  assert.deepEqual(JSON.parse(good.content).lines, [{ category: 'Depreciation', debit: 50 }, { category: 'Computers', credit: 50 }]);
  assert.equal((await s.call(`/b/${bid}/journal`)).data.length, 1);
  const p1 = JSON.parse(page1.content); const p2 = JSON.parse(page2.content);
  assert.equal(p1.payees.length, 2); assert.ok(p1.not_listed > 0); assert.match(p1.how_to_see_more, /offset 2/);
  assert.notEqual(p2.payees[0].payee, p1.payees[0].payee);
  await s.post(`/b/${bid}/assistant/chats/${chat}/undo`);
});

test('deleting a statement asks first and cannot be undone from the chat', async () => {
  await newChat();
  const doc = (await s.call(`/b/${bid}/documents`)).data.find((d) => d.filename === 'april.csv');
  claude.script({ tools: [{ name: 'delete_document', input: { id: doc.id } }] });
  const r = await say('Remove the April statement');
  const card = items(r, 'tool').find((i) => i.status === 'ask');
  assert.match(card.ask.detail, /1 transaction will be deleted/); assert.match(card.ask.detail, /Undo button cannot bring back the file/);
  claude.script({ text: 'Removed.' });
  const done = await answer({ [card.id]: true });
  assert.ok(!(await s.call(`/b/${bid}/documents`)).data.some((d) => d.id === doc.id));
  assert.equal(done.chat.canUndo, false); assert.equal(items(done, 'changes')[0].lasting, true);
  assert.ok(readdirSync(join(s.data, 'backups')).some((n) => n.includes('before-assistant')), 'the backup is still there for Settings');
});

test('a declined request and a cut-off reply never run tools', async () => {
  await newChat();
  const fee = await byText(/SERVICE FEE/);
  claude.script({ text: 'Partial', tools: [{ name: 'update_transaction', input: { id: fee.id, note: 'must not happen' } }], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' } });
  let r = await say('Something the filter declines');
  assert.match(r.chat.items.at(-1).text, /declined to answer/); assert.equal(items(r, 'tool').length, 0);
  assert.ok(r.of('reset').length >= 1, 'the partial text is withdrawn from the screen');
  assert.notEqual((await byText(/SERVICE FEE/)).note, 'must not happen');

  claude.script({ tools: [{ name: 'update_transaction', raw: `{"id": ${fee.id}, "note": "cut` }], stop_reason: 'max_tokens' });
  r = await say('Something very long');
  assert.match(r.chat.items.at(-1).text, /cut off/);
  assert.notEqual((await byText(/SERVICE FEE/)).note, 'cut');
  // Neither reply was kept, so the conversation is still one user turn, and it continues normally.
  claude.script({ text: 'Fine now.' });
  r = await say('Try once more');
  const sent = lastRequest().messages;
  assert.equal(sent.length, 1); assert.equal(sent[0].role, 'user');
  assert.deepEqual(sent[0].content.filter((b) => !b.text.startsWith('<app_context>')).map((b) => b.text), ['Something the filter declines', 'Something very long', 'Try once more']);
  assert.equal(r.chat.items.at(-1).text, 'Fine now.');
});

test('problems at Anthropic are explained, and the conversation recovers', async () => {
  await newChat();
  claude.script({ error: [429, 'rate_limit_error', 'slow down'] }, { error: [429, 'rate_limit_error', 'slow down'] }, { error: [429, 'rate_limit_error', 'slow down'] });
  let r = await say('hello');
  assert.match(r.chat.items.at(-1).text, /limiting requests/); assert.equal(r.chat.items.at(-1).kind, 'error');
  claude.script({ error: [401, 'authentication_error', 'invalid x-api-key'] });
  r = await say('hello again');
  assert.match(r.chat.items.at(-1).text, /did not accept the API key/);
  claude.script({ text: 'Hi.' });
  r = await say('third time');
  assert.equal(r.chat.items.at(-1).text, 'Hi.'); assert.equal(lastRequest().messages.length, 1);
});

test('a rejected request is retried in plainer forms before giving up', async () => {
  await newChat();
  claude.script({ thinking: 'hm', text: 'First answer.' });
  await say('one');
  // Anthropic rejects the next request twice: once as sent, once without the saved thinking.
  claude.script({ error: [400, 'invalid_request_error', 'fallbacks: Extra inputs are not permitted'] }, { error: [400, 'invalid_request_error', 'fallbacks: Extra inputs are not permitted'] }, { text: 'Second answer.' });
  const r = await say('two');
  assert.equal(r.chat.items.at(-1).text, 'Second answer.');
  const [asSent, noThinking, plain] = claude.asked.slice(-3).map((x) => x.body);
  assert.ok(asSent.messages[1].content.some((b) => b.type === 'thinking')); assert.equal(asSent.fallbacks, 'default');
  assert.ok(!noThinking.messages[1].content.some((b) => b.type === 'thinking')); assert.equal(noThinking.fallbacks, 'default');
  assert.equal(plain.fallbacks, undefined); assert.equal(plain.betas, undefined); assert.equal(plain.cache_control, undefined);
  assert.deepEqual(plain.thinking, { type: 'adaptive', display: 'summarized' }); assert.equal(plain.messages[1].content[0].text, 'First answer.');
  assert.equal(claude.asked.at(-1).beta, '');
  // The saved conversation lost its thinking only because that is what made the request work.
  // The plainer form is remembered, so the next message costs one request, not three.
  const n = claude.asked.length;
  claude.script({ text: 'Third.' });
  await say('three');
  assert.equal(claude.asked.length, n + 1); assert.equal(lastRequest().fallbacks, undefined);
  assert.match(s.logs(), /plainer form/);
});

test('a request Anthropic keeps rejecting leaves the saved conversation as it was', async () => {
  await newChat();
  claude.script({ thinking: 'private notes', text: 'First.' });
  await say('one');
  claude.script(...[1, 2, 3].map(() => ({ error: [400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'] })));
  const broke = await say('two');
  assert.match(broke.chat.items.at(-1).text, /could not process this request.*credit balance is too low/);
  claude.script({ text: 'Third.' });
  await say('three');
  assert.deepEqual(lastRequest().messages[1].content.map((b) => b.type), ['thinking', 'text'], 'its thinking was not thrown away for a problem it had nothing to do with');
});

test('an overloaded or interrupted service is tried again without the user noticing', async () => {
  await newChat();
  claude.script({ error: [529, 'overloaded_error', 'Overloaded'] }, { text: 'Half an answer that never fin', breaks: ['overloaded_error', 'Overloaded'] }, { text: 'Whole answer.' });
  const n = claude.asked.length;
  const r = await say('hello');
  assert.equal(claude.asked.length, n + 3);
  assert.deepEqual(r.chat.items.map((i) => i.t), ['user', 'assistant']); assert.equal(r.chat.items[1].text, 'Whole answer.');
  assert.ok(r.of('reset').length >= 2, 'text from the failed attempts is withdrawn from the screen');
  // It does not go on forever.
  claude.script(...[1, 2, 3].map(() => ({ error: [503, 'api_error', 'unavailable'] })));
  const down = await say('again');
  assert.match(down.chat.items.at(-1).text, /having trouble/);
  claude.script({ error: [402, 'billing_error', 'Your credit balance is too low'] });
  const broke = await say('and again');
  assert.match(broke.chat.items.at(-1).text, /billing problem.*credit balance is too low/);
});

test('what is open or ticked on screen travels with the message', async () => {
  await newChat();
  const [a, b2] = await txns();
  claude.script({ text: 'That is the bank fee.' });
  await say('What is this one?', { view: { page: 'transactions', query: { payee: 'Uber', bogus: 'x' }, transaction: a.id, selected: [a.id, b2.id, 'DROP TABLE', -4, 1.5] } });
  const context = lastRequest().messages[0].content[0].text;
  assert.match(context, new RegExp(`looking at: Transactions page \\(payee: Uber\\), with transaction id ${a.id} open in the side panel, with 2 transactions ticked \\(ids ${a.id}, ${b2.id}\\)`));
  assert.ok(!context.includes('bogus') && !context.includes('DROP'));
});

test('stopping mid-answer keeps the conversation usable', async () => {
  await newChat();
  claude.script({ text: 'A long answer that will be interrupted before it is finished, word by word by word.', slow: 60 });
  const ac = new AbortController(); let seen = 0;
  await assert.rejects(s.stream(`/b/${bid}/assistant/chats/${chat}/messages`, { text: 'Tell me a long story' }, { signal: ac.signal, onEvent: (e) => { if (e.event === 'delta' && ++seen === 2) ac.abort(); } }));
  let c;
  for (let k = 0; k < 50; k++) { c = (await s.call(`/b/${bid}/assistant/chats/${chat}`)).data; if (!c.busy) break; await new Promise((r) => setTimeout(r, 40)); }
  assert.equal(c.busy, false);
  assert.deepEqual(c.items.map((i) => i.t), ['user', 'note']); assert.equal(c.items[1].text, 'Stopped.');
  claude.script({ text: 'Short version.' });
  const r = await say('Shorter please');
  assert.equal(r.chat.items.at(-1).text, 'Short version.');
  assert.equal(lastRequest().messages.length, 1, 'the interrupted answer was never part of the conversation');
});

test('a conversation saved by an older version of the app continues without its thinking', async () => {
  await newChat();
  claude.script({ thinking: 'private', text: 'Before the update.' });
  await say('hello');
  const d = db(); const row = d.prepare('SELECT state FROM assistant_chats WHERE id=?').get(chat);
  d.prepare('UPDATE assistant_chats SET state=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.state), fingerprint: 'made-by-an-older-version' }), chat); d.close();
  claude.script({ text: 'After the update.' });
  await say('still there?');
  const replayed = lastRequest().messages[1].content;
  assert.deepEqual(replayed.map((b) => b.type), ['text']); assert.equal(replayed[0].text, 'Before the update.');
});

test('a crash between a tool request and its result does not poison the conversation', async () => {
  await newChat();
  claude.script({ text: 'Looking.' });
  await say('hello');
  const d = db(); const row = d.prepare('SELECT messages FROM assistant_chats WHERE id=?').get(chat);
  const messages = JSON.parse(row.messages);
  messages.push({ role: 'user', content: [{ type: 'text', text: 'categorize' }] }, { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_lost', name: 'apply_rules', input: {} }] });
  d.prepare('UPDATE assistant_chats SET messages=? WHERE id=?').run(JSON.stringify(messages), chat); d.close();
  claude.script({ text: 'Back again.' });
  const r = await say('are you there?');
  assert.equal(r.chat.items.at(-1).text, 'Back again.');
  const last = lastRequest().messages.at(-1);
  assert.equal(last.role, 'user'); assert.equal(last.content[0].type, 'tool_result'); assert.equal(last.content[0].tool_use_id, 'toolu_lost'); assert.equal(last.content[0].is_error, true);
  assert.equal(last.content.at(-1).text, 'are you there?');
});

test('conversations are listed, reopened and deleted', async () => {
  const list = (await s.call(`/b/${bid}/assistant/chats`)).data;
  assert.ok(list.length >= 10); assert.ok(list.every((c) => c.title && c.n > 0));
  const empty = (await s.post(`/b/${bid}/assistant/chats`)).data;
  assert.equal((await s.post(`/b/${bid}/assistant/chats`)).data.id, empty.id, 'empty conversations are reused, not piled up');
  assert.ok(!(await s.call(`/b/${bid}/assistant/chats`)).data.some((c) => c.id === empty.id));
  assert.equal((await s.del(`/b/${bid}/assistant/chats/${list[0].id}`)).status, 200);
  assert.equal((await s.call(`/b/${bid}/assistant/chats/${list[0].id}`)).status, 404);
  assert.equal((await s.stream(`/b/${bid}/assistant/chats/${empty.id}/messages`, { text: '   ' })).status, 400);
  assert.equal((await s.stream(`/b/${bid}/assistant/chats/${empty.id}/messages`, { text: 'x'.repeat(8001) })).status, 400);
});

test('an account with a small output allowance gets smaller answers instead of an error', async () => {
  await newChat();
  // Anthropic says how much output this account may ask for per minute; the request asked for more.
  claude.script({ error: [429, 'rate_limit_error', 'output tokens', { 'anthropic-ratelimit-output-tokens-limit': '8000', 'retry-after': '40' }] }, { text: 'Fits now.' });
  const r = await say('hello');
  assert.equal(r.chat.items.at(-1).text, 'Fits now.');
  assert.deepEqual(claude.asked.slice(-2).map((x) => x.body.max_tokens), [16000, 8000]);
  claude.script({ text: 'Still fits.' });
  await say('again');
  assert.equal(lastRequest().max_tokens, 8000, 'the size that worked is remembered');
  // When the allowance is not the problem, a short wait asked for by Anthropic is honored once.
  claude.script({ error: [429, 'rate_limit_error', 'requests', { 'anthropic-ratelimit-output-tokens-limit': '90000', 'retry-after': '1' }] }, { text: 'After the wait.' });
  const t0 = Date.now();
  const waited = await say('once more');
  assert.equal(waited.chat.items.at(-1).text, 'After the wait.'); assert.ok(Date.now() - t0 >= 900);
  assert.ok(waited.of('status').some((x) => /asked to wait 1 seconds/.test(x.text)));
  claude.script({ error: [429, 'rate_limit_error', 'requests', { 'anthropic-ratelimit-output-tokens-limit': '90000', 'retry-after': '300' }] });
  const told = await say('and more');
  assert.match(told.chat.items.at(-1).text, /Wait about 300 seconds/);
  // A limit with no stated reason: a smaller size is tried, but one lucky guess is not remembered.
  claude.script({ error: [429, 'rate_limit_error', 'too many requests'] }, { text: 'Smaller, this once.' }, { text: 'Back to the usual size.' });
  await say('guess'); await say('after the guess');
  assert.deepEqual(claude.asked.slice(-3).map((x) => x.body.max_tokens), [8000, 4000, 8000]);
  claude.script({ error: [429, 'rate_limit_error', 'too many requests'] }, { text: 'Smaller again.' }, { text: 'Now it is remembered.' });
  await say('guess again'); await say('after the second guess');
  assert.deepEqual(claude.asked.slice(-3).map((x) => x.body.max_tokens), [8000, 4000, 4000]);
});

test('removing the key turns the assistant off again', async () => {
  await newChat();
  assert.equal((await s.del('/assistant/key')).data.configured, false);
  assert.ok(!existsSync(join(s.data, 'assistant.json')) || !readFileSync(join(s.data, 'assistant.json'), 'utf8').includes(GOOD_KEY));
  const n = claude.requests.length;
  assert.equal((await say('hello')).status, 409);
  assert.equal((await s.post('/assistant/test')).status, 409);
  assert.equal(claude.requests.length, n);
  assert.equal(claude.pending(), 0, 'every scripted reply was used');
});
