import { html, useRef, useState, useEffect, Field, Icon, Modal, confirmDialog, toast } from './lib.js';

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const zones = Intl.supportedValuesOf?.('timeZone') || [
  'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles',
  'America/Phoenix', 'America/Anchorage', 'Pacific/Honolulu',
];
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const frequencies = { daily:'Every day', weekdays:'Weekdays', weekly:'Weekly', monthly:'Monthly' };
const tasks = {
  overview: {label:'Book summary', help:'Get a summary of the books in this business. No AI key needed.'},
  search: {label:'Search the web', field:'Public search query', placeholder:'site:irs.gov quarterly estimated tax dates',
    help:'Exa receives this search query on each run. Use public information only.'},
  page: {label:'Read a public page', field:'Public HTTPS address', placeholder:'https://www.irs.gov/newsroom',
    help:'The reader saves a fresh copy of the page text each time. Use a public address without login details.'},
  chat: {label:'Ask the agent', field:'Instructions', placeholder:'List transactions waiting for review and group them by month.',
    help:'Your selected model runs this task without making changes or using connectors. Usage limits and charges may apply.'},
  grok: {label:'Grok Bot', field:'Task for Grok Bot', placeholder:'Find new information on small business filing deadlines.',
    help:'Each run sends only this task. Grok Bot uses its own permissions. Leave out private details.'},
  hermes: {label:'Hermes', field:'Task for Hermes', placeholder:'Check official sources for changes to filing requirements.',
    help:'Each run sends only this task. Hermes uses its own permissions. Leave out private details.'},
};

// The composer and routines share one destination check and task preview.
export const isComputer = mode => mode==='grok' || mode==='hermes';
export const service = mode => mode==='grok' ? 'Grok' : 'Hermes';
export function computer(data,mode) {
  if (!isComputer(mode) || data[mode+'Allowed']===false) return null;
  const target = data[mode];
  return target?.id && target.name ? target : null;
}
function available(mode,data) {
  return mode === 'chat' ? !!data.selection?.model : !isComputer(mode) || !!computer(data,mode);
}

export function confirmRemote(data,mode,task,title,confirmLabel,routine=false,assignment=null) {
  if (assignment) {
    if (!assignment.ready || assignment.mode!==mode || !isComputer(mode)) return false;
    const stop=routine?'Pausing won’t cancel a task already running.':mode==='grok'?
      'Stopping here only stops waiting for a reply.':'A stop request may not cancel work already in progress.';
    return confirmDialog({title,confirmLabel,body:html`<span class="ag-remote-review">
      <span><bdi>${assignment.name}</bdi> uses a separate computer. ${routine?'Each run sends':'We’ll send'} this task and your accountant’s instructions.
        Your chat history and books stay here. Leave out passwords, tax IDs and other private details.</span>
      <span class="ag-remote-task" dir="auto" data-autofocus tabindex="0">${task}</span>
      <span>${mode==='hermes'?'If approval is requested, we ask the agent to stop for review. ':''}This app never sends approvals.
        ${stop} Contact your accountant for help with approvals or cancellation.</span>
    </span>`});
  }
  const target=computer(data,mode);
  if (!target) return false;
  const stop=routine ? 'Pausing a routine won’t cancel a task already running.' : mode==='grok' ?
    'Stopping here only stops waiting for a reply. Cancel the task in Grok.' :
    'Stopping here requests cancellation. Check in Hermes to confirm the task stopped.';
  return confirmDialog({title,confirmLabel,body:html`<span class="ag-remote-review">
    <span>Only this task goes to <bdi>${target.name}</bdi>${mode==='hermes' && html` at <bdi>${target.hostname}</bdi>`}.
      Your chat history stays here. Leave out private details, passwords and tax IDs.</span>
    <span class="ag-remote-task" dir="auto" data-autofocus tabindex="0">${task}</span>
    <span>${mode==='hermes'?'This app never sends approvals to Hermes. If Hermes requests approval, we ask it to stop and flag the task for your review in Hermes.':'Review and approve actions in Grok.'} ${stop}</span>
  </span>`});
}

