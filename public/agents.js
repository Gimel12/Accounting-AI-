import { html, api, Icon, useState, useEffect, useRef, Field, Modal, confirmDialog, toast } from './lib.js';
import { Markdown } from './assistant.js';
import { AgentSettings } from './agent-settings.js';
import { Routines, isComputer, service, computer, confirmRemote } from './agent-routines.js';
import { BrowserPanel } from './agent-page.js';
import { providerNames } from './ai-providers.js';

const IRS='https://www.irs.gov/businesses/small-businesses-self-employed/get-an-employer-identification-number';
const SBA='https://www.sba.gov/counseling/launch-your-business/state-registration-lookup/';
const agents=[
  {id:'books',name:'Bookkeeper',about:'Income and expenses',color:'#087c6a',icon:'book',
    heading:'How can I help with your books?',
    ideas:[['chart','Show my book summary','overview'],['list','Which transactions still need review?'],['wallet','Find recurring payments in my books']]},
  {id:'formation',name:'LLC formation',about:'State filings',color:'#7351cb',icon:'building',
    heading:'Where are you forming your LLC?',
    ideas:[['globe','Find my state filing office','page',SBA],['list','Help me prepare a filing checklist'],['search','Look up LLC registration fees','search','LLC filing fees in ']]},
  {id:'ein',name:'EIN assistant',about:'IRS guidance',color:'#d85e26',icon:'shield',
    heading:'Let’s prepare for your EIN.',
    ideas:[['globe','Open the official IRS guide','page',IRS],['list','What should I gather before applying?'],['search','Find the IRS instructions','search','site:irs.gov EIN instructions for Form SS-4']]},
  {id:'forms',name:'Form helper',about:'Online forms',color:'#2866bd',icon:'pencil',
    heading:'Which form are you working on?',
    ideas:[['desktop','Open a public form','page',''],['search','Find an official form','search',''],['file','Walk me through a form one field at a time']]},
];
const custom=p=>({...p,about:'Custom instructions',color:'#a73f73',icon:'sparkle',heading:'What should we work on?',
  ideas:[['globe','Search the web','search',''],['desktop','Open a website','page',''],['chart','Show my book summary','overview']]});
// Clients only see assignments. Reuse a built-in's artwork and opening question,
// but never its quick actions or its configuration.
function assignment(a) {
  const preset=agents.find(p=>p.id===a.id);
  const ready=!!(a.ready && a.revision && (a.mode==='chat'||isComputer(a.mode)));
  const books=a.mode==='chat' && !!a.books;
  const web=a.web || isComputer(a.mode);
  const checklist=['list','Make a step-by-step checklist for me'];
  const ideas={
    books:books ? [['chart','Summarize last month’s income and expenses'],['list','Which transactions need my review?'],['wallet','Find recurring payments in my books']] :
      [['list','Help me organize this month’s receipts'],['wallet','Explain how to categorize an expense'],['chart','Walk me through a profit and loss report']],
    formation:[['building','Help me plan my LLC registration'],['list','Which documents should I gather?'],
      web?['globe','Find my state’s official filing office']:['book','What should I track after forming an LLC?']],
    ein:[['list','What should I gather before applying?'],['file','Help me understand Form SS-4'],
      web?['globe','Find the official IRS application page']:['book','How do I keep my EIN records organized?']],
    forms:[['pencil','Walk me through a form one field at a time'],['file','Explain a question on my form'],
      web?['globe','Help me find an official form']:checklist],
  };
  return {...a,ready,books,heading:preset?.heading||'What should we work on?',color:a.archived?'#778486':preset?.color||'#a73f73',
    ideas:ideas[a.id] || [['sparkle','What can you help me with?'],books?['chart','Summarize my recent business expenses']:checklist,
      web?['globe','Help me find an official source']:['file','What information should I prepare?']]};
}
function clientAgents(data) {
  const assigned=(data.assigned||[]).map(assignment);
  // Retired agents stay reachable while their chats or schedules still exist.
  const prior=new Map();
  for(const row of [...data.threads,...(data.routines||[])]) {
    if (!row.agent || assigned.some(a=>a.id===row.agent) || prior.has(row.agent)) continue;
    const name=row.agentName || agents.find(a=>a.id===row.agent)?.name || 'Previous agent';
    prior.set(row.agent,assignment({id:row.agent,name,archived:true}));
  }
  return [...assigned,...prior.values()];
}
const clock=ms=>new Date(ms).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
const requestId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('');
const icon=(name,size=16)=>html`<${Icon} name=${name} size=${size}/>`;
const mark=(a,hero=false)=>html`<span class=${'ag-mark'+(hero?' big':'')} style=${{'--tone':a.color}}>
  <svg viewBox="0 0 48 48" aria-hidden="true">
    <path d="M6 13Q10 5 21 4L29 4Q41 5 44 18L45 26Q45 40 32 43L17 45Q4 44 3 31Z" fill="currentColor"/>
    <path d="M6 14Q12 4 26 4L33 5L18 38Q13 44 5 37Q1 27 6 14" fill="white" opacity=".1"/>
    <rect x="11" y="15" width="26" height="18" rx="8" fill="white" opacity=".98"/>
    <path d="M19 22v4M29 22v4" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/>
    <path d="M22 10h4" stroke="white" stroke-width="2.5" opacity=".8" stroke-linecap="round"/>
  </svg></span>`;

