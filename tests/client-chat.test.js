// End-to-end checks from temporary password setup to a reply from a local OpenAI-compatible service.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startServer } from './helpers.js';

let books, provider, client, account, first, second, other;
const model = 'qwen3.8-27b-demo';
const requests = [];
let answer = async () => ({ choices:[{ message:{ content:'Sample bookkeeping answer' } }] });
const ok = response => { assert.equal(response.status,200,JSON.stringify(response.data)); return response.data; };

before(async () => {
  provider = createServer(async (req,res) => {
    res.setHeader('Content-Type','application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:model}]}));
    if (req.url !== '/v1/chat/completions') { res.statusCode=404; return res.end('{}'); }
    const parts=[]; for await(const chunk of req) parts.push(chunk);
    requests.push(JSON.parse(Buffer.concat(parts)));
    try { res.end(JSON.stringify(await answer())); } catch { res.statusCode=503; res.end('{}'); }
  });
  provider.listen(0,'127.0.0.1'); await once(provider,'listening');
  books=await startServer({env:{NEXGEN_LOCAL_AI_URL:'http://127.0.0.1:'+provider.address().port+'/v1',NEXGEN_LOCAL_AI_RUNTIME:'vllm'}});
  ok(await books.post('/ai/providers/local',{action:'refresh'}));
  first=ok(await books.post('/businesses',{name:'Meadow Publishing'})).id;
  second=ok(await books.post('/businesses',{name:'Meadow Rentals'})).id;
  other=ok(await books.post('/businesses',{name:'Other private client'})).id;
  account=ok(await books.post('/access/users',{username:'subscriber',grants:[first,second].map(business_id=>({business_id,permissions:[]})),
    ai:{provider:'local',model,effort:'low',dailyLimit:1}}));
  client=books.session();
  assert(ok(await client.login('subscriber',account.temporaryPassword)).user.mustChangePassword);
  assert.equal((await client.call('/b/'+first+'/client-ai')).status,403);
  ok(await client.post('/auth/password',{password:randomUUID()}));
});
after(async()=>{await books?.stop();provider?.closeAllConnections();provider?.close();});

test('only the selected business context is sent, history is private to user and tenant, retries count once across businesses',async()=>{
  const req={message:'How are my books looking?',requestId:randomUUID()};
  const post=()=>client.post('/b/'+first+'/client-ai/messages',req);
  const result=ok(await post());
  assert.equal(result.used,1);assert.equal(result.remaining,0);assert.equal(result.messages.length,2);
  assert.equal(result.messages[1].content,'Sample bookkeeping answer');
  assert.match(JSON.stringify(requests),/Meadow Publishing/);
  assert(!JSON.stringify(requests).includes('Other private client'));assert(!JSON.stringify(requests).includes('Meadow Rentals'));
  assert.equal(requests[0].reasoning_effort,'low');
  assert.deepEqual(ok(await post()).messages,result.messages);assert.equal(requests.length,1);
  assert.equal((await client.post('/b/'+first+'/client-ai/messages',{...req,message:'Different input'})).status,409);
  assert.equal((await client.post('/b/'+second+'/client-ai/messages',{...req,requestId:randomUUID()})).status,429);
  assert.deepEqual(ok(await client.call('/b/'+second+'/client-ai')).messages,[]);
  assert.equal((await client.call('/b/'+other+'/client-ai')).status,404);
  const history=ok(await books.call('/access/users/'+account.id+'/ai/conversations')).conversations;
  assert.equal(history[0].businessId,first);
  assert.deepEqual(ok(await books.call('/access/users/'+account.id+'/ai/conversations/'+history[0].tenantKey)).messages,result.messages);
  assert.equal((await client.call('/access/users/'+account.id+'/ai/conversations')).status,403);
  const peer=ok(await books.post('/access/users',{username:'same-business-peer',grants:[{business_id:first,permissions:[]}]}));
  const another=books.session();ok(await another.login('same-business-peer',peer.temporaryPassword));
  ok(await another.post('/auth/password',{password:randomUUID()}));
  const peerView=ok(await another.call('/b/'+first+'/client-ai'));assert.deepEqual(peerView.messages,[]);assert.equal(peerView.enabled,false);
});

test('failed replies release the quota, and revoking access while a reply is running prevents it being saved', async()=>{
  ok(await books.patch('/access/users/'+account.id,{ai:{dailyLimit:null}}));
  const path='/b/'+first+'/client-ai/messages';
  const message={message:'New question',requestId:randomUUID()};
  answer=async()=>{throw new Error('Upstream unavailable');};
  assert.equal((await client.post(path,message)).status,502);
  assert.equal(ok(await client.call('/b/'+first+'/client-ai')).used,1);
  let entered, finish;
  const arrived=new Promise(r=>{entered=r;});
  const pending=new Promise(r=>{finish=r;});
  answer=async()=>{entered();await pending;return {choices:[{message:{content:'Withheld after revocation'}}]};};
  const response=client.post(path,message);
  await arrived;
  try {
    assert.equal((await client.post(path,{message:'Concurrent turn',requestId:randomUUID()})).status,409);
    ok(await books.patch('/access/users/'+account.id,{grants:[]}));
  } finally {finish();}
  assert([403,404,409].includes((await response).status));
  const history=ok(await books.call('/access/users/'+account.id+'/ai/conversations')).conversations;
  assert.equal(history[0].turns,1);
  assert.equal(ok(await books.call('/access/users')).find(u=>u.id===account.id).ai.usedToday,1);
});
