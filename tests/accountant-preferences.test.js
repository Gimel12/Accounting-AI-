import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, startServer } from './helpers.js';
import { GOOD_KEY, startMockClaude } from './mock-anthropic.js';

const model = 'qwen3.8-27b-local-fixture';
test('an accountant chooses a personal model and carries visible conversation between providers', async () => {
  const calls = [];
  const llm = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({data:[{id:model}]}));
    if (req.url !== '/v1/chat/completions') { res.statusCode = 404; return res.end('{}'); }
    const bytes = []; for await (const chunk of req) bytes.push(chunk);
    calls.push(JSON.parse(Buffer.concat(bytes)));
    res.end(JSON.stringify({choices:[{finish_reason:'stop', message:{role:'assistant',content:'Visible local answer'}}]}));
  });
  llm.listen(0, '127.0.0.1'); await once(llm, 'listening');
  const claude = await startMockClaude();
  const env = {CUADRA_AI_KEY:GOOD_KEY, CUADRA_AI_BASE_URL:claude.url, NEXGEN_LOCAL_AI_URL:'http://127.0.0.1:' + llm.address().port + '/v1', NEXGEN_LOCAL_AI_RUNTIME:'vllm'};
  let s;
  try {
    s = await startServer({env});
    const ok = r => { assert.equal(r.status, 200, r.data?.error); return r.data; };
    const bid = ok(await s.post('/businesses', {name:'Accountant model fixture'})).id;
    ok(await s.post('/ai/providers/local',{action:'refresh'}));
    assert.equal(ok(await s.call('/assistant/preferences')).provider, 'anthropic');
    assert.equal((await s.put('/assistant/preferences', {provider:'local',model:'unavailable'})).status, 400);
    const peerPassword = randomUUID();
    execFileSync(process.execPath, ['server/provision.js', '--data', s.data, 'accountant', 'peer-accountant'], {cwd:ROOT,input:peerPassword,stdio:['pipe','pipe','pipe']});
    const peer = s.session(); ok(await peer.login('peer-accountant', peerPassword));
    const client = s.session();
    const created = ok(await s.post('/access/users',{username:'read-only-client',grants:[{business_id:bid,permissions:[]}]}));
    ok(await client.login(created.username, created.temporaryPassword));
    ok(await client.post('/auth/password',{password:randomUUID()}));
    assert.equal((await client.call('/assistant/preferences')).status, 403);
    assert.equal((await client.put('/assistant/preferences',{provider:'local',model})).status, 403);

    const chat = ok(await s.post('/b/'+bid+'/assistant/chats')).id;
    const path = '/b/'+bid+'/assistant/chats/'+chat+'/messages';
    claude.script({thinking:'private-signature-content',text:'Visible cloud answer'});
    assert.equal((await s.stream(path,{text:'Start on Claude.'})).text, 'Visible cloud answer');
    const cloudRequests = claude.requests.length;
    assert.equal(ok(await s.put('/assistant/preferences',{provider:'local',model,effort:'low'})).model,model);
    const localSettings = ok(await s.call('/assistant'));
    assert.equal(localSettings.model, model);
    assert.equal(localSettings.provider, 'local');
    assert.equal(localSettings.configured, true);
    assert.equal(ok(await peer.call('/assistant/preferences')).provider, 'anthropic');
    assert.equal((await s.stream(path,{text:'Continue locally.'})).text, 'Visible local answer');
    assert.equal(claude.requests.length, cloudRequests);
    assert.match(JSON.stringify(calls[0].messages), /Visible cloud answer/);
    assert.doesNotMatch(JSON.stringify(calls[0].messages), /private-signature-content/);
    assert(!calls[0].messages.some(m => m.tool_calls || m.role === 'tool'));

    const dir = s.data; await s.stop({keep:true}); s = await startServer({env,data:dir});
    assert.equal(ok(await s.call('/assistant/preferences')).model, model);
    ok(await s.put('/assistant/preferences',{provider:'anthropic'}));
    claude.script({text:'Back on Claude.'});
    const returned = await s.stream(path,{text:'Continue on Claude.'});
    assert.equal(returned.text, 'Back on Claude.');
    const history = JSON.stringify(claude.requests.at(-1).body.messages);
    assert.match(history, /Visible local answer/);
    assert.doesNotMatch(history, /private-signature-content/);
    assert.ok(returned.chat.items.some(i => i.text === 'Visible cloud answer'));
  } finally {
    await s?.stop(); await claude.stop(); llm.closeAllConnections(); llm.close();
  }
});

