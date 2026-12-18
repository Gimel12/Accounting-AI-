// Exercise the provider service with real, controllable ReadableStreams. The
// injected transport never dials an external endpoint or uses a real key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createAiProviderService } from '../server/ai-providers.js';

const key = 'test-fixture-credential';
const secret = 'model-private-thought';
const model = 'fixture-chat';
const tool = { name:'books', description:'Read books', input_schema:{type:'object',properties:{}} };
const text = 'Balance 💡';
const first = 'Balance ';
const message = value => ({type:'message',role:'assistant',content:[{type:'output_text',text:value}]});
const complete = output => ({type:'response.completed',response:{status:'completed',output,usage:{input_tokens:12,output_tokens:5}}});
const delta = value => ({type:'response.output_text.delta',delta:value});
const start = {type:'message_start',message:{role:'assistant',content:[],usage:{input_tokens:12}}};
const block = (index,content_block) => ({type:'content_block_start',index,content_block});
const add = (index,delta) => ({type:'content_block_delta',index,delta});
const end = index => ({type:'content_block_stop',index});
const stop = stop_reason => [{type:'message_delta',delta:{stop_reason},usage:{output_tokens:5}},{type:'message_stop'}];
const local = (delta,finish_reason=null) => ({choices:[{index:0,delta,finish_reason}]});
const native = (content,extra={}) => ({message:{role:'assistant',content,...extra},done:false});
const finish = {...native(''),done:true,done_reason:'stop',prompt_eval_count:12,eval_count:5};
const sse = event => ': ping\r\n' + 'data: ' + (typeof event==='string'?event:JSON.stringify(event)) + '\r\n\r\n';

async function fixture(t,provider) {
  const directory = mkdtempSync(join(tmpdir(),'provider-stream-'));
  const requests = [], responses = [], deltas = [];
  const env = {NEXGEN_LOCAL_AI_URL:'http://127.0.0.1:9/v1'};
  if (provider==='ollama') writeFileSync(join(directory,'ollama-connection.json'),JSON.stringify({baseUrl:env.NEXGEN_LOCAL_AI_URL}));
  const service = createAiProviderService({directory,env,transport:async (url,init)=>{
    if (init.method==='GET') return Response.json({data:[{id:model}],models:[{id:model,name:model,size:100}]});
    requests.push(JSON.parse(init.body));
    return responses.shift();
  }});
  t.after(()=>{service.close();rmSync(directory,{recursive:true,force:true});});
  await service.update(provider,provider==='ollama'?{action:'refresh'}:{action:'save-key',key});
  function stream() {
    let controller,cancelled=false;
    const body = new ReadableStream({start(value){controller=value;},cancel(){cancelled=true;}});
    const ndjson=provider==='ollama';
    responses.push(new Response(body,{headers:{'Content-Type':ndjson?'application/x-ndjson':'text/event-stream; charset=utf-8'}}));
    const push = (...events) => {
      for (const e of events) {
        const raw=Buffer.from(ndjson?JSON.stringify(e)+'\n':sse(e));
        // Split the CRLFs and multi-byte characters as well as JSON tokens.
        for(let i=0;i<raw.length;i+=3) controller.enqueue(raw.subarray(i,i+3));
      }
    };
    return {push,close:()=>controller.close(),cancelled:()=>cancelled};
  }
  const run=options=>service.agent({provider,model,messages:[{role:'user',content:'Totals?'}],
    tools:[tool],onDelta:chunk=>deltas.push(chunk),...options});
  return {run,stream,deltas,requests,responses};
}