function dateAt(time,timezone) {
  if (!time) return '';
  const format = {month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'};
  try { return new Date(time).toLocaleString([], {...format,timeZone:timezone}); }
  catch { return new Date(time).toLocaleString([], format); }
}

function cadence(r) {
  const [hour,minute] = r.time.split(':').map(Number);
  const time = new Date(2000,0,1,hour,minute).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
  const repeat = r.frequency === 'weekly' ? weekdays[r.weekday] :
    r.frequency === 'monthly' ? 'Day '+r.monthday : frequencies[r.frequency];
  return repeat+' · '+time;
}

function defaults(agent) {
  return {name:tasks.overview.label, agent:agent.id, mode:'overview',message:'',books:false,
    frequency:'daily',time:'09:00',timezone:localZone,weekday:1,monthday:1,enabled:true};
}

// An older quick task, a reassigned agent or a retired schedule can be reviewed
// and removed. Never convert it into a new destination behind the scenes.
function current(agent,item) {
  return !!(agent.ready && agent.schedule && agent.revision && item.revision===agent.revision &&
    agent.mode===item.mode && (!item.books || agent.books));
}
function Schedule({ agent,data,item,busy,error,save,remove,close,goThread,client }) {
  const [form,setForm] = useState(()=>({...defaults(agent),...item,weekday:item.weekday??1,monthday:item.monthday??1}));
  const update = patch=>setForm(v=>({...v,...patch}));
  const changeMode = mode=>update({mode,message:'',books:false,research:false,
    name:form.name===tasks[form.mode].label ? tasks[mode].label : form.name});
  const task = client?{field:'What should your agent do?',placeholder:agent.ideas[0][1]}:tasks[form.mode];
  const ready = client?current(agent,item):available(form.mode,data);
  const target = !client&&computer(data,form.mode);
  const customTask=client&&isComputer(form.mode);
  const tooLong=client&&form.message?.length>2000;
  const monthly = form.frequency==='monthly', weekly = form.frequency==='weekly';
  const submit = async event=>{
    event.preventDefault();
    if (!ready || busy || tooLong) return;
    if (customTask && !await confirmRemote(data,form.mode,form.message.trim(),'Save this schedule?','Save schedule',true,agent)) return;
    if (target && !await confirmRemote(data,form.mode,form.message.trim(),'Save this '+task.label+' routine?','Save routine',true)) return;
    save({
      ...(target && {[form.mode+'Id']:target.id}),
      ...(client?{revision:item.revision}:form.mode==='chat' && {provider:data.selection.provider,model:data.selection.model}),
      ...(item.id && {id:item.id}),
      name:form.name.trim(),agent:agent.id,mode:form.mode,
      message:task.field ? form.message.trim() : '',books:form.mode==='chat' && !!form.books,
      ...(form.mode==='chat' && form.research && (!client || agent.web) && {research:true}),
      frequency:form.frequency,time:form.time,timezone:form.timezone,enabled:!!form.enabled,
      ...(weekly && {weekday:form.weekday}),...(monthly && {monthday:form.monthday}),
    });
  };
  const placeholder = !client && !ready && (form.mode==='chat' ? 'Choose an AI model in Agent settings to use this task.' :
    'Connect '+task.label+' in Agent settings to use this task.');
  const title=client?(!ready?'Schedule details':item.id?'Edit schedule':'Schedule a task'):item.id?'Edit routine':'New routine';
  return html`<${Modal} title=${title} onClose=${close}>
    <form class="agr-form" onSubmit=${submit} autocomplete="off">
      <div class="modal-body">
        <div class="agr-agent"><${Icon} name="agents"/><bdi>${agent.name}</bdi></div>
        ${client?html`
          <div class="agr-info"><${Icon} name="info"/><p>${!ready?'The agent or its permissions changed. Create a new schedule with an available agent to run this task again.':
            customTask?'Each run sends your task and agent instructions to a separate computer. Chat history and books stay here. Leave out private details.':
            'Each run starts with your task and the access you choose below. Results appear in your chats.'}</p></div>
        `:html`
        <${Field} label="Task"><select data-autofocus disabled=${busy} value=${form.mode} onChange=${e=>changeMode(e.currentTarget.value)}>
          ${Object.entries(tasks).map(([id,t])=> (!isComputer(id) || computer(data,id) || form.mode===id) && html`
            <option key=${id} value=${id} disabled=${!available(id,data)}>${t.label}${!available(id,data)?' (not connected)':''}</option>`)}
        </select><//>
        <div class="agr-info"><${Icon} name="info"/><p>${target && html`<bdi>${target.name} · Review actions in ${service(form.mode)}. </bdi>`}
          ${ready && form.mode==='chat' && html`<bdi>${data.selection.model} · </bdi>`}
          ${placeholder || task.help}${ready && (form.enabled ? ' Results appear here automatically.' : ' This routine will stay paused.')}</p></div>`}
        ${client&&!ready?html`
          <div class="agr-archived"><b>${item.name}</b><p>${item.message}</p>
            <small>${cadence(item)} · ${item.timezone}</small></div>
        `:html`
        <${Field} label=${client?'Task name':'Routine name'}><input required maxlength="60" value=${form.name} disabled=${busy}
          placeholder=${client?'A short title for your chats':''}
          onInput=${e=>update({name:e.currentTarget.value})}/><//>
        ${task.field && html`<${Field} label=${task.field}>
          ${form.mode==='page' ? html`<input type="url" required maxlength="2000" pattern="https://.+" disabled=${busy}
            placeholder=${task.placeholder} value=${form.message} onInput=${e=>update({message:e.currentTarget.value})}/>`
            : html`<textarea required rows=${form.mode==='search'?2:3} maxlength=${form.mode==='search'?500:2000} disabled=${busy}
              placeholder=${task.placeholder} value=${form.message} onInput=${e=>update({message:e.currentTarget.value})}></textarea>`}
        <//>`}
        ${tooLong&&html`<p class="form-error">Shorten the task to 2,000 characters or fewer.</p>`}
        ${form.mode==='chat' && (!client || agent.books) && html`<label class="agr-check"><input type="checkbox" checked=${!!form.books}
          disabled=${busy} onChange=${e=>update({books:e.currentTarget.checked})}/>${client?'Read my books on each run':'Allow the model to read these books'}</label>`}
        ${form.mode==='chat' && (!client || agent.web) && html`<label class="agr-check"><input type="checkbox" checked=${!!form.research}
          disabled=${busy} onChange=${e=>update({research:e.currentTarget.checked})}/>Search public websites on each run</label>
          ${form.research && html`<p class="ag-note">Public queries and links can go to a search service. Leave private details out of this task.</p>`}`}
        <div class="agr-grid">
          <${Field} label="Repeat"><select disabled=${busy} value=${form.frequency} onChange=${e=>update({frequency:e.currentTarget.value})}>
            ${Object.entries(frequencies).map(([id,name])=>html`<option key=${id} value=${id}>${name}</option>`)}
          </select><//>
          <${Field} label="Time"><input type="time" required disabled=${busy} value=${form.time}
            onInput=${e=>update({time:e.currentTarget.value})}/><//>
        </div>
        ${weekly && html`<${Field} label="Day of week"><select disabled=${busy} value=${form.weekday??1} onChange=${e=>update({weekday:Number(e.currentTarget.value)})}>
          ${weekdays.map((day,i)=>html`<option value=${i} key=${day}>${day}</option>`)}
        </select><//>`}
        ${monthly && html`<${Field} label="Day of month" hint=${form.monthday>28?'In shorter months, the routine runs on the last day.':undefined}><select disabled=${busy} value=${form.monthday??1} onChange=${e=>update({monthday:Number(e.currentTarget.value)})}>
          ${Array.from({length:31},(_,i)=>html`<option value=${i+1} key=${i}>${i+1}</option>`)}
        </select><//>`}
        <${Field} label="Time zone"><select disabled=${busy} value=${form.timezone} onChange=${e=>update({timezone:e.currentTarget.value})}>
          ${[...new Set([localZone,'UTC',form.timezone,...zones])].map(zone=>html`<option key=${zone} value=${zone}>${zone.replaceAll('_',' ')}</option>`)}
        </select><//>
        ${client&&!form.enabled&&html`<p class="ag-note">This schedule will stay paused after you save it.</p>`}
        `}
        ${item.history?.length > 0 && html`<details class="agr-runs"><summary>Recent runs</summary>
          ${item.history.map(run=>html`<div class="ag-row" key=${run.id}>
            <span>${dateAt(run.startedAt,item.timezone)}<small>${run.manual?'Manual':'Scheduled'} · ${run.status}</small></span>
            ${run.thread&&html`<button type="button" disabled=${busy} onClick=${()=>{close();goThread(run.thread,run.turn);}}>View run</button>`}
          </div>`)}
        </details>`}
        ${error && html`<p class="form-error" role="alert">${error}</p>`}
      </div>
      <div class="modal-foot">
        ${item.id&&html`<button type="button" class="btn danger-text" disabled=${busy} onClick=${remove}><${Icon} name="trash" size=${14}/>Delete</button>`}
        <span class="spacer"/>
        <button type="button" class="btn" onClick=${close} disabled=${busy}>${client&&!ready?'Done':'Cancel'}</button>
        ${(!client||ready)&&html`<button type="submit" class="btn primary" disabled=${busy || !ready || tooLong || !form.name.trim() || (task.field && !form.message.trim())}>
          ${busy?'Working…':item.id?'Save changes':client?'Save schedule':'Create routine'}</button>`}
      </div>
    </form>
  <//>`;
}

function Row({ data,item,busy,edit,toggle,run,goThread,client,agent }) {
  const latest = item.history?.[0];
  const ready = client?current(agent,item):available(item.mode,data);
  const locked = busy || item.running;
  const next = item.running ? (item.enabled?'Running…':'Running · Future runs paused') : !item.enabled ? 'Paused' : !ready ? (client?'Unavailable':'Setup needed') :
    item.nextRun ? 'Next '+dateAt(item.nextRun,item.timezone) : 'Scheduled';
  const issue = latest?.status==='failed' || latest?.status==='interrupted';
  const review = latest?.status==='review';
  return html`<div class="agr-item">
    <div class="agr-row">
      <button class="agr-title" title=${client?'Schedule details':'Edit routine'} aria-label=${(client&&!ready?'View ':'Edit ')+item.name} onClick=${edit} disabled=${locked}>
        <b class="ellipsis">${item.name}</b><small>${cadence(item)}</small></button>
      <button class="ag-switch agr-switch" role="switch" aria-checked=${!!item.enabled} aria-label=${item.name}
        title=${item.enabled?'Pause routine':'Enable routine'} disabled=${busy || (!item.enabled && !ready)} onClick=${toggle}><i/></button>
    </div>
    ${!client&&isComputer(item.mode) && html`<small class="agr-computer"><bdi>${tasks[item.mode].label}${ready?' · '+data[item.mode].name:''}</bdi></small>`}
    <p class="agr-next" title=${item.timezone}><${Icon} name="clock" size=${13}/>${next}</p>
    ${client&&!ready&&html`<p class="agr-review">This schedule is out of date. Select its name for details.</p>`}
    ${review&&html`<p class="agr-review" role="status">${client?'Ask your accountant to review this task.':'Review in '+service(item.mode)+'.'}${!item.enabled&&ready?' This schedule is paused. Turn it back on after review.':''}</p>`}
    ${issue&&html`<p class="agr-issue" role="status">${latest.error || 'The last run did not finish.'}</p>`}
    <div class="agr-actions">
      ${client&&!ready?html`<button disabled=${locked} onClick=${edit}>Details</button>`:
        html`<button disabled=${locked || !ready} onClick=${run}>Run now</button>`}
      ${latest?.thread && html`<button title=${dateAt(latest.startedAt,item.timezone)} onClick=${()=>goThread(latest.thread,latest.turn)}>
        ${issue || review?'View run':'Latest result'}<${Icon} name="right" size=${13}/></button>`}
    </div>
  </div>`;
}

export function Routines({ data,agent,post,goThread,client=false,schedule,onOpened }) {
  const [item,setItem] = useState(null);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const active = useRef(false);
  const list = (data.routines || []).filter(r=>r.agent===agent.id).map(r=>({...r,mode:r.mode??r.settings?.mode}));
  const canCreate=!client||!!(agent.schedule&&agent.ready);
  function create(seed={}) {
    if (canCreate && !busy) edit(client?{...defaults(agent),name:'',books:agent.books,mode:agent.mode,revision:agent.revision,...seed}:{});
  }
  useEffect(()=>{
    if (client&&schedule) {create(schedule);onOpened();}
  },[schedule]);
  function edit(value) { setError(''); setItem(value); }
  function close() { if (!active.current) edit(null); }
  async function submit(action,body) {
    if (active.current) return;
    active.current=true;setBusy(true);setError('');
    try {
      await post('/routines/'+action,body);
      if (action==='save'||action==='remove') edit(null);
      if (action==='run') toast(client?'Task started.':'Routine started.');
    } catch(e) {
      if (item) setError(e.message); else toast(e.message,'error');
    } finally { active.current=false;setBusy(false); }
  }
  async function change(item,action) {
    const body = {id:item.id};
    if (action==='toggle') body.enabled=!item.enabled;
    if (client && (action==='run' || body.enabled)) {
      if (!current(agent,item)) return;
      if (isComputer(item.mode) && !await confirmRemote(data,item.mode,item.message,
        body.enabled?'Resume this schedule?':'Run this task?',body.enabled?'Resume':'Run now',true,agent)) return;
      body.revision=agent.revision;
      body.message=item.message;
    } else if (!client && isComputer(item.mode) && (action==='run' || body.enabled)) {
      const label=tasks[item.mode].label;
      const title=body.enabled ? 'Resume this '+label+' routine?' : 'Run this task in '+label+'?';
      if (!await confirmRemote(data,item.mode,item.message,title,body.enabled?'Resume':'Run now',true)) return;
      body[item.mode+'Id']=data[item.mode].id;
      body.message=item.message;
    }
    return submit(action,body);
  }
  async function remove() {
    const label=client?'Delete schedule':'Delete routine';
    if (await confirmDialog({title:label+'?',body:'Stop future runs and remove “'+item.name+'” from this agent.',
      danger:true,confirmLabel:label})) await submit('remove',{id:item.id});
  }
  if (!canCreate&&!list.length&&!item) return null;
  const heading=client?'Scheduled tasks':'Routines';
  const label=client?'New schedule':'New routine';
  return html`<section class="agr" aria-label=${heading}>
    <div class="ag-section agr-heading">${heading}
      ${canCreate&&html`<button class="ag-mini" aria-label=${label} title=${label} disabled=${busy} onClick=${()=>create()}><${Icon} name="plus" size=${17}/></button>`}
    </div>
    ${!list.length && canCreate && html`<button class="agr-empty" disabled=${busy} onClick=${()=>create()}>
      <${Icon} name="clock" size=${17}/><span>${client?'Set up regular updates':'Schedule a task'}</span><${Icon} name="right" size=${14}/></button>`}
    ${list.map(r=>html`<${Row} key=${r.id} data=${data} item=${r} busy=${busy} agent=${agent} client=${client}
      edit=${()=>edit(r)} toggle=${()=>change(r,'toggle')} run=${()=>change(r,'run')} goThread=${goThread}/>`)}
    ${item && html`<${Schedule} agent=${agent} data=${data} item=${item} busy=${busy} error=${error} client=${client}
      save=${form=>submit('save',form)} remove=${remove} close=${close} goThread=${goThread}/>`}
  </section>`;
}
