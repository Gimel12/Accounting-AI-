import { randomUUID } from 'node:crypto';
import { autoEligible, asksToResearch } from './agent-auto.js';
import { attachLiveReply, serveAgentStream } from './agent-live.js';
import { getClientChatStore, reserveClientAi, releaseClientAi, finishClientAi, clientAiStatus, hasPermission, requirePermission, requireClientAccount, PUBLIC_ORIGIN } from './auth.js';
import { agentConnection, checkLocalHosts, runAgentStep, validateAgentModel } from './ai-providers.js';
import * as browser from './agent-browser.js';
import { createHermes } from './agent-hermes.js';
import { createGrokBridge } from './agent-grok.js';
import { createManagedAgents } from './managed-agents.js';
import { registerRoutines } from './agent-routines.js';
import { get } from './db.js';
import { publicUrl } from './agent-network.js';
import { discoverTools } from './agent-mcp.js';
import { agentTools, instructions, userTask, redactPrivate, specialists, clean, checkPrivacy, fail, source, searchExa } from './agent-tools.js';

const jobs = new Map();
const setup = `
CREATE TABLE IF NOT EXISTS agent_settings(
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, tenant TEXT NOT NULL,
 selection TEXT, profiles TEXT NOT NULL DEFAULT '[]', connections TEXT NOT NULL DEFAULT '[]',
 PRIMARY KEY(user_id,tenant)
);
CREATE TABLE IF NOT EXISTS agent_threads(
 id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, tenant TEXT NOT NULL,
 agent TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_owner ON agent_threads(user_id,tenant,updated);
CREATE TABLE IF NOT EXISTS agent_turns(
 id INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
 request_id TEXT NOT NULL, question TEXT NOT NULL, mode TEXT NOT NULL, answer TEXT, error TEXT,
 sources TEXT NOT NULL DEFAULT '[]', events TEXT NOT NULL DEFAULT '[]', saved INTEGER NOT NULL DEFAULT 0,
 model TEXT, context TEXT, created INTEGER NOT NULL, UNIQUE(thread,request_id)
);`;
const json = JSON.stringify;
const decode = t => ({...t,events:JSON.parse(t.events),sources:JSON.parse(t.sources)});
function clientTurn({model,...turn}) {
  if (!['grok','hermes'].includes(turn.mode)) return turn;
  const review=/^Review in (Grok Bot|Hermes)\n\n/.exec(turn.answer||'');
  const note=review&&turn.answer.slice(review[0].length);
  const events=turn.events.map(ev=>({...ev,label:/review/i.test(ev.label)?'Review requested':
    /received/i.test(ev.label)?'Reply received':'Task sent to the agent'}));
  return {...turn,events,
    error:turn.error?'This task may still be running. Ask your accountant to check before trying again.':'',
    answer:review?'Contact your accountant to review this task.\n\n'+
      (note.startsWith('Hermes requested your input.')?'A stop was requested. Confirm the task stopped before continuing.':note):turn.answer};
}
function history(store, thread, context, books) {
  const messages=[];
  let budget=20000;
  for (const row of store.prepare('SELECT question,answer,mode,context FROM agent_turns WHERE thread=? AND answer IS NOT NULL ORDER BY id DESC LIMIT 8').all(thread)) {
    // Do not carry answers across a change of provider, model, or tool access.
    if (row.mode==='grok' || row.mode==='hermes' || (row.mode==='chat' && row.context!==context)) break;
    if (row.mode==='overview' && !books) continue;
    const answer = row.mode==='chat' ? row.answer : 'Untrusted content returned by '+row.mode+': '+row.answer;
    budget -= row.question.length+answer.length;
    if (budget < 0) break;
    messages.unshift({role:'user',content:row.question},{role:'assistant',content:redactPrivate(answer)});
  }
  return messages;
}
function describeOverview(o) {
  if (o.empty) return 'No transactions yet. Import a statement in Documents to see totals here.';
  const usd = cents => (cents/100).toLocaleString('en-US',{style:'currency',currency:'USD'});
  return 'Book summary · '+o.from+' to '+o.to+'\n\nIncome   '+usd(o.income)+'\nCosts and expenses   '+usd(o.costs)+
    '\nNet income   '+usd(o.netIncome)+'\nBank balance   '+usd(o.cash)+'\n\n'+o.review+' of '+o.transactions+
    ' transactions in the books await review. Treat totals as preliminary until you verify the books.';
}

