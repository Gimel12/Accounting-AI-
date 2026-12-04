import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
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
