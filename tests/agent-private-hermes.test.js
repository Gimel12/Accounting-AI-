import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { privatePath } from '../server/agent-tailnet.js';
import { createHermes } from '../server/agent-hermes.js';

const peer={address:'100.75.1.5',profile:'owner-1'};
test('the private Hermes transport only accepts a named tailnet profile and permitted run paths',()=>{
  for (const [method,path] of [['GET','capabilities'],['GET','models'],['POST','runs'],['GET','runs/run_abc'],['POST','runs/run_abc/stop']]) {
    assert.equal(privatePath(peer,path,method),'/p/owner-1/v1/'+path);
  }
  for (const address of ['127.0.0.1','100.63.0.1','100.128.0.1','100.75.1.5:80','100.75.1.5/','10.1.1.5','example.net','::1']) {
    assert.throws(()=>privatePath({...peer,address},'runs','POST'));
  }
  for (const profile of ['default','hermes','owner/..','../','a%2fb','',null]) assert.throws(()=>privatePath({...peer,profile},'models','GET'));
  for (const path of ['runs/a/approval','runs/..','runs/../jobs','runs/other?','runs/1/stop','sessions','jobs']) assert.throws(()=>privatePath(peer,path,'GET'));
  assert.throws(()=>privatePath(peer,'runs/1/approval','POST'));
  assert.throws(()=>privatePath(peer,'runs','DELETE'));
});
test('HTTP credentials cannot specify a private transport and clients cannot use private profiles',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1);');
  const w={uid:1,tenant:'temporary',client:true};
  const key='test-only-unikey-and-never-used-in-reality';
  const attempts=[];
  let secret;
  const h=createHermes({db,secret:(a,b,c,v)=>v===undefined?secret:(secret=v),request:async (url,{headers})=>{
    attempts.push(url);
    if (!headers.Authorization) return {status:401};
    return {status:200,text:JSON.stringify({platform:'hermes-agent',object:'hermes.api_server.capabilities',
      auth:{type:'bearer',required:true},features:{run_submission:true,run_stop:true,run_status:true}})};
  }});
  const body={name:'Example',key,...peer,peer,confirmed:true};
  await assert.rejects(h.linkPrivate(w,body,()=>{}),{status:403});
  await assert.rejects(h.link(w,{...body,url:'https://owner-1.hermes.private'},()=>{}),{status:400});
  await assert.rejects(h.link(w,{...body,url:'http://100.75.1.5:8642'},()=>{}),{status:400});
  await h.link(w,{...body,url:'https://agent.example.com'},()=>{});
  assert.deepEqual(attempts,Array(2).fill('https://agent.example.com/v1/capabilities'));
  assert.deepEqual(secret,{hostname:'agent.example.com',key});
  secret.peer=peer;
  await assert.rejects(h.run(w,h.get(w).id,{task:'test',recheck:()=>{}}),{status:403});
});
