import { html, useState, useEffect, useRef, api, Icon, Modal, Field } from './lib.js';
import { Markdown } from './assistant.js';
import { providerNames } from './ai-providers.js';

const resetTime = iso => iso ? new Date(iso).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}) : '';
const newRequestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n=>n.toString(16).padStart(2,'0')).join('');

function ThreadMessages({ messages }) {
  return html`<ol class="book-chat-messages">${messages.map((message,index) => html`<li key=${index} class=${message.role === 'user' ? 'question' : 'answer'}>
    <span class="message-author">${message.role === 'user' ? 'Question' : 'Assistant'}</span>
    ${message.role === 'user' ? html`<p>${message.content}</p>` : html`<div class="ai-msg bot"><${Markdown} text=${message.content}/></div>`}
  </li>`)}</ol>`;
}

export function ClientAi({ ctx }) {
  const base = `/b/${ctx.bid}/client-ai`;
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [older, setOlder] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const sending = useRef(false);
  const live = useRef(true);
  const log = useRef();
  const question = useRef();
  const bottom = () => requestAnimationFrame(()=>{if(log.current) log.current.scrollTop = log.current.scrollHeight;});
  const refresh = () => setAttempt(i=>i+1);
  useEffect(() => {
    let active = true; live.current = true;
    api(base).then(v=>{if(active){setData(v);setError('');bottom();}}).catch(e=>{if(active)setError(e.message);});
    return ()=>{active = false;live.current=false;};
  }, [base,attempt]);
  // Refresh the allowance when the API's accounting day changes, including after a sleeping tab resumes.
  useEffect(() => {
    if (!data?.resetAt) return;
    const wait = new Date(data.resetAt).getTime()-Date.now();
    if (!Number.isFinite(wait)) return;
    const timer = setTimeout(refresh,Math.max(1000,wait+250));
    return ()=>clearTimeout(timer);
  }, [data?.resetAt,attempt]);

  const send = async e => {
    e?.preventDefault();
    const message = draft.trim();
    if (!message || sending.current || older || !data?.enabled || data.remaining === 0) return;
    const request = pending?.message === message ? pending : {message,requestId:newRequestId()};
    sending.current = true;setPending(request);setBusy(true);setError('');bottom();
    try {
      const result=await api(base+'/messages',{method:'POST',body:request});
      if(live.current){setData(result);setDraft('');setPending(null);bottom();question.current?.focus();}
    } catch (err) {
      if (!live.current) return;
      if (err.status === 429 || err.status === 403) {
        try {const state=await api(base);if(live.current)setData(state);} catch {}
        if(live.current)setPending(null);
      }
      if(live.current)setError(err.message);
    } finally {sending.current=false;if(live.current)setBusy(false);}
  };
  const earlier = async () => {
    if (older || busy || data?.olderCursor == null) return;
    setOlder(true);setError('');
    const height=log.current?.scrollHeight || 0;
    try {
      const result=await api(base+'?before='+encodeURIComponent(data.olderCursor));
      if(!live.current)return;
      setData(d=>({...d,olderCursor:result.olderCursor,messages:[...result.messages,...d.messages]}));
      requestAnimationFrame(()=>{if(log.current)log.current.scrollTop+=log.current.scrollHeight-height;});
    } catch(e){if(live.current)setError(e.message);}
    finally{if(live.current)setOlder(false);}
  };
  if (!data) return html`<div class="page" role="status">${error ? html`<p class="form-error">${error}</p><button class="btn" onClick=${refresh}>Try again</button>`:'Loading your assistant…'}</div>`;
  if (!data.enabled) return html`<div class="page"><h2>Client AI</h2><p>Your accountant can enable an assistant for this login.</p></div>`;
  const exhausted = data.remaining !== null && data.remaining <= 0;
  return html`<section class="book-chat"><header class="book-chat-head"><div><span class="book-chat-business"><${Icon} name="building" size=${14}/>${ctx.biz.name}</span>
    <h2>Ask about your books</h2><p>${providerNames[data.provider] || data.provider} · ${data.model}${data.effort ? ' · ' + data.effort + ' reasoning' : ''}</p></div>
    <div class="book-allowance"><b>${data.dailyLimit === null ? 'Unlimited' : data.remaining + ' left today'}</b>
      <small>${data.dailyLimit === null ? data.used + ' used today' : data.used + ' of ' + data.dailyLimit + ' used'}${data.resetAt ? ' · Resets '+resetTime(data.resetAt) : ''}</small></div></header>
    <div class="book-chat-log" ref=${log} aria-label="Conversation">
      ${data.olderCursor != null && html`<button class="btn sm older-messages" onClick=${earlier} disabled=${older || busy}>${older ? 'Loading…' : 'Load earlier messages'}</button>`}
      ${!data.messages.length && !busy && html`<div class="chat-empty"><span><${Icon} name="sparkle" size=${22}/></span><h3>What would you like to know?</h3><p>Ask about income, expenses or statement coverage for ${ctx.biz.name}.</p></div>`}
      <${ThreadMessages} messages=${data.messages}/>
      ${busy && html`<div role="status" class="chat-pending"><b>Your question</b><p>${pending?.message}</p><small>Preparing an answer…</small></div>`}
    </div>
    <form class="chat-composer" onSubmit=${send}>
      ${error && html`<p role="alert" class="form-error">${error}</p>`}
      ${exhausted && html`<p class="chat-limit" role="status">You’ve reached your daily allowance. ${data.resetAt ? 'You can ask again after ' + resetTime(data.resetAt) + '.' : 'Contact your accountant about your allowance.'}</p>`}
      <label class="sr-only" for="client-question">Your question</label>
      <div class="chat-input"><textarea ref=${question} id="client-question" rows="2" maxlength="8000" placeholder="Ask a question about this business…" value=${draft} disabled=${busy || exhausted}
        onInput=${e=>{setDraft(e.target.value);if(pending?.message!==e.target.value.trim())setPending(null);}}
        onKeyDown=${e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();send();}}}></textarea>
        <button type="submit" class="btn primary" disabled=${!draft.trim() || busy || exhausted || older}><${Icon} name="send" size=${14}/>${busy ? 'Sending…' : pending ? 'Retry question' : 'Send question'}</button></div>
      <p class="ai-disclosure">${data.provider === 'vllm' ? 'Your question, recent chat and a summary of this business’s books go to the remote vLLM server.' :
        ['local','ollama'].includes(data.provider) ? 'Your question and a summary of this business’s books are processed on the local model server.' : `Your question and a summary of this business’s books are sent to ${providerNames[data.provider] || data.provider}.`} Your accountant can review this conversation.</p>
    </form>
  </section>`;
}