function CreateAgent({post,onClose,select}) {
  const [name,setName]=useState(''),[instructions,setInstructions]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const save=async e=>{
    e.preventDefault();setBusy(true);
    try { const result=await post('/profiles',{name,instructions}); select(result.id); onClose(); }
    catch(e){setError(e.message);} finally {setBusy(false);}
  };
  return html`<${Modal} title="Create an agent" onClose=${onClose}><form onSubmit=${save}>
    <div class="modal-body"><${Field} label="Name"><input required maxlength="40" placeholder="Monthly close" value=${name} onInput=${e=>setName(e.target.value)}/><//>
      <${Field} label="What should this agent do?"><textarea rows="6" maxlength="2000" required placeholder="Check for missing statements and unusual expenses. Make a short checklist in Spanish." value=${instructions} onInput=${e=>setInstructions(e.target.value)}></textarea><//>
      <p class="form-hint">Private to your login and this business. Leave out credentials and personal IDs.</p>
      ${error&&html`<p class="form-error" role="alert">${error}</p>`}</div>
    <div class="modal-foot"><span class="spacer"/><button type="button" class="btn" onClick=${onClose}>Cancel</button>
      <button type="submit" class="btn primary" disabled=${busy||!name.trim()||!instructions.trim()}>Create agent</button></div>
  </form><//>`;
}

function Review({review,decide,busy}) {
  return html`<section class="ag-review" aria-label="Review action">
    <strong>${icon('shield')} Review before continuing</strong>
    <p>${review.title}</p><div class="ag-domain" dir="ltr">${review.destination}</div>
    ${!review.external&&(review.details.address||review.details.query)?html`<p dir="ltr" class="ag-preview">${review.details.address||review.details.query}</p>`:
      !review.external&&review.details.fields?html`<dl class="ag-preview">${review.details.fields.map(f=>html`<dt>${f.field} (${f.id})</dt><dd>${f.value}</dd>`)}</dl>`:
      html`<pre dir="ltr">${JSON.stringify(review.details,null,2).replace(/[\u202a-\u202e\u2066-\u2069]/g,'�')}</pre>`}
    <p class="small">${review.external?'This can change data in the connected service. Check the destination and every value.':'Approve this step only. Check for private information before sharing.'}</p>
    <div class="ag-row"><button class="btn" disabled=${busy} onClick=${()=>decide(false)}>Decline</button>
      <button class="btn primary" disabled=${busy} onClick=${()=>decide(true)}>Approve once</button></div>
  </section>`;
}

