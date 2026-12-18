import { createAgentScheduler } from './agent-scheduler.js';
import { routineUser } from './auth.js';
import { clean, checkPrivacy, fail, specialists } from './agent-tools.js';
import { publicUrl } from './agent-network.js';

// The saved plan only contains validated fields. Never persist arbitrary client
// options, cookies, tool grants, or webhook credentials as part of a routine.
export function registerRoutines({db,post,workspace,requireBot,startTask,managed}) {
  const scope=(c,w)=>({uid:w.uid,tenant:w.tenant,bid:c.bid});
  const summary=({settings,...routine})=>({...routine,mode:settings.mode,revision:settings.revision,research:settings.research===true});
  function validate(c,w,settings) {
    if (settings.mode==='chat') {
      const current=w.selection();
      if (!current || current.provider!==settings.provider || current.model!==settings.model)
        fail('The selected model changed. Review and save this routine again.',403);
    } else if (['grok','hermes'].includes(settings.mode)) requireBot(c,w,settings.mode,settings[settings.mode+'Id']);
    else if (!['page','search','overview'].includes(settings.mode)) fail('Choose a routine task.');
  }
  function checkManual(c,w,b,owner) {
    const {message,settings,agent,books}=scheduler.get(owner,b.id);
    if (w.client) {
      managed.authorize(c,w,{...settings,agent,books},true);
      if (b.revision!==settings.revision || message!==b.message) fail('The scheduled task changed. Refresh before running it.',409);
      return;
    }
    validate(c,w,settings);
    const key=settings.mode+'Id';
    if (['grok','hermes'].includes(settings.mode) && (message!==b.message || settings[key]!==b[key]))
      fail('The remote task changed. Refresh and review the latest task.',409);
  }
  const scheduler=createAgentScheduler({db,execute({scope:{uid,bid,tenant},routine,runId,signal}) {
    const resolve=()=>routineUser(uid,bid,tenant);
    const c={...resolve(),bid,authorizeBusiness:()=>resolve().user};
    const w=workspace(c);
    if (!w.client) validate(c,w,routine.settings);
    // Group repeat reports, but never feed an earlier run, follow-up chat or
    // open browser back into an unattended task.
    const last=routine.history.find(run=>run.thread)?.thread;
    const prior=last && db.prepare(`SELECT t.id FROM agent_threads t
      WHERE t.id=? AND t.user_id=? AND t.tenant=? AND t.agent=?
        AND (SELECT COUNT(*) FROM agent_turns WHERE thread=t.id)<100`).get(last,uid,tenant,routine.agent);
    return startTask(c,{...routine.settings,agent:routine.agent,message:routine.message,books:routine.books,
      thread:prior?.id,requestId:runId},w,{signal,name:routine.name});
  }});
  post('/routines/save',(c,b,w)=>{
    const settings={mode:b.mode};
    if (b.research===true) {
      if (b.mode!=='chat') fail('Choose an agent report to add public research.');
      settings.research=true;
    }
    if (w.client) {
      settings.revision=managed.authorize(c,w,b,true).revision;
    } else {
      if (typeof b.agent!=='string' || !(Object.hasOwn(specialists,b.agent) || w.profiles.some(p=>p.id===b.agent))) fail('Select an agent.');
      if (b.mode==='chat') Object.assign(settings,{provider:b.provider,model:b.model});
      if (b.mode==='grok') settings.grokId=b.grokId;
      if (b.mode==='hermes') settings.hermesId=b.hermesId;
      validate(c,w,settings);
    }
    const name=clean(b.name,60,'a routine name');
    const message=b.mode==='overview'?'':clean(b.message,b.mode==='search'?500:2000);
    checkPrivacy(name);
    checkPrivacy(message);
    if (b.mode==='page') publicUrl(message);
    return summary(scheduler.save(scope(c,w),{...b,settings,name,message,books:b.mode==='chat' && b.books===true}));
  });
  post('/routines/toggle',(c,b,w)=>{
    const owner=scope(c,w);
    if (b.enabled===true) checkManual(c,w,b,owner);
    return summary(scheduler.setEnabled(owner,b.id,b.enabled));
  });
  post('/routines/run',(c,b,w)=>{
    const owner=scope(c,w);
    checkManual(c,w,b,owner);
    return scheduler.runNow(owner,b.id);
  });
  post('/routines/remove',(c,b,w)=>scheduler.remove(scope(c,w),b.id));
  // Several reports share one conversation. Link each run to its own turn.
  const reports=db.prepare(`SELECT h.id,m.id AS turn FROM agent_routines r
    JOIN agent_routine_runs h ON h.routine=r.id
    JOIN agent_turns m ON m.thread=h.thread AND m.request_id=h.id
    WHERE r.user_id=? AND r.tenant=? AND r.business_id=?`);
  function list(c,w) {
    const items=scheduler.list(scope(c,w)).map(summary);
    if (items.length) {
      const index=new Map(reports.all(w.uid,w.tenant,c.bid).map(r=>[r.id,r.turn]));
      for (const r of items) for (const h of r.history) h.turn=index.get(h.id);
    }
    if (w.client) for (const r of items) for (const h of r.history) {
      if (h.error && !/^Your daily AI message limit/.test(h.error)) h.error='This task could not finish. Review previous actions before trying again.';
    }
    return items;
  }
  // This hook runs inside the access update transaction. A revoked grant or
  // changed default cannot silently restart work when it is later restored.
  function pauseInvalid(uid) {
    const rows=db.prepare('SELECT id,business_id,tenant,config FROM agent_routines WHERE user_id=? AND next_run IS NOT NULL').all(uid);
    for (const {id,business_id:bid,tenant,config} of rows) {
      try {
        const {agent,settings,books}=JSON.parse(config);
        const {user}=routineUser(uid,bid,tenant);
        managed.authorize({user,bid,authorizeBusiness:()=>user},{uid,tenant},{agent,books,...settings},true);
      } catch(e) {
        if (![403,404,409].includes(e.status)) throw e;
        db.prepare('UPDATE agent_routines SET next_run=NULL WHERE id=?').run(id);
      }
    }
  }
  return {pauseInvalid,start:scheduler.start,stop:scheduler.stop,pause:(c,w,id)=>scheduler.setEnabled(scope(c,w),id,false),list};
}