const flows={
  openai:[[ {type:'response.reasoning_summary_text.delta',delta:secret},delta(first) ],
    [delta('💡'),complete([message(text)])]],
  xai:[[delta(first)],[delta('💡'),{type:'response.output_item.done',output_index:0,item:message(text)},complete(undefined)]],
  anthropic:[[start,block(0,{type:'thinking',thinking:''}),add(0,{type:'thinking_delta',thinking:secret}),
    add(0,{type:'signature_delta',signature:'opaque'}),end(0),block(1,{type:'text',text:''}),add(1,{type:'text_delta',text:first})],
    [add(1,{type:'text_delta',text:'💡'}),end(1),...stop('end_turn')]],
  local:[[local({reasoning_content:secret,content:'<th'}),local({content:'INK data-id="x">'+secret+'</thi'}),local({content:'nk>'+first})],
    [local({content:'💡'},'stop'),{choices:[],usage:{prompt_tokens:12,completion_tokens:5}},'[DONE]']],
  ollama:[[native('<th',{thinking:secret}),native('ink>'+secret+'</th'),native('ink>'+first)],[native('💡'),finish]],
};
for(const [provider,[head,tail]] of Object.entries(flows)) {
  test(provider+' delivers answer text before completion, omits private fields, and preserves usage',async t=>{
    const f=await fixture(t,provider), stream=f.stream();
    const ready=Promise.withResolvers();
    const done=f.run({onDelta:chunk=>{f.deltas.push(chunk);ready.resolve();}});
    stream.push(...head);
    await Promise.race([ready.promise,done.then(()=>assert.fail('Returned before completion')),
      delay(1500,null,{ref:false}).then(()=>assert.fail('No incremental text'))]);
    assert.equal(f.deltas.join(''),first);
    stream.push(...tail);stream.close();
    const step=await done;
    assert.equal(f.deltas.join(''),text);
    assert.equal(step.text,text);
    assert.deepEqual(step.usage,{inputTokens:12,outputTokens:5,searches:0});
    assert.equal(f.requests.length,1);
    assert.equal(f.requests[0].stream,true);
    assert.ok(f.requests[0].tools.length);
    if(provider==='ollama')assert.equal(f.requests[0].think,false);
    if(provider==='anthropic')assert.deepEqual(step.messages.at(-1).content[0],
      {type:'thinking',thinking:secret,signature:'opaque'});
  });
}

test('Responses trusts completed calls, replays encrypted reasoning, and never emits argument fragments', async t=>{
  const f=await fixture(t,'openai'),s=f.stream();
  const fn={type:'function_call',call_id:'f1',name:tool.name,arguments:'{"a":1}'};
  const reasoning={type:'reasoning',encrypted_content:secret};
  s.push({type:'response.function_call_arguments.delta',delta:fn.arguments},complete([reasoning,fn]));s.close();
  const step=await f.run();
  assert.deepEqual(step.calls,[{id:'f1',name:tool.name,input:{a:1}}]);
  assert.deepEqual(f.deltas,[]);
  const next=f.stream();next.push(delta('Report'),complete([message('Report')]));next.close();
  await f.run({messages:[...step.messages,{role:'tool',id:'f1',content:'ok'}]});
  assert.deepEqual(f.requests[1].input.slice(-3),[reasoning,fn,{type:'function_call_output',call_id:'f1',output:'ok'}]);
  assert.equal(f.deltas.join(''),'Report');
});

test('Claude reconstructs strict tool inputs, search pauses, server blocks and citations', async t=>{
  const f=await fixture(t,'anthropic'),s=f.stream();
  s.push(start,block(0,{type:'tool_use',id:'f2',name:tool.name,input:{}}),
    add(0,{type:'input_json_delta',partial_json:'{"a":'}),add(0,{type:'input_json_delta',partial_json:'2}'}),
    end(0),...stop('tool_use'));s.close();
  assert.deepEqual((await f.run()).calls,[{id:'f2',name:tool.name,input:{a:2}}]);
  const search=f.stream();
  search.push(start,block(0,{type:'server_tool_use',name:'web_search',id:'s1',input:{}}),
    add(0,{type:'input_json_delta',partial_json:'{"query":"news"}'}),end(0),...stop('pause_turn'));search.close();
  const pause=await f.run({web:true,tools:[]});
  assert.equal(pause.paused,true);
  assert.deepEqual(f.deltas,[]);
  const next=f.stream(),citation={type:'web_search_result_location',url:'https://example.org/news',title:'News'};
  next.push(start,block(0,{type:'web_search_tool_result',tool_use_id:'s1',content:[{encrypted_content:secret}]}),end(0),
    block(1,{type:'text',text:''}),add(1,{type:'text_delta',text:'News'}),add(1,{type:'citations_delta',citation}),
    end(1),...stop('end_turn'));next.close();
  const answer=await f.run({web:true,tools:[],messages:pause.messages});
  assert.deepEqual(f.requests.at(-1).messages.at(-1).content[0].input,{query:'news'});
  assert.deepEqual(f.deltas,['News']);
  assert.equal(answer.text,'News [example.org](https://example.org/news)');
  assert.deepEqual(answer.sources,[{url:citation.url,title:'News'}]);
});