function Reply({turn:t,agent,toggle,prepare,showPage,hasPage,computers,client}) {
  const [expanded,setExpanded]=useState(false);
  const download=()=>{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([t.answer,'\n\n',...t.sources.map(s=>s.url+'\n')],{type:'text/plain;charset=utf-8'}));
    link.download='agent-answer-'+t.id+'.txt';link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
  return html`<article class="ag-turn" id=${'ag-turn-'+t.id}>
    <div class="ag-question">${t.question}</div>
    ${(t.answer||t.error)&&html`<div class="ag-reply">
      <div class="ag-row ag-by">${mark(agent)}<b>${client||t.mode==='chat'?agent.name:({page:'Browser',search:'Web search',overview:'Book summary',grok:'Grok Bot',hermes:'Hermes'})[t.mode]}</b>
        <small>${!client && isComputer(t.mode) && t.model ? t.model+' · ' : ''}${clock(t.created)}</small></div>
      ${t.error&&html`<p class="form-error">${t.error}</p>`}
      ${t.answer&&(t.mode==='chat'?html`<${Markdown} text=${t.answer} sources=${t.sources}/>`:html`
        <div class="ag-plain">${t.mode==='search'&&!expanded?'Found '+t.sources.length+' sources.'+(client?'':' Open a result or use its browser button to read it here.'):t.mode==='page'&&!expanded?t.answer.split('\n')[0]:t.answer}</div>
        ${['search','page'].includes(t.mode)&&html`<button class="ag-link" onClick=${()=>setExpanded(!expanded)}>${expanded?'Show less':'Read more'}</button>`}`)}
      ${t.sources.length>0&&html`<div class="ag-sources">
        ${t.sources.map(s=>html`<div key=${s.url}><a href=${s.url} rel="noopener noreferrer" target="_blank" title=${s.url}>
          <b>${new URL(s.url).hostname}</b> <span class="ellipsis">${s.title}</span></a>
          ${!client&&html`<button title="Open in agent browser" aria-label="Open in agent browser" onClick=${()=>prepare('page',s.url)}>${icon('desktop',15)}</button>`}</div>`)}
      </div>`}
      ${t.answer&&html`<div class="ag-row ag-answer-actions">
        ${hasPage&&html`<button onClick=${showPage}>${icon('desktop',14)} View page</button>`}
        <button onClick=${toggle}>${icon(t.saved?'check':'folder',14)}${t.saved?'Saved':'Save'}</button>
        <button onClick=${download}>${icon('download',14)} Download</button>
        ${isComputer(t.mode) && computers.filter(([id])=>id!==t.mode).map(([id,symbol,label])=>html`
          <button key=${id} onClick=${()=>prepare(id,t.question)} title="Copy the task into the composer for review">${icon(symbol,14)} Try with ${label}</button>`)}
      </div>`}
    </div>`}
  </article>`;
}