test('vLLM Remote is an optional personal server, isolated from local even for identical model IDs', async () => {
  const ok = r => { assert.equal(r.status, 200, r.data?.error); return r.data; };
  const calls = {local:[],vllm:[]};
  let remoteModels = [model];
  async function runtime(provider) {
    const llm = createServer(async (req,res) => {
      res.setHeader('Content-Type','application/json');
      if (req.url === '/v1/models') {
        const models = provider === 'local' ? [model] : remoteModels;
        return res.end(JSON.stringify({data:models.map(id=>({id}))}));
      }
      if (req.url !== '/v1/chat/completions') { res.statusCode=404; return res.end('{}'); }
      const bytes = []; for await (const chunk of req) bytes.push(chunk);
      calls[provider].push(JSON.parse(Buffer.concat(bytes)));
      const useTool = provider === 'vllm' && calls.vllm.length === 1;
      const message = useTool ? {role:'assistant',reasoning_content:'private remote reasoning',content:null,
        tool_calls:[{id:'abc',type:'function',function:{name:'list_accounts',arguments:'{}'}}]} :
        {role:'assistant',content:'Answer from '+provider};
      res.end(JSON.stringify({choices:[{finish_reason:useTool ? 'tool_calls' : 'stop',message}]}));
    });
    llm.listen(0,'127.0.0.1'); await once(llm,'listening');
    return llm;
  }
  const local = await runtime('local'), remote = await runtime('vllm');
  const url = server => 'http://127.0.0.1:'+server.address().port+'/v1';
  const env = {NEXGEN_LOCAL_AI_URL:url(local),NEXGEN_LOCAL_AI_RUNTIME:'vllm'};
  let s;
  try {
    s = await startServer({env});
    const data = s.data;
    const config = join(data,'vllm-connection.json');
    const prefs = '/assistant/preferences';
    const remoteChoice = {provider:'vllm',model};
    const bid = ok(await s.post('/businesses',{name:'Two private servers'})).id;
    const chat = ok(await s.post('/b/'+bid+'/assistant/chats')).id;
    const path = '/b/'+bid+'/assistant/chats/'+chat+'/messages';
    ok(await s.post('/ai/providers/local',{action:'refresh'}));
    assert.equal(ok(await s.call(prefs)).vllm,undefined);
    assert.equal((await s.put(prefs,remoteChoice)).status,400);
    ok(await s.put(prefs,{provider:'local',model,effort:'low'}));
    assert.equal((await s.stream(path,{text:'Start locally.'})).text,'Answer from local');

    await s.stop({keep:true});
    // Simulate an installation from before personal preferences stored the host.
    const db = new DatabaseSync(join(data,'access.sqlite'));
    try { db.exec('ALTER TABLE accountant_ai_preferences DROP COLUMN provider'); } finally { db.close(); }
    writeFileSync(config,JSON.stringify({baseUrl:url(remote),model}),{mode:0o600});
    s = await startServer({env,data});
    const old = ok(await s.call(prefs));
    assert.equal(old.provider,'local');
    assert.equal(old.effort,'low');
    assert.equal(old.model,model);
    assert.deepEqual(old.vllm.models.map(m=>m.id),[model]);
    assert.doesNotMatch(JSON.stringify(old),/127\.0\.0\.1/);
    assert.equal((await s.put(prefs,{...remoteChoice,baseUrl:url(local)})).status,400);
    assert.equal((await s.put(prefs,{...remoteChoice,model:'not-loaded'})).status,400);

    const client = s.session();
    const created = ok(await s.post('/access/users',{username:'restricted-client',grants:[{business_id:bid,permissions:['use_agents']}]}));
    ok(await client.login(created.username,created.temporaryPassword));
    ok(await client.post('/auth/password',{password:randomUUID()}));
    assert.equal((await client.call(prefs)).status,403);
    assert.equal((await client.put(prefs,remoteChoice)).status,403);
    assert.equal((await client.post('/ai/providers/vllm',{action:'refresh'})).status,403);
    assert.equal((await client.stream(path,{text:'No access.'})).status,403);
    assert.equal(ok(await s.put(prefs,remoteChoice)).provider,'vllm');
    const status = ok(await s.call('/assistant'));
    assert.equal(status.provider,'vllm');
    assert.equal(status.configured,true);
    assert.equal(status.effort,null);
    const answer = await s.stream(path,{text:'Continue with remote.'});
    assert.equal(answer.text,'Answer from vllm');
    assert.equal(calls.local.length,1);
    assert.equal(calls.vllm.length,2);
    assert.match(JSON.stringify(calls.vllm[0].messages),/Answer from local/);
    assert.ok(calls.vllm[0].tools.some(t=>t.function.name==='list_accounts'));
    assert.equal(calls.vllm[1].messages.at(-1).role,'tool');
    assert.doesNotMatch(JSON.stringify([answer.events,calls.vllm[1]]),/private remote reasoning/);

    await s.stop({keep:true});
    s = await startServer({env,data});
    assert.equal(ok(await s.call(prefs)).provider,'vllm');
    remoteModels = ['other-model'];
    ok(await s.post('/ai/providers/vllm',{action:'refresh'}));
    assert.equal(ok(await s.call('/assistant')).configured,false);
    assert.equal(ok(await s.call(prefs)).model,model);
    assert.equal((await s.stream(path,{text:'Do not switch servers.'})).status,409);
    assert.equal((await s.put(prefs,remoteChoice)).status,400);
    assert.equal(calls.local.length,1);
    assert.equal(calls.vllm.length,2);

    await s.stop({keep:true});
    unlinkSync(config);
    s = await startServer({env,data});
    const stale = ok(await s.call(prefs));
    assert.equal(stale.vllm,undefined);
    assert.equal(stale.provider,'vllm');
    assert.equal(ok(await s.call('/assistant')).configured,false);
    ok(await s.put(prefs,{provider:'local',model}));
    assert.equal((await s.stream(path,{text:'Back to local.'})).text,'Answer from local');
    const history = calls.local.at(-1).messages;
    assert.match(JSON.stringify(history),/Answer from vllm/);
    assert.ok(!history.some(m=>m.role==='tool' || m.tool_calls));
  } finally {
    await s?.stop();
    for (const server of [local,remote]) { server.closeAllConnections(); server.close(); }
  }
});