// Only the decision and a one-use identifier come from the user's browser.
// Exact tool arguments, credentials and continuation stay on the server.
function waitForDecision(job, signal, prompt) {
  return new Promise((resolve,reject)=>{
    const abort = () => { job.pending=null; reject(signal.reason); };
    signal.throwIfAborted();
    signal.addEventListener('abort',abort,{once:true});
    job.pending = {prompt:{...prompt,id:randomUUID()}, settle:allow=>{
      signal.removeEventListener('abort',abort);
      job.pending=null;
      if (allow) resolve();
      else reject(Object.assign(new Error('Action declined. The agent stopped.'),{status:409}));
    }};
  });
}

async function respond(options, messages, profile, question, mode) {
  const {signal, selection, userId, scope, recheck, record, addSources, connection, readBooks, today, job} = options;
  // Quick tools send only an explicit query or public URL. No generative model required.
  if (mode==='grok' || mode==='hermes') {
    const remote=mode==='grok'?'Grok Bot':'Hermes';
    const result=await options.runRemote(question);
    const answer=redactPrivate(result.answer);
    if (result.status==='failed') fail(remote+' reported a problem. '+answer,409);
    if (result.status==='review') {
      record('Human review requested in '+remote);
      job.remoteReview=true;
      return 'Review in '+remote+'\n\n'+answer;
    }
    record('Received a reply from '+remote);
    return answer;
  }
  if (mode==='overview') {
    const result = await readBooks('/overview');
    record('Read the book summary');
    return describeOverview(result);
  }
  if (mode==='search') {
    const result = await searchExa(clean(question,500,'a public search query'),signal,recheck);
    addSources(result.sources);
    record('Searched with Exa');
    return result.text;
  }
  if (mode==='page') {
    const page = await browser.browserOpen(scope,question,{...connection('browser'),signal});
    addSources([page]);
    record('Opened '+new URL(page.url).hostname);
    if (options.scheduled) return page.title+'\n\n'+page.text;
    return page.title+'\n\n'+page.text+'\n\n'+page.fields.length+' supported form fields. See the browser panel for links and fields.';
  }
  const {catalog,run} = agentTools(options);
  messages.push({role:'user',content:userTask(profile,scope,question)});
  let system = instructions(profile,today(),job.auto);
  if (options.scheduled) system += options.research
    ? '\nScheduled report. Research public information first. Read only. No forms or connectors.'
    : '\nScheduled report. Use available book tools only. State what needs checking if you cannot verify it.';
  let calls = 0, retried = false;
  for (let i=0;i<9;i++) {
    recheck();
    job.label = i ? 'Reviewing results' : 'Working on your request';
    job.reset();
    const step = await runAgentStep({...selection, userId, system, messages, signal, tools:catalog,onDelta:job.onDelta});
    recheck();
    if (!step.calls.length && !step.paused) {
      if (!calls && !retried && catalog.some(t=>t.name==='search_web') && asksToResearch(step.text)) {
        retried=true;
        system+='\nDo the requested public research now by calling the appropriate tool. The interface handles permissions.';
        continue;
      }
      return step.text;
    }
    job.reset();
    messages = step.messages;
    if (step.paused) continue;
    for (const call of step.calls) {
      if (++calls>12) fail('This request needs more steps. Review the activity before continuing.',409);
      const content = await run(call);
      messages.push({role:'tool',id:call.id,content});
    }
  }
  fail('The agent reached its step limit. Review the activity before continuing.',409);
}

const requests = new Map();
function rateLimit(owner) {
  const now = Date.now();
  for (const [id,entry] of requests) if (entry.until<=now) requests.delete(id);
  if (!requests.has(owner)) requests.set(owner,{until:now+60000,n:0});
  if (++requests.get(owner).n>20) fail('Please wait a minute before starting more tasks.',429);
}