export function Agents({ctx}) {
  const base='/b/'+ctx.bid+'/agents';
  const client=!ctx.accountant;
  const [data,setData]=useState(null),[error,setError]=useState(''),[draft,setDraft]=useState('');
  const [tool,setMode]=useState('chat'),[panel,setPanel]=useState(''),[tab,setTab]=useState('activity');
  const [chosen,setChosen]=useState(client?'':'books'),[thread,setThread]=useState(''),[filter,setFilter]=useState('');
  const [books,setBooks]=useState(true),[connectors,setConnectors]=useState(false),[modal,setModal]=useState('');
  const [schedule,setSchedule]=useState(null);
  const [busy,setBusy]=useState(false);
  const sequence=useRef(0),input=useRef(),log=useRef(),target=useRef(),sending=useRef(false),retry=useRef();
  const refresh=async(id=thread)=>{
    const seq=++sequence.current;
    try {
      const result=await api(base+(id?'?thread='+encodeURIComponent(id):''));
      if(seq===sequence.current) {
        if (client) setChosen(prev=>prev||result.assigned?.find(a=>a.ready)?.id||clientAgents(result)[0]?.id||'');
        setData(result);setError('');
      }
      return result;
    }catch(e){if(seq===sequence.current)setError(e.message);}
  };
  useEffect(()=>{refresh(); return ()=>{sequence.current++;};},[thread]);
  useEffect(()=>{
    if(!data?.resetAt)return;
    const timer=setTimeout(()=>refresh(), Math.max(1000,Date.parse(data.resetAt)-Date.now()+250));
    return ()=>clearTimeout(timer);
  },[data?.resetAt,thread]);
  const active=data?.threads.some(t=>t.active) || data?.grokSetup?.status==='testing' || data?.hermesSetup?.status==='testing' || data?.routines?.some(r=>r.running);
  useEffect(()=>{
    if(!active && !data?.browser && !data?.routines?.some(r=>r.enabled)) return;
    const interval=data.job&&!data.job.review?1100:active?4000:30000;
    let stopped=false, timer;
    const poll=async()=>{
      await refresh();
      if (!stopped) timer=setTimeout(poll,interval);
    };
    timer=setTimeout(poll,interval);
    return ()=>{stopped=true;clearTimeout(timer);};
  },[data,thread]);
  useEffect(()=>{
    if (!log.current) return;
    const node=target.current&&document.getElementById('ag-turn-'+target.current);
    if(node){node.scrollIntoView({block:'nearest'});target.current=null;}
    else log.current.scrollTop=log.current.scrollHeight;
  },[data?.turns.at(-1)?.id,data?.turns.at(-1)?.answer,data?.job?.review?.id,data?.job?.label,thread]);
  const post=async(path,body)=>{
    const result=await api(base+path,{method:'POST',body});
    if (path!=='/threads/remove') await refresh();
    return result;
  };
  const action=async fn=>{
    if (sending.current) return;
    sending.current=true;setBusy(true);
    try {await fn();} catch(e){toast(e.message,'error');await refresh();}
    finally {sending.current=false;setBusy(false);}
  };
  const select=(id,chat='',turn=null)=>{
    if (busy) return;
    setPanel('');setChosen(id);setMode('chat');setDraft('');setConnectors(false);setBooks(client||id==='books');setSchedule(null);
    if (client) setTab('activity');
    target.current=turn;retry.current=null;
    if(chat!==thread){setThread(chat);setData(d=>({...d,turns:[],job:null,browser:null,snapshot:null}));}
    else if(turn)document.getElementById('ag-turn-'+turn)?.scrollIntoView();
  };
  if(!data)return html`<div class="page" role="status">${error||'Opening agents…'} ${error&&html`<button class="btn" onClick=${()=>refresh()}>Retry</button>`}</div>`;
  const all=client?clientAgents(data):[...agents,...data.profiles.map(custom)];
  const agent=all.find(a=>a.id===chosen)||(client?assignment({id:chosen,name:chosen?'Previous agent':'My agents'}):agents[0]);
  const unavailable=client&&!agent.ready;
  const mode=client?agent.mode:tool;
  const shareBooks=client?!!(agent.books&&books):books;
  const scheduleTask=()=>{
    if (unavailable || !agent.schedule || busy) return;
    setTab('activity');
    if (window.matchMedia('(max-width:1220px)').matches) setPanel('right');
    setSchedule({message:draft.trim(),books:shareBooks,mode:agent.mode,revision:agent.revision});
  };
  const job=data.job,model=data.selection,review=job?.review;
  const remote=isComputer(mode), recipient=computer(data,mode);
  const services=[['grok','agents','Grok Bot'],['hermes','zap','Hermes']];
  const computers=client?[]:services.filter(([id])=>computer(data,id));
  const available=services.filter(([id])=>data[id+'Allowed'] && !computer(data,id));
  const testing=data.grokAllowed && data.grokSetup?.status==='testing' && !data.grok;
  const setup=testing?'grok':available[0]?.[0];
  const modes=[['chat','sparkle','Chat'],['search','globe','Search'],['page','desktop','Browser'],...computers];
  const remoteJob=isComputer(job?.mode);
  const stopLabel=job?.mode==='grok'?(client?'Stop waiting':'Stop waiting for Grok Bot'):
    job?.mode==='hermes'?(client?'Request stop':'Request stop in Hermes'):'Stop';
  const progress=client&&remoteJob?'Waiting for '+agent.name:job?.label;
  const stop=()=>action(async()=>{
    if (remoteJob) {
      const grok=job.mode==='grok';
      const approved=await confirmDialog({title:stopLabel+'?',
        body:client?(grok?'This only stops waiting for an answer. Your task may keep running. Contact your accountant to cancel it.':
          'We’ll request a stop. Your task may keep running. Ask your accountant to confirm it stopped.'):
          grok?'The task may continue in Grok. To cancel it, stop the run in Grok too.':
          'We’ll ask Hermes to stop. Check the remote run in Hermes to confirm it stopped.',
        confirmLabel:grok?'Stop waiting':'Request stop',cancelLabel:'Keep waiting'});
      if (!approved) return;
    }
    await post('/stop',{thread});
  });
  const goThread=(id,turn)=>select(data.threads.find(t=>t.id===id)?.agent||agent.id,id,turn);
  const send=(kind=mode)=>{
    if(job||busy||unavailable||(!draft.trim()&&kind!=='overview')||(client&&kind!==mode))return;
    if(client&&kind==='chat'&&data.remaining===0)return;
    if(!client&&kind==='chat'&&!model){setModal('model');return;}
    action(async()=>{
      // The external bot gets one explicitly reviewed task, with no chat history,
      // book access, model configuration or connector permissions attached.
      const task={message:draft.trim(),agent:agent.id,thread,mode:kind};
      let body;
      if(client){
        if(remote&&!await confirmRemote(data,mode,task.message,'Send this task?','Send task',false,agent))return;
        body={...task,revision:agent.revision,books:shareBooks};
      } else if(isComputer(kind)){
        const bot=computer(data,kind);
        if(!bot) throw new Error('Reconnect '+service(kind)+' in Agent settings.');
        if(!await confirmRemote(data,kind,task.message,'Send to '+(kind==='grok'?'Grok Bot':'Hermes')+'?','Send task'))return;
        body={...task,[kind+'Id']:bot.id,books:false};
      } else {
        body={...task,books,connectors,cloud:data.cloud,provider:model?.provider,model:model?.model};
      }
      const key=JSON.stringify(body);
      if(retry.current?.key!==key)retry.current={key,id:requestId()};
      const next=await api(base+'/send',{method:'POST',body:{...body,requestId:retry.current.id}});
      retry.current=null;setPanel('');
      if(kind!=='overview')setDraft('');
      setMode(isComputer(kind)?kind:'chat');
      if(next.thread!==thread)setThread(next.thread);
      else await refresh();
    });
  };
  const prepare=(kind,text='')=>{
    if (busy) return;
    setPanel('');setModal('');
    if (kind==='overview') {send(kind);return;}
    setMode(kind);setDraft(text);requestAnimationFrame(()=>input.current?.focus());
  };
  const remove=async (t)=>{
    if(await confirmDialog({title:'Delete conversation?',body:'This removes the chat and any saved answers in it, and closes its browser.',danger:true,confirmLabel:'Delete chat'})) {
      action(async()=>{
        await post('/threads/remove',{thread:t.id});
        if(t.id===thread){setThread('');setDraft('');setMode('chat');setData(d=>({...d,turns:[],job:null,browser:null,snapshot:null}));}else await refresh();
      });
    }
  };
  const removeProfile=async()=>{
    if(await confirmDialog({title:'Remove '+agent.name+'?',danger:true,confirmLabel:'Remove agent'}))
      action(async()=>{await post('/profiles/remove',{id:agent.id});setChosen('books');setDraft('');setBooks(true);setConnectors(false);});
  };
  const recent=data.threads.filter(t=>t.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const events=data.turns.flatMap(t=>t.events).reverse();
  const links=data.turns.flatMap(t=>t.sources).reverse();
  const noModel=!client&&mode==='chat'&&!model;
  const showPage=()=>setModal('page');
  const setTool=kind=>{
    if (kind!==mode && !(isComputer(mode)&&isComputer(kind))) setDraft('');
    setMode(kind);input.current?.focus();
  };
  const suggestions=!client&&remote ? [
    ['globe','Check the official EIN instructions',mode,'Find the current IRS page on EIN applications. Give me the official link and a preparation checklist. Do not start an application.'],
    ['building','Research how to start a Florida LLC',mode,'Visit the official Florida state website and draft an LLC formation checklist with source links. Do not fill or submit a form.'],
    ['list','Prepare a monthly close checklist',mode,'Draft a monthly bookkeeping checklist for a small service business. Use public sources only.']
  ] : agent.ideas;
  const prompt=!client&&remote?'Describe a task for '+(mode==='grok'?'Grok Bot':'Hermes')+'…':mode==='page'?'Paste a public https:// address…':mode==='search'?'Search for public information…':'Message '+agent.name+'…';
  const contact=chosen?'Contact your accountant to restore access or choose another agent.':'Ask your accountant to assign an agent to this business.';
  return html`<section class=${'ag-space '+(client?'ag-client ':'')+(panel?'show-'+panel:'')} style=${{'--ag-tone':agent.color}}>
    ${panel&&html`<button class="ag-shade" aria-label="Close panel" onClick=${()=>setPanel('')}/>`}
    <aside class="ag-rail" aria-label="Your agents">
      <div class="ag-row ag-rail-top"><strong>My agents</strong><span class="spacer"/>
        ${!client&&html`<button class="ag-mini" title="Create an agent" aria-label="Create an agent" onClick=${()=>setModal('new')}>${icon('plus',19)}</button>`}
        <button class="ag-mini ag-left-toggle" aria-label="Close agents" onClick=${()=>setPanel('')}>${icon('x')}</button>
      </div>
      <div class="ag-profiles">${all.map(a=>html`<button key=${a.id} class=${'ag-profile'+(agent.id===a.id?' on':'')} onClick=${()=>select(a.id)} aria-pressed=${a.id===chosen}>
        ${mark(a)}<span class="ellipsis"><b>${a.name}</b><small class="ellipsis">${client&&!a.ready?(a.archived?'History only':'Unavailable'):a.about}</small></span>
      </button>`)}</div>
      <div class="ag-section">Conversations</div>
      <label class="ag-filter">${icon('search',15)}<input type="search" placeholder="Search chats" aria-label="Search chats" value=${filter} onInput=${e=>setFilter(e.target.value)}/></label>
      <div class="ag-chats">
        ${!recent.length&&html`<p class="ag-note">${filter?'No matching chats.':'New chats will appear here.'}</p>`}
        ${recent.map(t=>html`<div class=${'ag-chat-item'+(thread===t.id?' on':'')} key=${t.id}>
          <button class="grow" onClick=${()=>goThread(t.id)}><span class="ellipsis">${t.title}</span>
            <small>${t.review?'Review needed':t.active?'Working…':all.find(a=>a.id===t.agent)?.name}</small></button>
          <button class="ag-mini" disabled=${t.active||busy} title="Delete chat" aria-label="Delete chat" onClick=${()=>remove(t)}>${icon('trash',14)}</button></div>`)}
      </div>
      ${!client&&html`<button class="ag-manage" onClick=${()=>setModal('model')}>${icon('gear',17)} Agent settings</button>`}
    </aside>

    <div class="ag-center">
      <header class="ag-row ag-head">
        <button class="ag-mini ag-left-toggle" aria-label="Choose agent" onClick=${()=>setPanel('left')}>
          ${client?html`${mark(agent)}<b class="ellipsis">${agent.name}</b>${icon('down',15)}`:icon('users',19)}</button>
        ${mark(agent)}<b class="ellipsis">${agent.name}</b><span class="spacer"/>
        ${!unavailable&&html`<button class="ag-mini" onClick=${()=>select(chosen)} title="New chat" aria-label="New chat">${icon('pencil',17)}<span>New chat</span></button>`}
        ${!client&&html`<button class="ag-mini" onClick=${()=>setModal('model')} title="Settings" aria-label="Settings">${icon('gear',18)}</button>`}
        <button class="ag-mini ag-right-toggle" aria-label=${client?'Activity and library':'Activity and browser'} onClick=${()=>setPanel('right')}>${icon(client?'list':'desktop',18)}</button>
      </header>
      <div class="ag-log" ref=${log} aria-label="Conversation">
        ${!data.turns.length?html`<div class="ag-intro">
          <div class="ag-emblem">${mark(agent,true)}${icon('sparkle',24)}</div>
          <h2>${unavailable?(chosen?'This agent is unavailable':'No agents assigned yet'):!client && remote && recipient?'What should '+recipient.name+' work on?':agent.heading}</h2>
          <p>${unavailable?contact:client?agent.about||'Choose a suggestion or ask your own question.':
            remote?'Review your task before sending it. Each task starts without this chat’s history.':agent.instructions||'Try a suggestion or start with your own question.'}</p>
          ${unavailable&&html`<button class="ag-link" onClick=${()=>refresh()}>${icon('refresh',15)}Refresh agents</button>`}
          ${!unavailable&&html`<div class="ag-ideas">${suggestions.map(([symbol,label,kind='chat',value=label])=>html`<button onClick=${()=>prepare(client?mode:kind,value)}>
            ${icon(symbol,18)}<span>${label}</span>${icon('right',14)}</button>`)}</div>`}
          ${!client&&agent.instructions&&html`<button class="ag-link" onClick=${removeProfile}>Remove agent</button>`}
        </div>`:html`<div class="ag-messages">
          ${data.turns.map(t=>html`<${Reply} key=${t.id} turn=${t} agent=${agent} client=${client} computers=${computers} prepare=${prepare} showPage=${showPage}
            hasPage=${!client&&data.browser&&t.sources.some(s=>s.url===data.browser.url)} toggle=${()=>action(()=>post('/save',{thread,turn:t.id,saved:!t.saved}))}/>`)}
          ${review?html`<${Review} review=${review} busy=${busy} decide=${allow=>action(()=>post('/decision',{thread,id:review.id,allow}))}/>`:
            job&&html`<div class="ag-row ag-working" role="status"><i/><span>${progress}
              ${remoteJob&&html`<small class="ag-remote-wait">${client?'Contact your accountant if this task needs approval.':job.mode==='grok'?'Approve actions in Grok. Stopping here won’t cancel the task in Grok.':
                'Review actions in Hermes. If you request a stop, check Hermes to confirm.'}</small>`}</span></div>`}
        </div>`}
      </div>
      <div class="ag-bottom">
        ${error&&html`<p role="alert" class="form-error">${error} <button class="btn sm" onClick=${()=>refresh()}>Retry</button></p>`}
        ${noModel && computers.length>0 && html`<button class="ag-setup" onClick=${()=>prepare(computers[0][0],draft)}>
          ${icon('desktop',18)}<span><b>Use ${computers[0][2]}</b><small>Choose a computer below to review and send a task.</small></span>${icon('right',16)}</button>`}
        ${noModel && !computers.length && html`<button class="ag-setup" onClick=${()=>setModal('model')}>
          ${icon('sparkle',18)}<span><b>Connect OpenAI or Claude</b>
          <small>Book summaries, web search and the browser work now.</small></span>${icon('right',16)}</button>`}
        ${unavailable&&data.turns.length>0&&html`<div class="ag-unavailable" role="status">${icon('info',17)}<span>This conversation is read-only. ${contact}</span></div>`}
        ${(!unavailable||job)&&html`<form class="ag-compose" onSubmit=${e=>{e.preventDefault();send();}}>
          <textarea disabled=${busy||unavailable} aria-label="Message" placeholder=${prompt} rows="2" value=${draft} ref=${input} maxlength=${mode==='search'?500:mode==='page'?4096:8000}
            onInput=${e=>setDraft(e.target.value)}
            onKeyDown=${e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();send();}}}></textarea>
          <div class=${'ag-row ag-compose-bar'+(computers.length?' has-computers':'')}>
            ${client&&agent.schedule&&!unavailable&&html`<button type="button" class="ag-schedule" disabled=${busy} onClick=${scheduleTask}>
              ${icon('clock',16)}Schedule a task</button>`}
            ${client&&agent.books&&html`<button type="button" class="ag-share" role="switch" aria-checked=${shareBooks} disabled=${busy||!!job}
              onClick=${()=>setBooks(!books)}>${icon(shareBooks?'check':'book',14)}Read my books</button>`}
            ${!client&&modes.map(([id,symbol,label])=>html`<button key=${id} type="button" disabled=${busy} aria-pressed=${mode===id} onClick=${()=>setTool(id)}>
              ${icon(symbol,15)}${label}</button>`)}
            <span class="spacer"/>
            ${job?html`<button type="button" class="ag-send" aria-label=${stopLabel} disabled=${busy} onClick=${stop}>${icon('stop',20)}</button>`:
              html`<button type="submit" class="ag-send" aria-label=${client?(remote?'Review task':'Send message'):noModel?'Connect a provider':mode==='page'?'Open page':mode==='search'?'Run search':remote?'Review '+(mode==='grok'?'Grok Bot':'Hermes')+' task':'Send message'}
                disabled=${busy||!draft.trim()||(mode==='chat'&&data.remaining===0)||(!client&&remote&&!recipient)}>${icon('send',21)}</button>`}
          </div>
        </form>`}
        ${!unavailable&&html`<div class="ag-disclosure">${client?html`<span>${remote?'Your task and agent instructions go to a separate computer. Chat history stays here.':
          (shareBooks?'AI receives recent chat and requested book data. ':'AI receives recent chat. ')+(agent.web?'You approve web lookups. ':'')+(data.remaining!=null?data.remaining+' left today. ':'')}
          Leave out passwords and tax IDs.</span>`:mode==='page'?(data.cloud?'Opens in Browserbase. Use public addresses only.':'Reads a public page. Drafts stay here until you close the page.'):
          mode==='search'?'Only this query goes to Exa Search. Leave out personal information.':
          remote?(recipient?html`<span>Only this task goes to <bdi>${recipient.name}</bdi>. Keep private details out. Review actions in ${service(mode)}.</span>`:
            'This computer is unavailable. Choose another tool or reconnect in Agent settings.'):
          html`${model&&html`<button onClick=${()=>setModal('model')}>${providerNames[model.provider]} · ${model.model} ${icon('down',11)}</button>`}
            ${model&&html`<span>${books?'Recent chat and requested book data go to the model.':'Recent chat goes to the model.'} </span>`}
            ${data.remaining!=null?data.remaining+' left today · ':''}Leave out passwords and tax IDs.`}</div>`}
      </div>
    </div>

    <aside class="ag-detail" aria-label="Agent details">
      <div class="ag-row ag-tabs">
        ${['activity','library'].map(id=>html`<button aria-pressed=${tab===id} onClick=${()=>setTab(id)}>${id==='library'?'Library':'Activity'}</button>`)}
        <button class="ag-mini ag-right-toggle" aria-label="Close details" onClick=${()=>setPanel('')}>${icon('x')}</button>
      </div>
      ${tab==='activity'?html`
        <${Routines} key=${agent.id} data=${data} agent=${agent} post=${post} goThread=${goThread} client=${client}
          schedule=${schedule} onOpened=${()=>setSchedule(null)}/>
        ${!client&&html`
        ${(computers.length>0 || setup) && html`<div class="ag-section">Computers</div>`}
        ${computers.length>0 && html`<div class="ag-computers">${computers.map(([id,symbol,label])=>html`<div key=${id} class="ag-row">
            <button class="ag-computer" disabled=${busy||!!job} title=${'Prepare a task for '+data[id].name}
              onClick=${()=>{setPanel('');setTool(id);}}>
              <span class="ag-screen">${icon(symbol,18)}</span>
              <span class="grow"><b>${label}</b><small class="ellipsis"><bdi>${data[id].name}</bdi></small></span>
            </button>
            <button class="ag-mini" aria-label=${label+' settings'} title=${label+' settings'} onClick=${()=>setModal(id)}>${icon('gear',15)}</button>
          </div>`)}</div>`}
        ${setup && (computers.length===0 ? html`
          <button class="ag-machine" onClick=${()=>setModal(setup)}>
            <span class="ag-screen">${icon(testing?'clock':'plug',18)}</span>
            <span class="grow"><b>Connect a computer</b><small>${testing?'Grok Bot test pending':available.map(([, ,label])=>label).join(' or ')}</small></span>
            ${icon('right',15)}
          </button>` : html`<button class="ag-link" onClick=${()=>setModal(setup)}>
            ${icon(testing?'clock':'plus',14)}${testing?'Grok Bot test pending':'Add computer'}</button>`)}
        <div class="ag-section">Browser</div>
        ${data.browser?html`<button class="ag-machine" onClick=${showPage}>
          <span class="ag-screen">${icon('desktop',19)}</span><span class="grow"><b class="ellipsis">${data.browser.title}</b><small>${data.browser.takenOver?'You have control':data.browser.draft.length?'Draft ready':'View page'}</small></span>${icon('right',15)}</button>`:
          html`<button class="ag-machine" onClick=${()=>prepare('page')}>
          <span class="ag-screen">${icon('desktop',19)}</span><span class="grow"><b>Open a website</b><small>${data.cloud?'Cloud browser':'Public page reader'}</small></span>${icon('right',15)}</button>`}
        <button class="ag-link" onClick=${()=>setModal('browser')}>${data.cloud?'Browser settings':'Connect a cloud browser'}</button>
        <div class="ag-section">Tools for this chat</div>
        <button class="ag-switch" role="switch" disabled=${!!job||busy||remote} aria-checked=${!remote&&books} onClick=${()=>setBooks(!books)}>${icon('book')}<span class="grow">Read my books</span><i/></button>
        ${data.connections.length>0&&html`<button class="ag-switch" role="switch" disabled=${!!job||busy||remote} aria-checked=${!remote&&connectors} onClick=${()=>setConnectors(!connectors)}>
          ${icon('plug')}<span class="grow">Use connectors (${data.connections.length})</span><i/></button>`}
        <button class="ag-switch" onClick=${()=>setModal('connections')}>${icon(data.connections.length?'gear':'plus')}<span class="grow">${data.connections.length?'Manage connectors':'Add connector'}</span>${icon('right',14)}</button>
        <p class="ag-note">${remote?'This computer uses its own connections. Review permissions and approvals in '+service(mode)+'.':(books?'The model can read reports and transactions. ':'')+'You approve each external action the agent proposes.'}</p>
        `}
        <div class="ag-section">This conversation</div>
        ${job&&html`<p class="ag-event">${icon('clock',14)} ${progress}</p>`}
        ${events.map(ev=>html`<div class="ag-event">${icon('check',14)}<div>${ev.label}<small>${clock(ev.at)}</small></div></div>`)}
        ${!events.length&&!job&&html`<p class="ag-note">${client?'Your agent’s activity will appear here.':'Tool activity will appear here.'}</p>`}
      `:html`
        <div class="ag-section">Saved answers</div>
        ${!data.library.length&&html`<p class="ag-note">Select Save below an answer to keep it here.</p>`}
        ${data.library.map(item=>html`<button class="ag-saved" onClick=${()=>goThread(item.thread,item.id)}>${icon('file',15)}<span>${item.question}</span></button>`)}
        <div class="ag-section">Sources in this chat</div>
        ${!links.length&&html`<p class="ag-note">Web sources will appear here.</p>`}
        ${links.map(s=>html`<a class="ag-saved" href=${s.url} target="_blank" rel="noopener noreferrer">${icon('globe',15)}<span>${s.title}<small>${new URL(s.url).hostname}</small></span></a>`)}
      `}
    </aside>
    ${!client&&modal==='new'&&html`<${CreateAgent} post=${post} select=${select} onClose=${()=>setModal('')}/>`}
    ${!client&&['model','connections','browser','grok','hermes'].includes(modal)&&html`<${AgentSettings} ctx=${ctx} data=${data} post=${post} refresh=${()=>refresh()} initial=${modal} onClose=${()=>setModal('')}/>`}
    ${!client&&modal==='page'&&html`<${BrowserPanel} data=${data} thread=${thread} post=${post} onClose=${()=>setModal('')} openLink=${url=>prepare('page',url)}/>`}
  </section>`;
}
