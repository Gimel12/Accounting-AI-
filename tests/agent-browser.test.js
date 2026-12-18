import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import https from 'node:https';
import dns from 'node:dns/promises';
import { chromium } from 'playwright-core';
import { publicUrl, publicRequest } from '../server/agent-network.js';
import { browserOpen, browserFill, browserStatus, browserClose, browserTakeover, browserSnapshot, browserRevoke } from '../server/agent-browser.js';

const url = 'https://forms.example.com/llc';
const address = {address:'93.184.216.34', family:4};
const html = `<!doctype html><title>New company</title><h1>Start &amp; save</h1>
  <script>SECRET</script><a href="/ask">More info</a><a href="javascript:alert()">Javascript</a>
  <a href="http://localhost/">No</a><a href="https://127.0.0.1/">No</a>
  <form><input name="company" id="n" value="SECRET"><label for="n">Company name</label>
    <label>State <select name="state"><option>Nevada</option><option>Florida</option></select></label>
    <input type="password" name="secret"><input name="ssn"><input type="hidden" name="session" value="SECRET">
    <textarea name="notes">SECRET</textarea><input disabled name="disabled"><input name="credit card number">
    <button>Submit</button></form>`;

function mockWeb(t, respond) {
  t.mock.method(dns,'lookup',async () => [address]);
  const calls = [];
  t.mock.method(https,'request',(target,opts,cb) => {
    const req = new EventEmitter();
    req.end = body => {
      const call = {target,opts,body};
      calls.push(call);
      const {status = 200, headers = {'content-type':'text/html'},text=html} = respond?.(call) || {};
      const res = Readable.from([Buffer.from(text)]);
      res.statusCode = status;
      res.headers = headers;
      cb(res);
    };
    return req;
  });
  return calls;
}

test('rejects credentials, non-HTTPS, alternate ports, internal hosts and encoded IPs', () => {
  for (const v of ['http://example.com','file:///etc/a','https://user:pass@example.com','https://example.com:8080',
    'https://localhost','https://a.local','https://test.internal','https://foo.home.arpa','https://127.1','https://0x7f000001',
    'https://2130706433','https://[::1]','https://%31%32%37.0.0.1','https://[::ffff:192.168.1.1]','https://accounting.mrfinancebizz.com',
    'https://example.com/'+'奇'.repeat(3000)]) assert.throws(()=>publicUrl(v), /public HTTPS/);
  assert.equal(publicUrl('https://example.com:443').href,'https://example.com/');
});

test('rejects the whole DNS set if any result is not public', async t => {
  let ip;
  t.mock.method(dns,'lookup',async()=>[address,{address:ip,family:ip.includes(':') ? 6 : 4}]);
  t.mock.method(https,'request',()=>assert.fail());
  for (ip of ['127.0.0.1','100.64.1.1','169.254.169.254','172.16.1.1','10.1.1.2','192.168.0.2','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1']) {
    await assert.rejects(publicRequest(url),/public HTTPS/);
  }
  assert.equal(https.request.mock.callCount(),0);
});

test('pins the validated DNS answer to the TLS request, enforces caps and avoids redirects', async t => {
  const calls = mockWeb(t,()=>({status:302,headers:{location:'https://other.example.com/'}}));
  const result = await publicRequest(url,{method:'POST',headers:{Authorization:'Bearer test'},body:'{}'});
  assert.equal(result.status,302);
  assert.equal(calls.length,1);
  assert.equal(calls[0].target.hostname,'forms.example.com');
  const opts = calls[0].opts;
  assert.equal(opts.agent,false);
  assert.equal(opts.rejectUnauthorized,true);
  assert.equal(opts.autoSelectFamily,false);
  opts.lookup('forms.example.com',{},(err,ip,family) => {
    assert.ifError(err);assert.deepEqual({address:ip,family},address);
  });
  assert.equal(dns.lookup.mock.callCount(),1);
  await assert.rejects(publicRequest(url,{maxBytes:5}),/too large/);
  await assert.rejects(publicRequest(url,{headers:{HOST:'localhost'}}),/Unsupported/);
  await assert.rejects(publicRequest(url,{signal:AbortSignal.abort()}));
  assert.equal(calls.length,2);
});

