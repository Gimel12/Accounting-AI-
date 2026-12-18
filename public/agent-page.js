import { html, useState, useEffect, useRef, Icon, Modal, Field, confirmDialog } from './lib.js';

function FormInput({ field, value, change, disabled }) {
  const props = { value, disabled, autocomplete:'off', onInput:e=>change(e.currentTarget.value) };
  return html`<${Field} label=${field.label}>
    ${field.type === 'select' ? html`<select ...${props}>
        <option value="" disabled>Choose an option</option>
        ${field.options.map((option,i)=>html`<option key=${i} value=${option}>${option}</option>`)}
      </select>` : html`<input ...${props} maxlength="1000"
        type=${['email','tel','url','date','number'].includes(field.type) ? field.type : 'text'}/>`}
  <//>`;
}

function PageLinks({ links, choose, disabled }) {
  const [query,setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const visible = links.filter(l=>(l.label+' '+l.url).toLowerCase().includes(term));
  return html`<div class="agp-list">
    ${links.length > 6 && html`<label class="agp-search"><${Icon} name="search" />
      <input type="search" aria-label="Filter links" placeholder="Filter links…" value=${query}
        onInput=${e=>setQuery(e.currentTarget.value)}/></label>`}
    <p>Choose a link to review its address in chat before opening it.</p>
    ${visible.map(l=>html`<button key=${l.url} class="agp-link" disabled=${disabled} onClick=${()=>choose(l.url)}>
      <span><bdi>${l.label}</bdi><small dir="ltr">${l.url}</small></span><${Icon} name="right" />
    </button>`)}
    ${!visible.length && html`<p role="status">No matching links.</p>`}
  </div>`;
}

function PageView({ data, thread, post, onClose, openLink }) {
  const { browser:b, snapshot:page, job } = data;
  const cloud = b.mode === 'cloud';
  const [tab,setTab] = useState(b.draft.length ? 'fields' : 'page');
  const [edits,setEdits] = useState({});
  const [pending,setPending] = useState('');
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [takeover,setTakeover] = useState(false);
  const [expired,setExpired] = useState(()=>Date.parse(b.expiresAt)<=Date.now());
  const close = useRef();
  const running = useRef(false);
  const saved = new Map(b.draft.map(item=>[item.id,item.value]));
  const dirty = Object.entries(edits).filter(([id,value])=>value !== (saved.get(id) || '')).map(([id,value])=>({id,value}));
  const locked = !!pending || !!job || expired;
  const fields = page?.fields || [], links = page?.links || [];
  const clock = new Date(b.expiresAt).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
  const menu = [['page','Page'],['links','Links',links.length],['fields','Fields',fields.length]];
  useEffect(()=>{
    const timer=setTimeout(()=>setExpired(true),Math.max(0,Date.parse(b.expiresAt)-Date.now()));
    return ()=>clearTimeout(timer);
  }, [b.expiresAt]);

  function edit(id,value) {
    setError(''); setNotice('');
    setEdits(previous=>({...previous,[id]:value}));
  }
  async function action(name, args={}) {
    if (locked || running.current) return;
    running.current = true;
    setError(''); setNotice(''); setPending(name);
    try {
      return await post('/browser',{thread,action:name,pageId:b.pageId,...args});
    } catch (e) {
      setError(e.message);
      return null;
    } finally { running.current=false; setPending(''); }
  }
  async function save() {
    if (!dirty.length || locked) return;
    if (dirty.length>30) return setError('Save up to 30 fields at a time.');
    const result = await action('fill',{pageId:b.pageId,fields:dirty});
    if (result) {
      setEdits({});
      setNotice(cloud ? 'Draft filled. Check the fields when you take control.' : 'Draft saved for this session. No data was sent to the website.');
    }
  }
  async function end(url) {
    if (locked) return;
    if (cloud || dirty.length || b.draft.length) {
      if (!(await confirmDialog({title:'End this browser session?',
        body:'Any form entries in this session will be lost. Your chat will stay available.',
        danger:true,confirmLabel:'End session'}))) return;
    }
    if (!(await action('close'))) return;
    onClose();
    if (url) openLink(url);
  }
  close.current = async () => {
    if (running.current) return;
    if (!expired && dirty.length && !(await confirmDialog({title:'Discard unsaved edits?',
      body:'Only saved fields will be available when you return.',confirmLabel:'Discard edits',danger:true}))) return;
    onClose();
  };
  function choose(url) {
    if (locked) return;
    if (dirty.length || b.draft.length) return end(url);
    onClose();
    openLink(url);
  }
  async function takeControl() {
    if (locked || dirty.length) return;
    // Reserve the tab on click so the browser can enforce its popup policy.
    // Never put a live session credential in the app DOM or its history.
    const tab = window.open('about:blank','_blank');
    if (!tab) return setError('Allow new tabs for this site, then try again.');
    tab.opener = null;
    const result = await action('takeover');
    if (!result) { tab.close(); return; }
    try {
      const url = new URL(result.url);
      if (url.protocol !== 'https:' || !/(^|\.)browserbase\.com$/.test(url.hostname) || url.username || url.password || url.port) throw new Error();
      tab.location.replace(url.href);
      setTakeover(false);
    } catch { tab.close(); setError('Could not open the live browser. Try again.'); }
  }

  const handingOff = (takeover || b.takenOver) && !expired;
  return html`<${Modal} title=${cloud?'Cloud browser':'Page reader'} wide onClose=${()=>close.current()}>
    <div class="agp-panel">
      <div class="agp-site" tabindex="-1" data-autofocus>
        <span class="agp-mark"><${Icon} name=${cloud?'desktop':'globe'} size=${21}/></span>
        <div class="grow"><h3><bdi>${b.title}</bdi></h3><span dir="ltr">${b.url}</span></div>
      </div>
      ${!handingOff && !expired && html`<div class="agp-menu" role="group" aria-label="Page sections">
        ${menu.filter(([, ,count])=>count!==0).map(([key,label,count])=>html`<button key=${key} aria-pressed=${tab===key}
          onClick=${()=>{setTab(key);setNotice('');setError('');}}>${label}${count && html`<span>${count}</span>`}</button>`)}
      </div>`}
      <div class="agp-body" key=${handingOff?'control':tab}>
        ${expired ? html`<p role="status">This session expired. Open the address again to start a new session.</p>`
          : handingOff ? html`<div class="agp-note"><${Icon} name="shield" size=${18}/>
              <div><b>${b.takenOver?'You control this browser':'Continue in Browserbase'}</b>
              <p>${b.takenOver ? 'The agent can no longer view or edit this page. Reopen it in a new tab or end the session here.' :
                'The page will reconnect to the internet. The website can read your entries, and the agent will lose access. Check every field before you submit.'}</p>
              <p>Use your own device for sensitive information. Keep the live link private.</p></div></div>`
          : tab==='page' ? html`<div class="agp-text" tabindex="0">${page?.text || 'This page has no readable text. It may need an interactive browser.'}</div>`
          : tab==='links' ? html`<${PageLinks} links=${links} choose=${choose} disabled=${locked}/>`
          : html`<div class="agp-note"><${Icon} name="shield" size=${18}/><div>
            <b>${cloud?'Draft in Browserbase':'Draft in this session'}</b>
            <p>${cloud?'Your entries go to the offline cloud page. You take control to finish.' : 'Copy the answers to the official site yourself. This reader never submits a form.'}</p>
            <p>Leave out tax IDs, passwords, payment details and signatures.</p></div></div>
            <div class="agp-fields">${fields.map(field=>html`<${FormInput} key=${field.id} field=${field} disabled=${locked}
              value=${edits[field.id] ?? saved.get(field.id) ?? ''} change=${v=>edit(field.id,v)}/>`)}</div>`}
      </div>
      ${error && html`<p class="agp-error" role="alert">${error}</p>`}
      ${notice && !handingOff && html`<p class="agp-success" role="status">${notice}</p>`}
      ${!expired && html`<div class="agp-expiry"><${Icon} name="clock" size=${14}/>${job?'Wait for the agent to finish before editing this page.':'Session and drafts expire at '+clock}</div>`}
      <div class="modal-foot agp-foot">
        ${!expired && html`<button class="btn danger-text" disabled=${locked} onClick=${()=>end()}>${pending==='close'?'Ending…':'End session'}</button>`}
        <span class="spacer"></span>
        ${takeover && !b.takenOver && !expired ? html`<button class="btn" disabled=${!!pending} onClick=${()=>setTakeover(false)}>Cancel</button>`
          : html`<button class="btn" disabled=${!!pending} onClick=${()=>close.current()}>Back to chat</button>`}
        ${!expired && (dirty.length ? html`<button class="btn primary" disabled=${locked} onClick=${()=>tab==='fields'?save():setTab('fields')}>
          ${tab!=='fields'?'Review edits':pending==='fill'?'Saving…':cloud?'Fill draft':'Save draft'}</button>`
          : cloud && html`<button class="btn primary" disabled=${locked} onClick=${()=>handingOff?takeControl():setTakeover(true)}>
            ${pending==='takeover'?'Opening…':handingOff?'Open live browser':'Take control'}<${Icon} name="right" size=${14}/></button>`)}
      </div>
    </div>
  <//>`;
}

export function BrowserPanel(props) {
  if (!props.data.browser) return html`<${Modal} title="Browser session ended" onClose=${props.onClose}>
    <div class="modal-body"><p>Open the page again to start a new session.</p></div>
    <div class="modal-foot"><button class="btn" onClick=${props.onClose}>Back to chat</button></div>
  <//>`;
  return html`<${PageView} key=${props.data.browser.pageId} ...${props}/>`;
}
