import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from './helpers.js';
import { installedModels, ollamaChat } from '../server/agent-ollama.js';

const ok = result => {
  assert.equal(result.status,200,JSON.stringify(result.data));
  return result.data;
};
const tags={models:[
  {name:'gemma4:latest',size:123,capabilities:['completion','tools']},
  {name:'qwen3.8:27b',size:456,capabilities:['completion','tools']},
  {name:'external-cloud',size:77},{name:'remote',size:20,remote_host:'external'},
  {name:'not-chat',size:8,capabilities:['embedding']},
]};
const model='qwen3.8:27b';
const profile={name:'Close assistant',about:'Month end',instructions:'Check fictional receipts for anomalies.',
  enabled:true,backend:'model',provider:'ollama',model,books:false,web:false,schedule:true};
const reply=content=>({done:true,done_reason:'stop',message:{role:'assistant',content,thinking:'private thoughts'}});
async function fixture(t) {
  const calls=[];
  let handler=()=>reply('Ready.');
  const host=createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if (req.headers.authorization) { res.writeHead(403); return res.end('{}'); }
    if (req.url==='/api/tags') return res.end(JSON.stringify(tags));
    if (req.url!=='/api/chat') {res.writeHead(404);return res.end('{}');}
    const parts=[];
    for await (const chunk of req) parts.push(chunk);
    const body=JSON.parse(Buffer.concat(parts));
    calls.push(body);
    res.end(JSON.stringify(await handler(body)));
  });
  host.listen(0,'127.0.0.1');
  await once(host,'listening');
  let app=await startServer();
  t.after(async()=>{host.closeAllConnections();host.close();await app.stop();});
  const data=app.data;
  assert.equal(ok(await app.call('/ai/providers')).providers.some(p=>p.id==='ollama'),false);
  await app.stop({keep:true});
  writeFileSync(join(data,'ollama-connection.json'),JSON.stringify({baseUrl:'http://127.0.0.1:'+host.address().port+'/v1',model}));
  app=await startServer({data});
  const providers=ok(await app.post('/ai/providers/ollama',{action:'refresh'})).providers;
  assert.deepEqual(providers.find(p=>p.id==='ollama').models.map(m=>m.id),[model,'gemma4:latest']);
  assert.ok(!JSON.stringify(providers).includes('127.0.0.1'));
  assert.equal((await app.post('/ai/providers/ollama',{action:'save-key',key:'fake-key-value'})).status,400);
  const businesses=await Promise.all(['One','Two'].map(async name=>ok(await app.post('/businesses',{name})).id));
  const [bid,other]=businesses;
  const grants=businesses.map(business_id=>({business_id,permissions:['use_agents']}));
  const user=ok(await app.post('/access/users',{username:'monthly',grants}));
  const client=app.session();
  ok(await client.login(user.username,user.temporaryPassword));
  ok(await client.post('/auth/password',{password:randomUUID()}));
  const owner='/access/users/'+user.id, admin=owner+'/agents/'+bid, base='/b/'+bid+'/agents';
  const state=async thread=>ok(await client.call(base+(thread?'?thread='+thread:'')));
  const config=async()=>ok(await app.call(admin));
  const save=async input=>ok(await app.post(admin+'/save',{version:(await config()).version,...input}));
  const plan=async()=>{
    const a=(await state()).assigned.at(-1);
    return {mode:a.mode,agent:a.id,revision:a.revision,requestId:randomUUID(),message:'Check this month.'};
  };
  async function finish(thread) {
    for (let i=0;i<200;i++) { const s=await state(thread); if (!s.job) return s; await delay(15); }
    assert.fail('Task did not finish');
  }
  return {app,admin,base,client,state,config,save,plan,finish,calls,other,owner,grants,respond:fn=>{handler=fn;}};
}

test('custom agents are business-scoped, versioned and metered without a login default', async t=>{
  const {app,admin,base,client,state,config,save,plan,finish,calls,other,owner}=await fixture(t);
  const initial=await config();
  const version=initial.version;
  assert.equal(initial.selection,null);
  assert.equal(initial.agents.length,4);
  assert.deepEqual((await state()).assigned,[]);
  for (const change of [{name:' '},{model:'unknown'},{instructions:'password: unacceptable'}, {books:1}, {backend:'broken'}]) {
    assert.equal((await app.post(admin+'/save',{version,...profile,...change})).status,400);
  }
  assert.equal((await app.post(admin+'/remove',{id:'ein',version})).status,400);
  const next=await save(profile);
  const custom=next.agents.at(-1);
  assert.ok(!custom.builtin && custom.ready && custom.id);
  assert.equal((await app.post(admin+'/save',{...profile,version})).status,409);
  assert.equal((await app.post(admin+'/save',{...profile,version:next.version})).status,400);
  assert.equal((await client.post(admin+'/remove',{id:custom.id,version:next.version})).status,403);
  const publicState=await state();
  assert.deepEqual(publicState.assigned.map(a=>a.id),[custom.id]);
  assert.deepEqual(ok(await client.call('/b/'+other+'/agents')).assigned,[]);
  const second=owner+'/agents/'+other;
  assert.equal((await app.post(second+'/save',{...custom,version:ok(await app.call(second)).version})).status,404);
  assert.doesNotMatch(JSON.stringify(publicState),/ollama|qwen|fictional receipts|instructions|hermesId|grokId/i);
  const input=await plan();
  assert.equal((await client.post(base+'/send',{...input,books:true})).status,403);
  const {thread}=ok(await client.post(base+'/send',input));
  const result=await finish(thread);
  assert.equal(result.turns.at(-1).answer,'Ready.');
  assert.doesNotMatch(JSON.stringify(result),/private thoughts|ollama|qwen/);
  assert.equal(calls[0].tools,undefined);
  assert.equal(calls[0].think,false);
  assert.equal(calls[0].stream,true);
  assert.equal(calls[0].model,model);
  assert.deepEqual(calls[0].options,{num_ctx:32768,num_predict:32768,temperature:0.6});
  assert.match(calls[0].messages.at(-1).content,/fictional receipts/);
  ok(await app.patch(owner,{ai:{dailyLimit:1}}));
  assert.equal((await state()).remaining,0);
  assert.equal((await client.post(base+'/send',await plan())).status,429);
  ok(await app.patch(owner,{ai:{dailyLimit:5}}));
  await save({...custom,instructions:'Revised duties',web:true});
  assert.equal((await client.post(base+'/send',{...input,requestId:randomUUID()})).status,409);
  ok(await client.post(base+'/send',{...await plan(),thread}));
  await finish(thread);
  assert.ok(calls[1].tools.some(tool=>tool.function.name==='search_web'));
  assert.equal(calls[1].messages.length,2);
  assert.match(calls[1].messages.at(-1).content,/Revised duties/);
  const removal=ok(await app.post(admin+'/remove',{id:custom.id,version:(await config()).version}));
  assert.equal(removal.agents.length,4);
  assert.equal((await client.post(base+'/send',{...input,thread,requestId:randomUUID()})).status,403);
  assert.equal((await state(thread)).turns.length,2);
});