function HistoryMessages({ base, conversation }) {
  const [page,setPage]=useState(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState(0);
  const path=base+'/'+encodeURIComponent(conversation.tenantKey);
  useEffect(()=>{
    let live=true;api(path).then(v=>{if(live){setPage(v);setError('');}}).catch(e=>{if(live)setError(e.message);});
    return()=>{live=false;};
  },[path,retry]);
  const older=async()=>{
    if(busy||!page?.olderCursor)return;
    setBusy(true);setError('');
    try {
      const data=await api(path+'?before='+encodeURIComponent(page.olderCursor));
      setPage(old=>({...data,messages:[...data.messages,...old.messages]}));
    }catch(e){setError(e.message);}finally{setBusy(false);}
  };
  return html`<div>${error && html`<p class="form-error" role="alert">${error} ${!page && html`<button class="btn sm" onClick=${()=>setRetry(v=>v+1)}>Try again</button>`}</p>`}
    ${!page && !error ? 'Loading messages…' : page && html`${page.olderCursor != null && html`<button class="btn sm" disabled=${busy} onClick=${older}>Load earlier messages</button>`}
      <${ThreadMessages} messages=${page.messages}/>`}</div>`;
}

export function ChatHistory({ client, close }) {
  const base=`/access/users/${client.id}/ai/conversations`;
  const [conversations,setConversations]=useState(null);
  const [selected,setSelected]=useState(null);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    let live=true;api(base).then(v=>{if(live){setConversations(v.conversations);setSelected(v.conversations[0]?.tenantKey||null);setError('');}}).catch(e=>{if(live)setError(e.message);});
    return()=>{live=false;};
  },[base,retry]);
  const current=conversations?.find(c=>c.tenantKey===selected);
  return html`<${Modal} wide title=${'AI history · '+client.username} onClose=${close}>
    <div class="modal-body history-body">
      ${error ? html`<p role="alert" class="form-error">${error} <button class="btn sm" onClick=${()=>setRetry(v=>v+1)}>Try again</button></p>`
      : !conversations ? 'Loading conversations…' : !conversations.length ? html`<p class="muted">This client has no saved conversations.</p>` : html`
        <${Field} label="Conversation business"><select value=${selected} onChange=${e=>setSelected(e.target.value)}>${conversations.map(c=>html`<option key=${c.tenantKey} value=${c.tenantKey}>${c.businessName} · ${c.turns} ${c.turns===1?'question':'questions'}</option>`)}</select><//>
        ${current && html`<${HistoryMessages} key=${current.tenantKey} base=${base} conversation=${current}/>`}`}
    </div><div class="modal-foot"><span class="spacer"></span><button class="btn primary" onClick=${close}>Done</button></div>
  <//>`;
}
