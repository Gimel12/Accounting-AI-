import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAiProviderService } from '../server/ai-providers.js';
import { vllmConnection } from '../server/agent-vllm.js';

const baseUrl = 'http://127.0.0.1:9991/v1';
const selected = {provider:'vllm',model:'qwen4-35b-a3b-uncensored-fp8'};
const messages = [{role:'user',content:'List my accounts.'}];
const remote = svc => svc.settings(8).providers.find(p=>p.id==='vllm');
function fixture(t, config = {baseUrl}) {
  const directory = mkdtempSync(join(tmpdir(), 'accounting-vllm-'));
  const setup = value => writeFileSync(join(directory,'vllm-connection.json'),JSON.stringify(value));
  if (config) setup(config);
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const service = transport => {
    const svc = createAiProviderService({directory,transport,env:{NEXGEN_LOCAL_AI_URL:'http://127.0.0.1:9992/v1'}});
    t.after(()=>svc.close());
    return svc;
  };
  return {directory,service,setup};
}

test('vLLM Remote is optional and the browser cannot choose an endpoint or set credentials', async t => {
  const {directory,service,setup}=fixture(t,null);
  const svc=service(()=>assert.fail('unexpected request'));
  await svc.checkLocalHosts();
  assert.equal(remote(svc),undefined);
  await assert.rejects(svc.update('vllm',{action:'refresh',baseUrl}),{status:400});
  for(const url of ['http://example.org','https://user@example.org','https://example.org?key=x',
      'http://127.0.0.1:9000/api','file:///tmp/x','http://169.254.169.254']) {
    setup({baseUrl:url});
    assert.throws(()=>vllmConnection(directory),/Invalid vLLM/);
  }
  setup({baseUrl:'http://100.64.0.1:8000/'});
  assert.equal(vllmConnection(directory).base,'http://100.64.0.1:8000/v1');
  const configured=service(()=>assert.fail('unexpected request'));
  for(const action of ['remove-key','save-key']) {
    await assert.rejects(configured.update('vllm',{action,key:'untrusted-input'},8),{status:400});
  }
});

test('vLLM discovery without Ollama deduplicates probes, filters the catalog and recovers after an outage',async t=>{
  const {service}=fixture(t,{baseUrl,model:selected.model});
  let calls=0;
  let response=()=>Response.json({data:[
    {id:'some/Chat-Instruct'}, {id:'reranker'}, {id:'embed'}, {id:'chat',supported_endpoints:['/embeddings']},
    {id:selected.model},{id:selected.model},{id:''},null
  ]});
  const svc=service(async (url,options)=>{
    assert.equal(url,baseUrl+'/models');
    assert.equal(options.redirect,'error');
    calls++;
    return response();
  });
  await Promise.all([svc.checkLocalHosts(),svc.checkLocalHosts()]);
  await svc.checkLocalHosts();
  assert.equal(calls,1);
  assert.deepEqual(remote(svc).models.map(m=>m.id),[selected.model,'some/Chat-Instruct']);
  assert.equal(remote(svc).label,'vLLM Remote');
  assert.match(remote(svc).models[0].label,/Qwen4 35B/);
  const refresh=()=>svc.update('vllm',{action:'refresh'});
  response=()=>new Response('private response',{status:401});
  await assert.rejects(refresh(),e=>e.status===400 && !e.message.includes('private response'));
  assert.equal(remote(svc).offline,true);
  assert.deepEqual(remote(svc).models,[]);
  // Transient outages do not change the revision used to authorize a schedule.
  assert.deepEqual(svc.validated(selected,8,true),selected);
  await assert.rejects(svc.complete({...selected,messages}),{status:503});
  assert.equal(calls,2);
  response=()=>Response.json({data:[]});
  await refresh();
  assert.equal(remote(svc).empty,true);
  response=()=>Response.json({data:[{id:'New-Instruct'}]});
  await refresh();
  assert.equal(remote(svc).offline,undefined);
  assert.equal(remote(svc).models[0].id,'New-Instruct');
  assert.throws(()=>svc.validated(selected,8),{status:400});
  assert.equal(calls,4);
});

test('paired credentials stay encrypted, survive restart and are bound to this vLLM endpoint',async t=>{
  const {service,directory,setup}=fixture(t);
  const key=randomBytes(32).toString('hex');
  const transport=async (url,options)=>{
    assert.ok(url.startsWith(baseUrl+'/'));
    if(options.headers.Authorization!=='Bearer '+key) return new Response('',{status:403});
    if(url.endsWith('/models')) return Response.json({data:[{id:selected.model}]});
    return Response.json({choices:[{message:{content:'Account verified.'}}]});
  };
  const svc=service(transport);
  await svc.pairVllm(key);
  await assert.rejects(svc.pairVllm('bad-credential'),{status:400});
  assert.ok(!readFileSync(join(directory,'provider-settings.sqlite')).includes(key));
  const next=service(transport);
  await next.checkLocalHosts();
  const result=remote(next);
  assert.equal(result.keySaved,false);
  assert.equal(result.keySource,null);
  assert.ok(!JSON.stringify(result).includes(key) && !JSON.stringify(result).includes(baseUrl));
  assert.equal(await next.complete({...selected,userId:8,messages}),'Account verified.');
  setup({baseUrl:'http://127.0.0.1:9993'});
  let contacted=false;
  const changed=service(async()=>{contacted=true; throw Error();});
  await changed.checkLocalHosts();
  assert.equal(remote(changed).offline,true);
  await assert.rejects(changed.complete({...selected,messages}),{status:503});
  assert.equal(contacted,false);
});

test('vLLM Remote streams visible tokens and uses the selected server, model and template',async t=>{
  const {service}=fixture(t,{baseUrl,qwenThinkingOff:true});
  const requests=[];
  const svc=service(async(url,options)=>{
    if(url.endsWith('/models')) return Response.json({data:[{id:selected.model,max_model_len:4096}]});
    requests.push({url,...JSON.parse(options.body)});
    const frame=(delta,finish_reason=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n';
    return new Response(frame({reasoning:'hidden'})+frame({content:'Meadow '})+frame({content:'Checking'},'stop')+'data: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
  });
  await svc.checkLocalHosts();
  const parts=[];
  const result=await svc.agent({...selected,messages,system:'Answer briefly.',onDelta:s=>parts.push(s)});
  assert.equal(result.text,'Meadow Checking');
  assert.equal(parts.join(''),result.text);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,baseUrl+'/chat/completions');
  assert.equal(requests[0].stream,true);
  assert.equal(requests[0].model,selected.model);
  assert.equal(requests[0].max_tokens,2048);
  assert.deepEqual(requests[0].chat_template_kwargs,{reasoning_effort:'off'});
});