test('changing an agent withholds an in-flight reply, pauses its schedules and blocks stale starts', async t=>{
  const {app,base,client,state,save,plan,finish,respond,grants,owner}=await fixture(t);
  const custom=(await save(profile)).agents.at(-1);
  const input=await plan();
  const schedule={...input,frequency:'daily',timezone:'UTC',time:new Date(Date.now()+3600000).toISOString().slice(11,16),name:'Morning'};
  const routine=ok(await client.post(base+'/routines/save',schedule));
  const pending=Promise.withResolvers(), started=Promise.withResolvers();
  respond(()=>{started.resolve();return pending.promise;});
  const {thread}=ok(await client.post(base+'/send',input));
  try {
    await started.promise;
    await save({id:custom.id,enabled:false});
  } finally { pending.resolve(reply('Must not be delivered')); }
  const done=await finish(thread);
  assert.equal(done.turns[0].answer,null);
  assert.ok(done.turns[0].error);
  assert.equal(done.routines[0].enabled,false);
  assert.equal(ok(await app.call('/access/users')).find(u=>u.username==='monthly').ai.usedToday,0);
  await save({...custom,schedule:false});
  assert.equal((await client.post(base+'/routines/save',{...schedule,...await plan()})).status,403);
  await save(custom);
  assert.equal((await client.post(base+'/routines/run',{id:routine.id,message:input.message,revision:input.revision})).status,403);
  const newPlan=await plan();
  ok(await client.post(base+'/routines/save',{...schedule,...newPlan,id:routine.id,enabled:true}));
  ok(await app.patch(owner,{grants:[]}));
  ok(await app.patch(owner,{grants}));
  assert.equal((await state()).routines[0].enabled,false);
});

test('Ollama local tool round trip strips private thinking and accepts only installed tool models', async t=>{
  const {base,client,save,plan,finish,respond,calls}=await fixture(t);
  assert.deepEqual(installedModels(tags).map(m=>m.id),['gemma4:latest',model]);
  await save({...profile,books:true});
  respond(body=>body.messages.at(-1).role==='tool' ? reply('Final answer') :
    {...reply(''),message:{role:'assistant',tool_calls:[{function:{name:'list_accounts',arguments:{}}}] }});
  const {thread}=ok(await client.post(base+'/send',{...await plan(),books:true}));
  const result=await finish(thread);
  assert.equal(result.turns[0].answer,'Final answer');
  assert.equal(calls[1].messages.at(-1).tool_name,'list_accounts');
  assert.deepEqual(calls[1].messages.at(-2).tool_calls[0].function.arguments,{});
  await assert.rejects(ollamaChat({}, {messages:[]}, async()=>({...reply('truncated'),done_reason:'length'})),{status:502});
});

test('a scheduled report uses public tools only when the assignment and the saved task allow them', async t=>{
  const {base,client,state,save,plan,calls}=await fixture(t);
  const agent=(await save(profile)).agents.at(-1);
  const schedule={name:'Weekly check',frequency:'weekly',weekday:1,time:'09:00',timezone:'America/New_York',enabled:false};
  const saveTask=async research=>client.post(base+'/routines/save',{...await plan(),...schedule,research});
  assert.equal((await saveTask(true)).status,403);
  await save({...agent,web:true});
  for (const research of [false,true]) {
    const item=ok(await saveTask(research));
    assert.equal(item.research,research);
    const {id}=ok(await client.post(base+'/routines/run',{id:item.id,message:item.message,revision:item.revision}));
    let run;
    for (let i=0;i<150;i++) {
      run=(await state()).routines.find(r=>r.id===item.id)?.history.find(h=>h.id===id);
      if (run?.status==='completed') break;
      await delay(20);
    }
    assert.equal(run?.status,'completed');
    const tools=(calls.at(-1).tools??[]).map(tool=>tool.function.name).sort();
    assert.deepEqual(tools,research?['open_page','search_web']:[]);
  }
});
