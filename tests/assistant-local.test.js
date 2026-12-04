// The local accountant receives the same tool descriptions and bookkeeping approval flow as the existing assistant.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { askLocalAccountant } from '../server/assistant-local.js';
import { startServer } from './helpers.js';

const model = 'qwen3.8-27b-uncensored';
const marker = 'PRIVATE_REASONING_FOR_FIXTURE';
const simpleTool = { name: 'list_accounts', description: 'List accounts', input_schema: {type:'object',properties:{}} };
const fn = (name, args) => ({ id: 'external-id', type: 'function', function: {name, arguments: args} });
const opts = { model, effort:'low', system:'Accounting tools', tools:[simpleTool], messages:[{role:'user',content:'List accounts.'}] };
const completion = (message, finish_reason = 'stop') => ({
  choices:[{ finish_reason, message: { role:'assistant', reasoning_content: marker, ...message } }],
  usage:{ prompt_tokens:120, completion_tokens:16 },
});

test('local history replays tool calls and results with matching IDs and omits private thinking', async () => {
  const messages = [
    {role:'user',content:[{type:'text',text:'Context'},{type:'text',text:'List accounts.'}]},
    {role:'assistant',content:[{type:'thinking',thinking:marker},{type:'tool_use',id:'previous',name:simpleTool.name,input:{}}]},
    {role:'user',content:[{type:'tool_result',tool_use_id:'previous',content:[{type:'text',text:'Test account'}]}, {type:'text',text:'Show that again.'}]},
  ];
  let sent; const emitted = [];
  const result = await askLocalAccountant({...opts, messages, emit:(event,data)=>emitted.push([event,data])}, async request => {
    sent = request;
    return completion({ content: '<think>' + marker + '</think>Here is the account.' });
  });
  assert.deepEqual(sent.messages.map(m => m.role), ['system','user','assistant','tool','user']);
  assert.equal(sent.messages[1].content, 'Context\nList accounts.');
  assert.deepEqual(sent.messages[2].tool_calls, [{id:'previous',type:'function',function:{name:simpleTool.name,arguments:'{}'}}]);
  assert.deepEqual(sent.messages[3], {role:'tool',tool_call_id:'previous',content:'Test account'});
  assert.equal(sent.messages[4].content, 'Show that again.');
  assert.deepEqual(sent.tools, [{type:'function',function:{name:'list_accounts',description:simpleTool.description,parameters:simpleTool.input_schema}}]);
  assert.ok(!JSON.stringify(sent).includes(marker));
  assert.deepEqual(emitted,[['delta',{text:'Here is the account.'}]]);
  assert.deepEqual(result.content,[{type:'text',text:'Here is the account.'}]);
  assert.deepEqual(result.usage,{input_tokens:120,output_tokens:16});
});

test('malformed, incomplete and unrecognized local tool calls cannot run', async () => {
  const response = async (message, reason) => askLocalAccountant(opts, async () => completion(message,reason));
  const broken = await response({tool_calls:[fn('list_accounts','{'),fn('list_accounts','[]') ]}, 'tool_calls');
  assert.equal(broken.damaged.size, 2);
  assert.notEqual(broken.content[0].id, broken.content[1].id);
  for (const call of broken.content) assert.ok(broken.damaged.has(call.id));
  const truncated = await response({tool_calls:[fn('list_accounts','{}')]}, 'length');
  assert.deepEqual(truncated.content, []);
  assert.equal(truncated.stop_reason, 'max_tokens');
  await assert.rejects(response({tool_calls:[fn('nonexistent_tool','{}')]}, 'tool_calls'), { status:502 });
  const refusal = await response({content:'not for replay',tool_calls:[fn('list_accounts','{}')]}, 'content_filter');
  assert.equal(refusal.stop_reason, 'refusal');
  assert.deepEqual(refusal.content, []);
});

test('the local accountant reads current books and waits for approval before deleting a category', async t => {
  const requests = [], replies = [];
  const mock = createServer(async (req, res) => {
    res.setHeader('Content-Type','application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:model}]}));
    if (req.url !== '/v1/chat/completions') { res.statusCode=404; return res.end('{}'); }
    const data=[]; for await (const chunk of req) data.push(chunk);
    requests.push(JSON.parse(Buffer.concat(data)));
    const next=replies.shift();
    if (!next) { res.statusCode=500; return res.end('{}'); }
    res.end(JSON.stringify(next));
  });
  mock.listen(0, '127.0.0.1'); await once(mock,'listening');
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const s=await startServer({env:{NEXGEN_LOCAL_AI_URL:'http://127.0.0.1:'+mock.address().port+'/v1'}});
  t.after(()=>s.stop());
  const ok = r => { assert.equal(r.status,200,r.data?.error); return r.data; };
  ok(await s.post('/ai/providers/local',{action:'refresh'}));
  ok(await s.put('/assistant/preferences',{provider:'local',model,effort:'low'}));
  const {id:bid}=ok(await s.post('/businesses',{name:'Synthetic assistant books'}));
  const book = '/b/'+bid;
  ok(await s.post(book+'/accounts',{name:'Operations checking',type:'checking'}));
  const category=ok(await s.post(book+'/categories',{name:'Temporary shipping',type:'expense'}));
  const chat=ok(await s.post(book+'/assistant/chats'));
  const root=book+'/assistant/chats/'+chat.id;
  const say = text => s.stream(root+'/messages',{text});

  replies.push(completion({tool_calls:[fn('list_accounts','{}')]},'tool_calls'),completion({content:'Operations checking is in your books.'}));
  const found=await say('List my bank accounts.');
  assert.equal(found.status,200);
  assert.ok(found.chat.items.some(item=>item.t==='tool' && item.tool==='list_accounts' && item.status==='ok'));
  assert.ok(requests[1].messages.some(message=>message.role==='tool' && message.content.includes('Operations checking')));
  assert.ok(requests[0].tools.length > 30);
  assert.equal(requests[0].tool_choice,'auto');
  assert.equal(requests[0].reasoning_effort,'low');
  assert.equal(requests[0].temperature,0.6);
  assert.equal(requests[0].max_tokens,40960);
  assert.ok(!JSON.stringify(found.events).includes(marker));

  replies.push(completion({tool_calls:[fn('delete_category', JSON.stringify({id:category.id}))]},'tool_calls'));
  const waiting=await say('Delete my Temporary shipping category.');
  const card=waiting.chat.items.find(item=>item.status==='ask');
  assert.ok(card);
  assert.equal(replies.length,0);
  const categoryExists=async()=>ok(await s.call(book+'/categories')).categories.some(c=>c.id===category.id);
  assert.equal(await categoryExists(),true);

  replies.push(completion({content:'Deleted the category.'}));
  const done=await s.stream(root+'/confirm',{decisions:{[card.id]:true}});
  assert.equal(done.chat.waiting,false);
  assert.equal(done.chat.items.find(item=>item.id===card.id).status,'ok');
  assert.equal(await categoryExists(),false);
  assert.ok(ok(await s.call('/backups')).backups.some(b=>b.reason==='before-assistant'));
  assert.ok(!JSON.stringify(done.events).includes(marker));
  const db=new DatabaseSync(join(s.data,'cuadra.db'));
  try { assert.ok(!db.prepare('SELECT messages FROM assistant_chats WHERE id=?').get(chat.id).messages.includes(marker)); }
  finally { db.close(); }
});