test('reader strips form values and scripts, scopes drafts, and cannot submit or take over', async t => {
  const calls = mockWeb(t);
  const scope='client/book/chat';
  const page = await browserOpen(scope,url);
  assert.equal(page.mode,'reader');
  assert.equal(page.title,'New company');
  assert.match(page.text,/Start & save/);
  assert.doesNotMatch(JSON.stringify(page), /SECRET/);
  assert.deepEqual(page.links,[{label:'More info',url:'https://forms.example.com/ask'}]);
  assert.deepEqual(page.fields,[
    {id:'f1',label:'Company name',type:'text'},
    {id:'f2',label:'State',type:'select',options:['Nevada','Florida']},
    {id:'f3',label:'notes',type:'textarea'},
  ]);
  assert.deepEqual(browserSnapshot(scope),page);
  page.fields.splice(0);
  assert.equal(browserSnapshot(scope).fields.length,3);
  const values={pageId:page.pageId,fields:[{id:'f1',value:'Demo LLC'},{id:'f2',value:'Nevada'}]};
  await assert.rejects(browserFill('other/book/chat',values),/changed/);
  assert.equal(browserStatus('other/book/chat'),null);
  await assert.rejects(browserFill(scope,{...values,pageId:'made-up'}));
  for (const invalid of [{id:'f1',value:'123-45-6789'},{id:'f2',value:'Other'},{id:'f4',value:'Submit'}]) {
    await assert.rejects(browserFill(scope,{...values,fields:[invalid]}));
  }
  assert.deepEqual(browserStatus(scope).draft,[]);
  const filled = await browserFill(scope,values);
  assert.equal(filled.submitted,false);
  assert.deepEqual(filled.filled,[{label:'Company name',value:'Demo LLC'},{label:'State',value:'Nevada'}]);
  assert.deepEqual(browserStatus(scope).draft,filled.filled.map((item,i)=>({id:'f'+(i+1),...item})));
  const edit = await browserFill(scope,{pageId:page.pageId,fields:[{id:'f2',value:'Florida'}]});
  assert.deepEqual(edit.filled,[{label:'State',value:'Florida'}]);
  assert.equal(browserStatus(scope).draft.length,2);
  await assert.rejects(browserOpen(scope,url),/draft/);
  await assert.rejects(browserTakeover(scope),/cloud/);
  await browserClose(scope);
  assert.equal(browserSnapshot(scope),null);
  assert.equal(calls.length,1);
  assert.equal(calls[0].opts.method,'GET');
  assert.equal(calls[0].body,undefined);
});

test('reader proposes redirect targets for approval and bounds snapshots', async t => {
  const calls = mockWeb(t,({target})=>target.pathname === '/llc' ?
    {status:302, headers:{location:'/new'}} :
    {text:'x'.repeat(10000)+('<select name="country">'+('<option>'+'x'.repeat(120)+'</option>').repeat(80)+'</select>').repeat(20)});
  const redirect = await browserOpen('redirect',url);
  assert.equal(calls.length,1);
  assert.equal(redirect.links[0].url,'https://forms.example.com/new');
  const next = await browserOpen('redirect',redirect.links[0].url);
  assert.notEqual(next.pageId,redirect.pageId);
  assert.ok(JSON.stringify(next).length<=25000);
  await browserClose('redirect');
});

// No live web, browser sessions or provider credentials needed by the suite.
function mockCloud(t, failConnect=false) {
  const calls = mockWeb(t,({target,body})=>{
    assert.equal(target.hostname,'api.browserbase.com');
    const reply = !body ? {debuggerFullscreenUrl:'https://www.browserbase.com/live?token=temporary'}
      : JSON.parse(body).status ? {} : {id:'session-id',connectUrl:'wss://connect.browserbase.com?apiKey=private'};
    return {text:JSON.stringify(reply)};
  });
  const cdp = new EventEmitter();
  const actions = [];
  cdp.send = async (method,params)=>actions.push({method,params});
  cdp.detach = async()=>{};
  const context = new EventEmitter();
  const page = {
    url:()=>url, context:()=>context, goto:async()=>{
      cdp.emit('Fetch.requestPaused',{requestId:'0',request:{url,method:'GET'},resourceType:'Document'});
      return {ok:()=>true};
    },
    evaluate:async (fn,values)=>{
      if (!values) return html;
      actions.push({method:'write',values});
      return true;
    },
  };
  context.pages = ()=>[page];
  context.newCDPSession = async()=>cdp;
  context.setOffline = async value=>actions.push({method:'offline',value});
  t.mock.method(chromium,'connectOverCDP',async()=>{
    if (failConnect) throw new Error('private key in raw transport error');
    return {contexts:()=>[context],isConnected:()=>true,close:async()=>{}};
  });
  return {calls,actions,cdp};
}

