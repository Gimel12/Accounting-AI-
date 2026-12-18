import { createHash, randomUUID } from 'node:crypto';
import { clientAiStatus, hasPermission } from './auth.js';
import { validateAgentModel, checkLocalHosts, localHostOffline } from './ai-providers.js';
import { specialists, clean, checkPrivacy, fail } from './agent-tools.js';

const builtins = [
  ['books', 'Bookkeeper', 'Income and expenses'],
  ['formation', 'LLC formation', 'State filings'],
  ['ein', 'EIN assistant', 'IRS guidance'],
  ['forms', 'Form helper', 'Online forms'],
].map(([id,name,about]) => ({
  id, name, about, builtin:true, instructions:specialists[id], enabled:true,
  backend:'default', books:id==='books', web:true, schedule:true,
}));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const remote = backend => backend==='grok' || backend==='hermes';
const flag = (body,key) => {
  if (typeof body[key]!=='boolean') fail('Choose valid agent permissions.');
  return body[key];
};

// Stored separately from self-service profiles. A login may have different
// agents, book access and paired computers in each of its businesses.
export function createManagedAgents({db,on,assignment,computers}) {
  db.exec(`CREATE TABLE IF NOT EXISTS managed_agents(
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tenant TEXT NOT NULL, version TEXT NOT NULL, agents TEXT NOT NULL,
    PRIMARY KEY(user_id,tenant)
  )`);
  const read = db.prepare('SELECT version,agents FROM managed_agents WHERE user_id=? AND tenant=?');
  const write = db.prepare(`INSERT INTO managed_agents(user_id,tenant,version,agents) VALUES (?,?,?,?)
    ON CONFLICT(user_id,tenant) DO UPDATE SET version=excluded.version,agents=excluded.agents`);

  function state(c,w) {
    const row=read.get(w.uid,w.tenant);
    const agents=row ? JSON.parse(row.agents) : builtins;
    const {provider,model,effort}=clientAiStatus(w.uid);
    const selection=model ? {provider,model,effort} : null;
    const allowed=!!c.user.active && hasPermission(c.user,c.bid,'use_agents');
    const links=computers(c,w);
    const {hermes,grok}=links;
    const targets={
      hermes:links.hermesAllowed && hermes && !hermes.hostname.endsWith('.hermes.private') ? {id:hermes.id,name:hermes.name} : null,
      grok:grok ? {id:grok.id,name:grok.name} : null,
    };
    // Catch concurrent changes to the login default or paired computer too.
    const version=digest([w.uid,w.tenant,row?.version || builtins,selection,allowed,targets]);
    return {agents,version,selection,allowed,...targets};
  }
  function resolve(w,s,a) {
    const mode=remote(a.backend) ? a.backend : 'chat';
    let selection=null, bot=null;
    if (mode==='chat') {
      const choice=a.backend==='model' ? a : s.selection;
      if (choice) {
        try { selection=validateAgentModel(choice,w.uid); }
        catch(e) { if (e.status!==400) throw e; }
      }
    } else if (s[mode]?.id===a[mode+'Id']) bot=s[mode];
    const revision=digest([w.uid,w.tenant,a,selection,bot?.id]);
    return {mode,revision,selection,bot,ready:!!(selection || bot)};
  }
  function management(c,w) {
    const s=state(c,w);
    return {...s,agents:s.agents.map(a=>{
      const {nonce,...fields}=a;
      const {selection,ready}=resolve(w,s,a);
      return {...fields,ready:ready && !localHostOffline(selection?.provider,selection?.model)};
    })};
  }
  function client(c,w) {
    const s=state(c,w);
    const assigned=s.agents.filter(a=>a.enabled && (a.backend!=='default' || s.selection)).map(a=>{
      const {id,name,about,builtin,books,web,schedule}=a;
      const {mode,ready,revision,selection}=resolve(w,s,a);
      return {id,name,about,builtin,books,web,schedule,mode,revision,
        ready:ready && !localHostOffline(selection?.provider,selection?.model)};
    });
    const target=mode=>assigned.some(a=>a.mode===mode && a.ready) ? {name:s[mode].name} : null;
    return {assigned,hermes:target('hermes'),grok:target('grok')};
  }
  function authorize(c,w,b,scheduled=false) {
    const s=state({...c,user:c.authorizeBusiness()},w);
    const a=s.agents.find(a=>a.id===b.agent && a.enabled);
    if (!s.allowed || !a || (scheduled && !a.schedule)) fail('This agent is unavailable for this task.',403);
    const plan=resolve(w,s,a);
    if (!plan.ready) fail('Ask your accountant to check this agent’s connection.',403);
    if (b.mode!==plan.mode || (b.books && !a.books) || (b.research && (!scheduled || !a.web)) ||
        ['provider','model','effort','instructions','backend','hermesId','grokId','web','connectors','cloud']
          .some(key=>Object.hasOwn(b,key))) fail('Only your accountant can change this agent’s settings.',403);
    if (b.revision!==plan.revision) fail('This agent changed. Refresh and review your task again.',scheduled?403:409);
    return {...plan,instructions:a.instructions,web:a.web};
  }
  function build(w,s,b,old) {
    if (old && b.enabled===false && !Object.hasOwn(b,'name'))
      return {...old,enabled:false,nonce:randomUUID()};
    const a={
      id:old?.id || randomUUID(), builtin:old?.builtin || false,
      name:clean(b.name,40,'an agent name'), about:b.about ? clean(b.about,120,'a description') : '',
      instructions:clean(b.instructions,2000,'instructions'), enabled:flag(b,'enabled'),
      backend:b.backend, books:flag(b,'books'), web:flag(b,'web'), schedule:flag(b,'schedule'),
    };
    checkPrivacy([a.name,a.about,a.instructions].join('\n'));
    if (s.agents.some(p=>p.id!==a.id && p.name.toLowerCase()===a.name.toLowerCase())) fail('Choose a unique agent name.');
    if (a.backend==='model') Object.assign(a,validateAgentModel(b,w.uid));
    else if (remote(a.backend)) {
      const key=a.backend+'Id';
      if (!s[a.backend] || s[a.backend].id!==b[key]) fail('Choose a connected computer and review the assignment.',409);
      if (a.books || a.web) fail('Remote computers cannot use the accounting app’s tools.');
      a[key]=b[key];
    } else if (a.backend!=='default') fail('Choose an agent connection.');
    return {...a,nonce:randomUUID()};
  }
  const path='/api/access/users/:id/agents/:bid';
  on('GET',path,async c=>{
    await checkLocalHosts();
    return management(...assignment(c));
  },{quiet:true});
  for (const action of ['save','remove']) on('POST',path+'/'+action,async ctx=>{
    const b=await ctx.json();
    const [c,w]=assignment(ctx);
    const s=state(c,w);
    if (b?.version!==s.version) fail('Settings changed. Reopen Manage agents before saving.',409);
    const old=s.agents.find(a=>a.id===b.id);
    if (!old && (b.id!=null || action==='remove')) fail('Agent not found.',404);
    let next;
    if (action==='remove') {
      if (old.builtin) fail('Turn off this built-in agent instead.');
      next=s.agents.filter(a=>a.id!==old.id);
    } else {
      if (!old && s.agents.filter(a=>!a.builtin).length>=20) fail('You can add up to 20 custom agents per business.');
      const saved=build(w,s,b,old);
      next=old ? s.agents.map(a=>a===old ? saved : a) : [...s.agents,saved];
    }
    // Keep prior reports, but never replay a scheduled task with new permissions.
    db.exec('BEGIN IMMEDIATE');
    try {
      write.run(w.uid,w.tenant,randomUUID(),JSON.stringify(next));
      if (old) db.prepare(`UPDATE agent_routines SET next_run=NULL
        WHERE user_id=? AND tenant=? AND business_id=? AND json_extract(config,'$.agent')=?`)
        .run(w.uid,w.tenant,c.bid,old.id);
      db.exec('COMMIT');
    } catch(e) { db.exec('ROLLBACK'); throw e; }
    return management(c,w);
  },{quiet:true});
  return {client,authorize};
}