for(const provider of ['local','ollama']) {
  test(provider+' keeps tool arguments private, creates local IDs and links the next request',async t=>{
    const f=await fixture(t,provider),s=f.stream();
    if(provider==='ollama')s.push(native('',{tool_calls:[{function:{name:tool.name,arguments:{a:3}}}]}),finish);
    else s.push(local({tool_calls:[{index:0,type:'function',function:{name:tool.name,arguments:'{"a":'}}]}),
      local({tool_calls:[{index:0,function:{arguments:'3}'}}]},'tool_calls'),'[DONE]');
    s.close();
    const answer=await f.run(), id=answer.calls[0].id;
    assert.deepEqual(answer.calls,[{id,name:tool.name,input:{a:3}}]);
    assert.deepEqual(f.deltas,[]);
    const next=f.stream();
    if(provider==='ollama')next.push(native('Report'),finish);
    else next.push(local({content:'Report'},'stop'),'[DONE]');
    next.close();
    await f.run({messages:[...answer.messages,{role:'tool',id,content:'3'}]});
    assert.deepEqual(f.requests.at(-1).messages.at(-1),provider==='ollama'
      ?{role:'tool',tool_name:tool.name,content:'3'}:{role:'tool',tool_call_id:id,content:'3'});
    assert.equal(f.deltas.join(''),'Report');
  });
}

test('echoes split across deltas cannot reveal any part of the credential',async t=>{
  const f=await fixture(t,'openai'),s=f.stream();
  s.push(delta('Hello '+key.slice(0,5)),delta(key.slice(5,12)),delta(key.slice(12)),complete([message('Hello '+key)]));s.close();
  await assert.rejects(f.run(),e=>e.status===502&&!e.message.includes(key));
  assert.deepEqual(f.deltas,['Hello ']);
  assert.equal(f.requests.length,1);
});

test('listener failures keep their original identity, cancel the body and prevent later output',async t=>{
  const f=await fixture(t,'xai'),s=f.stream(),error=new Error('access revoked');
  s.push(delta('first.'),delta('later'));
  await assert.rejects(f.run({onDelta:chunk=>{f.deltas.push(chunk);throw error;}}),e=>e===error);
  assert.equal(s.cancelled(),true);
  assert.deepEqual(f.deltas,['first.']);
  assert.equal(f.requests.length,1);
});

test('aborting a stalled response stops reading immediately and never reissues the request',async t=>{
  const f=await fixture(t,'openai'),s=f.stream(),controller=new AbortController(),ready=Promise.withResolvers();
  const done=f.run({signal:controller.signal,onDelta:()=>ready.resolve()});
  s.push(delta('partial'));
  await ready.promise;
  controller.abort();
  await assert.rejects(done,{name:'AbortError'});
  assert.ok(s.cancelled());
  assert.equal(f.requests.length,1);
});

test('nonstreaming fallback is validated before display and never triggers a second request',async t=>{
  const f=await fixture(t,'openai');
  f.responses.push(Response.json({output:[message('Ready')]}),Response.json({output:[message(key)]}));
  assert.equal((await f.run()).text,'Ready');
  await assert.rejects(f.run(),{status:502});
  assert.deepEqual(f.deltas,['Ready']);
  assert.equal(f.requests.length,2);
});

test('incomplete, damaged or failed streams never return tool calls or expose upstream errors',async t=>{
  for(const [provider,events] of [
    ['openai',[delta('partial')]],['xai',[{type:'response.failed',error:{message:secret}}]],
    ['local',[local({tool_calls:[{index:0,function:{name:tool.name,arguments:'{}'}}]}),'[DONE]']],
    ['ollama',[native(''),{error:secret}]],
    ['anthropic',[start,block(0,{type:'tool_use',name:tool.name,id:'t1',input:{}}),
      add(0,{type:'input_json_delta',partial_json:'{"bad":'}),end(0),...stop('tool_use')]],
  ]) {
    const f=await fixture(t,provider),s=f.stream();
    s.push(...events);s.close();
    await assert.rejects(f.run(),e=>e.status===502&&!e.message.includes(secret));
    assert.equal(f.requests.length,1);
  }
});