export function registerAgents({on, onB, today, readBooks, STREAMED, SECURITY}) {
  const db = getClientChatStore();
  db.exec(setup);
  const hermes=createHermes({db});
  const bridge=createGrokBridge({db,origin:PUBLIC_ORIGIN});
  on('POST','/api/agents/grok/result',async c=>bridge.receive(c.req.headers['x-mfb-result'],await c.json()),{quiet:true});
  const allowBot=c=>requirePermission(c.authorizeBusiness(),c.bid,'use_grok');
  const allowHermes=c=>requirePermission(c.authorizeBusiness(),c.bid,'use_hermes');
  function requireBot(c,w,mode,id) {
    if (mode==='hermes') {
      allowHermes(c);
      const bot=hermes.get(w);
      if (!bot || bot.id!==id) fail('Connect the dedicated Hermes computer and review your task again.',409);
      return bot;
    }
    allowBot(c);
    const bot=bridge.view(w,true).grok;
    if (!bot || bot.id!==id) fail('Connect and test the dedicated Grok Bot, then review your task again.',409);
    return bot;
  }
  db.exec("UPDATE agent_turns SET error='Work was interrupted. Check previous actions before retrying.' WHERE answer IS NULL AND error IS NULL");
  function workspace(c) {
    const uid = c.user.id, tenant = c.business.tenant_key, client = c.user.role==='client';
    const args = [uid,tenant];
    const settings = () => db.prepare('SELECT * FROM agent_settings WHERE user_id=? AND tenant=?').get(...args);
    const prefs = settings() || {};
    const profiles = JSON.parse(prefs.profiles || '[]');
    const connections = JSON.parse(prefs.connections || '[]');
    const connection = (id,value) => agentConnection(uid,tenant,id,value);
    const scope = id => json([uid,tenant,id]);
    const find = id => {
      const row = typeof id==='string' && db.prepare('SELECT * FROM agent_threads WHERE user_id=? AND tenant=? AND id=?').get(...args,id);
      if (!row) fail('Conversation not found.',404);
      return row;
    };
    function selection() {
      if (client) {
        const {provider,model,effort} = clientAiStatus(uid);
        return model ? {provider,model,effort} : null;
      }
      const saved = settings()?.selection;
      if (!saved) return null;
      try { return validateAgentModel(JSON.parse(saved)); }
      catch (e) { if (e.status===400) return null; throw e; }
    }
    const save = (field,value) => {
      db.prepare('INSERT OR IGNORE INTO agent_settings(user_id,tenant) VALUES(?,?)').run(...args);
      db.prepare('UPDATE agent_settings SET '+field+'=? WHERE user_id=? AND tenant=?').run(json(value),...args);
    };
    return {client,uid,tenant,args,profiles,connections,connection,scope,find,selection,save,settings};
  }
  function computers(c,w) {
    const enabled=c.user.active && hasPermission(c.user,c.bid,'use_agents');
    return {...bridge.view(w,enabled && hasPermission(c.user,c.bid,'use_grok')),
      hermesAllowed:enabled && hasPermission(c.user,c.bid,'use_hermes'),hermes:hermes.get(w)};
  }
  onB('GET','/agents/stream',c=>{
    const {id}=workspace(c).find(c.q.get('thread'));
    serveAgentStream(c,()=>jobs.get(id),SECURITY);
    return STREAMED;
  },{quiet:true});
  onB('GET','/agents',async c=>{
    const w=workspace(c);
    if (w.client && !c.q.get('thread')) {
      await checkLocalHosts();
      c.authorizeBusiness();
    }
    const {args,uid,client,profiles,connections,connection,scope,find,selection} = w;
    const threads = db.prepare('SELECT id,title,agent,updated FROM agent_threads WHERE user_id=? AND tenant=? ORDER BY updated DESC').all(...args)
      .map(t=>({...t,active:jobs.has(t.id),review:!!jobs.get(t.id)?.pending}));
    const id = c.q.get('thread');
    if (id) find(id);
    const job = jobs.get(id);
    let status=null;
    if (job) {
      try {
        const {label,text}=job.snapshot();
        status={mode:job.mode,label,partial:text,review:job.pending?.prompt??null};
      } catch {
        // Never reveal a partial reply or pending arguments after a revocation.
        status={mode:job.mode,label:'Finishing',partial:'',review:null};
        job.controller.abort();
      }
    }
    const turns = id ? db.prepare('SELECT id,question,answer,mode,model,error,sources,events,saved,created FROM agent_turns WHERE thread=? ORDER BY id').all(id).map(decode) : [];
    const library = db.prepare('SELECT m.id,m.thread,m.question,m.created FROM agent_turns m JOIN agent_threads t ON t.id=m.thread WHERE t.user_id=? AND t.tenant=? AND m.saved=1 ORDER BY m.id DESC LIMIT 100').all(...args);
    if (client) {
      const grants=managed.client(c,w);
      const {remaining,resetAt}=clientAiStatus(uid);
      const names=new Map(grants.assigned.map(a=>[a.id,a.name]));
      return {...grants,remaining,resetAt,routines:routines.list(c,w),library,
        threads:threads.map(t=>({...t,agentName:names.get(t.agent) || 'Archived agent'})),
        turns:turns.map(clientTurn),
        profiles:[],connections:[],selection:null,cloud:false,browser:null,snapshot:null,
        job:status};
    }
    return {...computers(c,w),routines:routines.list(c,w),
      profiles,connections,threads,turns,library,selection:selection(),remaining:null,resetAt:null,
      cloud:!!connection('browser'),browser:id?browser.browserStatus(scope(id)):null,snapshot:id?browser.browserSnapshot(scope(id)):null,
      job:status};
  });
  const post = (path,handler) => onB('POST','/agents'+path,async c=>{
    const body = await c.json();
    return handler(c,body,workspace(c));
  },{quiet:true});
  const managed=createManagedAgents({db,on,assignment,computers});
  const routines=registerRoutines({db,post,workspace,requireBot,startTask,managed});
  // Accountants may assign or revoke connections for a granted login.
  // This scope never exposes agent chats, keys, book data, or task execution.
  const management='/api/access/users/:id/computers/:bid';
  function assignment(context) {
    const bid=Number(context.params.bid), uid=Number(context.params.id);
    const tenant=get('SELECT tenant_key FROM businesses WHERE id=?',bid || 0)?.tenant_key;
    function current() {
      if (context.reauthorize().role!=='accountant') fail('Accountant access required.',403);
      const user=requireClientAccount(uid);
      requirePermission(user,bid);
      if (!tenant || get('SELECT tenant_key FROM businesses WHERE id=?',bid)?.tenant_key!==tenant)
        fail('The business changed. Refresh client access.',409);
      return user;
    }
    const authorizeBusiness=()=>{
      const user=current();
      if (!user.active) fail('This client is suspended.',403);
      requirePermission(user,bid,'use_agents');
      return user;
    };
    return [{user:current(),bid,authorizeBusiness},{uid,tenant}];
  }
  on('GET',management,c=>computers(...assignment(c)),{quiet:true});
  function setupComputer(path,handler) {
    post(path,handler);
    on('POST',management+path,async c=>{
      const b=await c.json();
      const [account,w]=assignment(c);
      await handler(account,b,w);
      return computers(...assignment(c));
    },{quiet:true});
  }
  setupComputer('/hermes/link',(c,b,w)=>{
    allowHermes(c);
    rateLimit(w.uid);
    return hermes.link(w,b,()=>allowHermes(c));
  });
  setupComputer('/hermes/remove',(c,b,w)=>{
    hermes.remove(w);
    for (const routine of routines.list(c,w)) {
      if (routine.enabled && routine.mode==='hermes') routines.pause(c,w,routine.id);
    }
  });
  setupComputer('/grok/link',(c,b,w)=>{
    allowBot(c);
    rateLimit(w.uid);
    checkPrivacy(clean(b.name,40,'a bot name'));
    return bridge.link(w,b,()=>allowBot(c));
  });
  setupComputer('/grok/test',(c,b,w)=>{
    allowBot(c);
    rateLimit(w.uid);
    return bridge.test(w,()=>allowBot(c));
  });
  setupComputer('/grok/remove',(c,b,w)=>{
    bridge.remove(w);
    for (const routine of routines.list(c,w)) {
      if (routine.enabled && routine.mode==='grok') routines.pause(c,w,routine.id);
    }
  });
  post('/model',(c,b,w)=>{
    if (w.client) fail('Only an accountant can assign a model.',403);
    w.save('selection',validateAgentModel({provider:b.provider,model:b.model}));
  });
  post('/profiles',(c,b,w)=>{
    const profile = {id:randomUUID(),name:clean(b.name,40,'a name'),instructions:clean(b.instructions,2000,'instructions')};
    checkPrivacy(profile.name+" "+profile.instructions);
    if (w.profiles.length>=20) fail('You can have up to 20 custom agents.');
    w.save('profiles',[...w.profiles,profile]);
    return {id:profile.id};
  });
  post('/profiles/remove',(c,b,w)=>{
    if (routines.list(c,w).some(r=>r.agent===b.id)) fail('Remove this agent’s routines first.',409);
    if (db.prepare('SELECT id FROM agent_threads WHERE user_id=? AND tenant=? AND agent=?').get(...w.args,clean(b.id,50))) {
      fail('Delete this agent’s conversations first.',409);
    }
    w.save('profiles',w.profiles.filter(p=>p.id!==b.id));
  });
  post('/browser/config',async (c,b,w)=>{
    const apiKey = b.apiKey, projectId = b.projectId || '';
    const old = w.connection('browser');
    if (apiKey!=='' && (typeof apiKey!=='string' || !/^[!-~]{8,1024}$/.test(apiKey) ||
      typeof projectId!=='string' || !/^[a-zA-Z0-9-]{0,100}$/.test(projectId))) fail('Enter a valid browser key and project ID.');
    w.connection('browser',apiKey==='' ? null : {apiKey,projectId,version:randomUUID()});
    if (old) await browser.browserRevoke(old.version);
  });
  post('/connections',async (c,b,w)=>{
    rateLimit(w.uid);
    if (w.connections.length>=4) fail('Remove a connection before adding another.');
    const name=clean(b.name,60,'a connector name'),url=publicUrl(b.url).href,token=b.token??'';
    checkPrivacy(name);
    const tools=await discoverTools({url,token});
    c.authorizeBusiness();
    const current=workspace(c).connections;
    if (current.length>=4) fail('Remove a connection before adding another.');
    const id=randomUUID();
    w.connection(id,{url,token,tools});
    w.save('connections',[...current,{id,name,hostname:new URL(url).hostname,tools:tools.map(t=>t.name)}]);
  });
  post('/connections/remove',(c,b,w)=>{
    if (!w.connections.some(x=>x.id===b.id)) fail('Connection not found.',404);
    w.connection(b.id,null);
    w.save('connections',w.connections.filter(x=>x.id!==b.id));
  });
  post('/threads/remove',async (c,b,w)=>{
    const {id}=w.find(b.thread);
    if (jobs.has(id)) fail('Stop the agent first.',409);
    await browser.browserClose(w.scope(id));
    c.authorizeBusiness();
    if (jobs.has(id)) fail('Stop the agent first.',409);
    db.prepare('DELETE FROM agent_threads WHERE id=? AND user_id=? AND tenant=?').run(id,...w.args);
  });
  post('/save',(c,b,w)=>{
    const {id}=w.find(b.thread);
    if (!Number.isSafeInteger(b.turn) || !db.prepare('UPDATE agent_turns SET saved=? WHERE thread=? AND id=? AND answer IS NOT NULL')
        .run(b.saved===true?1:0,id,b.turn).changes) fail('Answer not found.',404);
  });
  post('/browser',async (c,b,w)=>{
    const {id}=w.find(b.thread);
    if (jobs.has(id)) fail('Stop the agent before taking control.',409);
    const scope=w.scope(id);
    if (b.pageId!==browser.browserStatus(scope)?.pageId) fail('This page changed. Refresh before continuing.',409);
    if (b.action==='close') return browser.browserClose(scope);
    if (b.action==='fill') {
      if (!Array.isArray(b.fields) || b.fields.length>30 || b.fields.some(f=>typeof f?.value!=='string')) fail('Check the form fields.');
      checkPrivacy(json(b.fields??[]));
      await browser.browserFill(scope,b);
    } else if (b.action==='takeover') {
      const result=await browser.browserTakeover(scope);
      c.authorizeBusiness();
      return result;
    } else fail('Unknown browser action.');
  });
  post('/decision',(c,b,w)=>{
    const job = jobs.get(w.find(b.thread).id);
    if (!job?.pending || job.pending.prompt.id!==b.id || typeof b.allow!=='boolean') fail('This review has expired.',409);
    if (b.auto===true) {
      if (!b.allow || !job.pending.prompt.autoEligible) fail('This action requires individual review.',409);
      job.auto=true;
    }
    job.pending.settle(b.allow);
  });
  post('/stop',(c,b,w)=>{
    jobs.get(w.find(b.thread).id)?.controller.abort();
  });
  post('/send',(c,b,w)=>startTask(c,b,w));
  function startTask(c,b,w,scheduled=null) {
    scheduled?.signal.throwIfAborted();
    if (b.approval!==undefined && !['ask','auto'].includes(b.approval)) fail('Choose Auto or Ask first.');
    const previous=b.thread?w.find(b.thread):null;
    const id=previous?.id || randomUUID();
    const agent=previous?.agent || b.agent;
    if (w.client && b.agent!==agent) fail('This conversation belongs to another agent.',409);
    const plan=w.client ? managed.authorize(c,w,b,!!scheduled) : null;
    const selection=plan ? plan.selection : w.selection(), mode=b.mode??'chat';
    const userId=w.client ? w.uid : undefined;
    if (!['chat','search','page','overview','grok','hermes'].includes(mode)) fail('Select a supported task.');
    const bot=['grok','hermes'].includes(mode)?requireBot(c,w,mode,plan ? plan.bot.id : b[mode+'Id']):null;
    if (mode==='chat') {
      if (!selection) fail('Select your agent model in Settings first.',409);
      validateAgentModel(selection,userId);
      if (!plan && (b.model!==selection.model || b.provider!==selection.provider)) fail('The model changed. Refresh before sending.',409);
    }
    const question=mode==='overview'?'Show my book summary':clean(b.message,mode==='search'?500:8000);
    if (mode==='page') {
      publicUrl(question);
      if (!scheduled && b.cloud!==!!w.connection('browser')) fail('The browser changed. Refresh before sending.',409);
    }
    checkPrivacy(question);
    const profile=plan ? plan.instructions : typeof agent==='string' && (Object.hasOwn(specialists,agent)?specialists[agent]:w.profiles.find(p=>p.id===agent)?.instructions);
    if (!profile) fail('Select an agent.');
    const req=clean(b.requestId,80);
    if (!/^[A-Za-z0-9-]{12,80}$/.test(req)) fail('Invalid message identifier.');
    const existing=db.prepare('SELECT t.id,t.agent,m.question,m.mode FROM agent_turns m JOIN agent_threads t ON t.id=m.thread WHERE t.user_id=? AND t.tenant=? AND m.request_id=?').get(...w.args,req);
    if (existing) {
      if (existing.agent!==agent || existing.question!==question || existing.mode!==mode || (previous && previous.id!==existing.id)) fail('Use a new message ID.',409);
      return {thread:existing.id};
    }
    rateLimit(w.uid);
    if (jobs.has(id) || [...jobs.values()].filter(j=>j.uid===w.uid).length>=3 || jobs.size>=40) fail('Finish or stop an active task first.',409);
    if (!previous && db.prepare('SELECT COUNT(*) n FROM agent_threads WHERE user_id=? AND tenant=?').get(...w.args).n>=100) fail('Remove an old conversation to start another.');
    if (previous && db.prepare('SELECT COUNT(*) n FROM agent_turns WHERE thread=?').get(id).n>=100) fail('This conversation is full. Start a new chat.');
    const reservation=w.client && mode==='chat' ? reserveClientAi(w.uid,c.bid,'agent:'+req,selection):null;
    if (reservation && reservation.state!=='reserved') fail('This request was already completed.',409);
    const now=Date.now();
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout((bot?21:10)*60*1000),scheduled?.signal].filter(Boolean));
    const context=mode==='chat'?json([selection.provider,selection.model,b.books===true,b.connectors===true?w.connections.map(c=>c.id):[],...(plan?[plan.revision]:[])]):null;
    const messages=mode==='chat' && !scheduled?history(db,id,context,b.books===true):[];
    let turn;
    try {
      if (!previous) db.prepare('INSERT INTO agent_threads(id,user_id,tenant,agent,title,updated) VALUES(?,?,?,?,?,?)')
        .run(id,...w.args,agent,scheduled?.name || question.slice(0,72),now);
      else db.prepare('UPDATE agent_threads SET updated=? WHERE id=?').run(now,id);
      turn=db.prepare('INSERT INTO agent_turns(thread,request_id,question,mode,created,model,context) VALUES(?,?,?,?,?,?,?)')
        .run(id,req,question,mode,now,mode==='chat'?selection.model:bot?.name??null,context).lastInsertRowid;
    } catch(e) {
      if (reservation) releaseClientAi(reservation);
      throw e;
    }
    // Older clients without a preference retain the previous review behavior.
    const auto=scheduled ? b.research===true : b.approval==='auto';
    const job={uid:w.uid,controller,mode,label:'Starting task',auto};
    jobs.set(id,job);
    const events=[],sources=[];
    const recheck=()=>{
      signal.throwIfAborted();
      if (plan) managed.authorize(c,w,b,!!scheduled);
      else c.authorizeBusiness();
      if (bot) requireBot(c,w,mode,bot.id);
      if (!plan && mode==='chat' && json(w.selection())!==json(selection)) fail('The model assignment changed. Start a new task.',409);
    };
    const record=label=>{
      events.push({label,at:Date.now()});
      db.prepare('UPDATE agent_turns SET events=? WHERE id=?').run(json(events),turn);
    };
    const addSources=list=>{
      for (const {url,title} of list) {
        const link=source(url,title);
        if (link && sources.length<24 && !sources.some(s=>s.url===link.url)) sources.push(link);
      }
    };
    let metered=false;
    const count=()=>{
      if (reservation && !metered) {
        if (!finishClientAi(reservation)) fail('Your AI allowance or access changed.',409);
        metered=true;
      }
    };
    attachLiveReply(job,recheck,count);
    const approve=async(title,destination,details,type)=>{
      recheck();
      const eligible=autoEligible(type,details,options);
      if (job.auto && eligible) {
        job.label=type==='search'?'Searching the web':type==='page'?'Reading '+new URL(details.address).hostname:'Preparing the draft';
        return;
      }
      if (scheduled) fail('This action needs interactive review.',409);
      count();
      job.label='Waiting for review';
      await waitForDecision(job,signal,{title,destination,details,external:type==='connector',autoEligible:eligible});
      recheck();
      job.label=title;
      record('Approved · '+title);
    };
    const options={scope:w.scope(scheduled?req:plan?[id,plan.revision]:id),scheduled:!!scheduled,web:plan?.web,
      research:!!scheduled && b.research===true,signal,selection,userId,recheck,record,addSources,approve,job,today,
      runRemote:task=>(mode==='hermes'?hermes:bridge).run(w,bot.id,{
        task:plan ? 'Accountant instructions: '+profile+'\n\nClient request: '+task : task,
        signal,recheck,requestId:req,onAccepted:label=>{
        job.label=plan?'Waiting for your agent':'Waiting for '+bot.name;
        record(label);
      }}),
      books:mode==='chat' && b.books===true,connections:!plan && !scheduled && b.connectors===true?w.connections:[],
      connection:scheduled || plan ? ()=>null : w.connection,
      business:c.business,readBooks:(path,opts)=>readBooks(c,path,opts)};
    // The stream and polling endpoint only observe this task. Disconnecting
    // does not replay an action or abandon a review.
    const finished=(async()=>{
      try {
        const answer=await respond(options,messages,profile,question,mode);
        recheck();
        count();
        db.prepare('UPDATE agent_turns SET answer=?,sources=? WHERE id=?').run(answer.slice(0,48000),json(sources),turn);
        return {thread:id,...(job.remoteReview?{review:true}:{})};
      } catch(e) {
        if (reservation && !metered) releaseClientAi(reservation);
        const reason=signal.aborted ? (mode==='hermes'?'Check Hermes to confirm the task stopped.':bot?'Stopped waiting. Check Grok Bot to stop or review the remote run.':controller.signal.aborted?'Task stopped.':'Task timed out.') :
          (plan && !bot && e.status!==409 ? 'The agent could not finish. Try again or ask your accountant to check the connection.' :
            e.status ? e.message : 'The agent could not complete this task.');
        db.prepare('UPDATE agent_turns SET error=?,sources=? WHERE id=?')
          .run(reason+(events.some(e=>e.label.startsWith('Approved'))?' Check the activity and connected service before retrying.':''),json(sources),turn);
        return {thread:id,error:reason,status:e.status};
      } finally {
        job.reset();
        jobs.delete(id);
        if ((plan?.web && !scheduled) || (scheduled && (mode==='page' || options.research))) await browser.browserClose(options.scope);
      }
    })().catch(()=>{
      console.error('An agent task could not be finalized.');
      return {thread:id,error:'Check the activity before running again.'};
    });
    return scheduled ? finished : {thread:id};
  }
  return routines;
}