test('cloud browser isolates the approved page, goes offline for edits and permanently yields control', async t=>{
  const {calls,actions,cdp} = mockCloud(t);
  const scope='u/b/c';
  const opening = browserOpen(scope,url,{apiKey:'private'});
  await assert.rejects(browserOpen(scope,url,{apiKey:'private'}), /in progress/);
  const page = await opening;
  assert.equal(page.mode,'cloud');
  assert.equal(calls.length,1);
  const settings=JSON.parse(calls[0].body);
  assert.equal(settings.keepAlive,false);
  assert.equal(settings.browserSettings.recordSession,false);
  assert.equal(settings.browserSettings.logSession,false);
  assert.deepEqual(settings.browserSettings.allowedDomains,['forms.example.com']);
  assert.equal(actions.find(a=>a.method==='offline').value,true);
  assert.ok(actions.some(a=>a.method==='Fetch.continueRequest'));
  for (const [i, method] of ['GET','POST','GET'].entries()) {
    cdp.emit('Fetch.requestPaused',{requestId:i,request:{url,method},resourceType:i ? 'Document':'XHR'});
    assert.equal(actions.at(-1).method,'Fetch.failRequest');
  }
  const edit={pageId:page.pageId,fields:[{id:'f1',value:'Test LLC'}]};
  await browserFill(scope,edit);
  assert.equal(actions.at(-1).method,'write');
  assert.doesNotMatch(JSON.stringify([browserStatus(scope),page]), /private|session-id/);
  const handoff = await browserTakeover(scope);
  assert.match(handoff.url,/live\?token=/);
  assert.equal(actions.at(-1).value,false);
  assert.equal(browserSnapshot(scope),null);
  assert.equal(browserStatus(scope).takenOver,true);
  await assert.rejects(browserOpen(scope,url),/control/);
  await assert.rejects(browserFill(scope,edit),/changed/);
  await assert.rejects(browserTakeover('u2/b/c'),/cloud/);
  await browserClose(scope);
  assert.equal(browserStatus(scope),null);
  assert.equal(JSON.parse(calls.at(-1).body).status,'REQUEST_RELEASE');
});

test('failed cloud connection releases session, masks credentials and leaves no state', async t=>{
  const {calls} = mockCloud(t,true);
  await assert.rejects(browserOpen('failure',url,{apiKey:'private'}), e=>!e.message.includes('private') && e.status===502);
  assert.equal(browserStatus('failure'),null);
  assert.equal(JSON.parse(calls.at(-1).body).status,'REQUEST_RELEASE');
});

test('removing a key cancels pending opens and releases only its existing sessions', async t=>{
  const {calls}=mockCloud(t);
  const config={apiKey:'private',version:'account-version'};
  await browserOpen('active',url,config);
  await browserOpen('other',url,{...config,version:'other-version'});
  const pending=browserOpen('pending',url,config);
  await browserRevoke(config.version);
  await assert.rejects(pending);
  assert.equal(browserStatus('active'),null);
  assert.equal(browserStatus('pending'),null);
  assert.equal(browserStatus('other').mode,'cloud');
  assert.equal(calls.filter(c=>c.body && JSON.parse(c.body).status==='REQUEST_RELEASE').length,1);
  await browserClose('other');
});

test('public-page results prioritize main content over navigation menus', async t=>{
  const menu='<nav>'+Array.from({length:100},(_,n)=>'<a href="/menu/'+n+'">Menu</a>').join('')+'</nav>';
  mockWeb(t,()=>({text:menu+'<main><p>'+('details '.repeat(50))+'</p><a href="/apply">Application</a></main>'}));
  const page=await browserOpen('menu',url);
  assert.equal(page.links[0].label,'Application');
  assert.doesNotMatch(page.text,/Menu/);
  await browserClose('menu');
});
