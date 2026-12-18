// The AI assistant: the bubble at the bottom right, the chat panel it opens, and the
// Settings card where the Claude API key is added and removed.
//
// The key never reaches this file's memory after it is saved: the server keeps it and only
// reports whether one exists. Replies are rendered through a small Markdown reader that
// builds elements directly, so nothing the model writes is ever inserted as HTML.
import { html, Component, useState, useEffect, useRef, api, toast, guard, Icon, Popover, confirmDialog, href, plural, Field, onScreen } from './lib.js';

// ---------------------------------------------------------------------------
// Whether the assistant is set up (shared by the bubble, Settings and the sidebar)
// ---------------------------------------------------------------------------
const statusByUser = new Map();
const statusRequests = new Map();
const watchers = new Set();
export async function refreshAssistant(userId) {
  const request = (statusRequests.get(userId) || 0) + 1;
  statusRequests.set(userId, request);
  try {
    const status = await api('/assistant');
    if (statusRequests.get(userId) === request) {
      statusByUser.set(userId, status);
      for (const listener of watchers) if (listener.userId === userId) listener.update(status);
    }
    return status;
  } catch { return null; }
}
export function useAssistant(userId) {
  const [status, setStatus] = useState(() => statusByUser.get(userId) || null);
  useEffect(() => {
    const listener = { userId, update: setStatus };
    watchers.add(listener); refreshAssistant(userId);
    return () => { watchers.delete(listener); };
  }, [userId]);
  return status;
}

const KEYS_URL = 'https://console.anthropic.com/settings/keys';
const PRIVACY = 'Claude processes your questions and the bookkeeping details the assistant looks up to answer them.';
const LOCAL_PRIVACY = 'Your local model server processes your questions and the bookkeeping details the assistant looks up.';
const REMOTE_PRIVACY = 'Your configured vLLM Remote server processes your questions and the bookkeeping details the assistant looks up.';
const isSelfHosted = provider => provider === 'local' || provider === 'vllm';
const serverLabel = provider => provider === 'vllm' ? 'vLLM Remote' : 'Local';
const assistantModelLabel = s => isSelfHosted(s.provider)
  ? [serverLabel(s.provider), s.modelName || s.model, s.effort ? s.effort + ' reasoning' : 'Provider default reasoning'].join(' · ')
  : 'Claude · ' + (s.modelName || s.model || 'Default model');

function KeyForm({ userId, label = 'Save key', onSaved }) {
  const [key, setKey] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const save = async () => {
    const k = key.trim();
    if (!k || busy) return;
    setBusy(true); setError('');
    try {
      const r = await api('/assistant/key', { method: 'PUT', body: { key: k } });
      setKey(''); await refreshAssistant(userId);
      if (r.check?.ok) toast('Claude connection verified'); else toast(r.check?.message || 'Key saved', 'error');
      onSaved?.(r);
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  return html`<div class="ai-keyform">
    <div class="ai-keyrow">
      <input type="password" name="claude-api-key" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" placeholder="sk-ant-…" aria-label="Claude API key" value=${key}
        onInput=${(e) => { setKey(e.target.value); setError(''); }} onKeyDown=${(e) => e.key === 'Enter' && save()} />
      <button class="btn primary" disabled=${busy || !key.trim()} onClick=${save}>${busy ? 'Checking…' : label}</button>
    </div>
    ${error && html`<div class="ai-keyerror" role="alert"><${Icon} name="alert" size=${13} />${error}</div>`}
  </div>`;
}

function ClaudeConnection({ settings: s, userId }) {
  const [testing, setTesting] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const test = async () => {
    setTesting(true);
    const r = await guard(() => api('/assistant/test', { method: 'POST' }));
    setTesting(false);
    if (r) toast(r.message, r.ok ? 'ok' : 'error');
  };
  const remove = async () => {
    if (!(await confirmDialog({ title: 'Remove the Claude API key?', body: 'Assistants using the shared Claude connection will need a replacement key. Saved conversations stay available.', confirmLabel: 'Remove key', danger: true }))) return;
    if (await guard(() => api('/assistant/key', { method: 'DELETE' }))) {
      await refreshAssistant(userId); setReplacing(false); toast('Claude key removed');
    }
  };
  const setModel = async model => {
    if (await guard(() => api('/assistant/model', {method:'PUT',body:{model}}))) {
      await refreshAssistant(userId); toast('Shared Claude model updated');
    }
  };
  return html`<details class="my-assistant-connection"><summary>Shared Claude connection and model</summary>
    ${s.configured ? html`<dl class="about">
        <dt>API key</dt><dd>${s.source === 'env' ? 'Provided when the app started' : s.hint ? 'Saved on this Mac, ending in ' + s.hint.replace('…', '') : 'Saved on this Mac'}</dd>
        <dt>Shared model</dt><dd><select class="ai-model" aria-label="Shared Claude model" value=${s.model} onChange=${e=>setModel(e.target.value)}>${s.models.map(m=>html`<option key=${m.id} value=${m.id}>${m.name} · ${m.note}</option>`)}</select></dd>
      </dl>
      ${replacing && html`<${KeyForm} userId=${userId} label="Replace key" onSaved=${()=>setReplacing(false)}/>`}
      <div class="card-actions left"><button class="btn" disabled=${testing} onClick=${test}>${testing ? 'Testing…' : 'Test Claude connection'}</button>
        ${s.source !== 'env' && html`<button class="btn" onClick=${()=>setReplacing(!replacing)}>${replacing ? 'Cancel' : 'Replace key'}</button><button class="btn danger-text" onClick=${remove}>Remove key</button>`}
      </div>` : html`<p class="muted small">Create a Claude API key in your <a class="link" href=${KEYS_URL} target="_blank" rel="noopener noreferrer">Anthropic account</a>.</p>
      <${KeyForm} userId=${userId}/>`}
  </details>`;
}

export function AssistantSettings({ userId }) {
  const status = useAssistant(userId);
  const [saved,setSaved] = useState(null);
  const [provider,setProvider] = useState('');
  const [model,setModel] = useState('');
  const [effort,setEffort] = useState('');
  const [busy,setBusy] = useState('');
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [attempt,setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    api('/assistant/preferences').then(p=>{
      if (!live) return;
      setSaved(p); setProvider(p.provider); setModel(isSelfHosted(p.provider) ? p.model : ''); setEffort(isSelfHosted(p.provider) ? p.effort || '' : ''); setError('');
    }).catch(e=>{if(live)setError(e.message);});
    return ()=>{live=false;};
  }, [userId,attempt]);
  const local = isSelfHosted(provider);
  const remote = provider === 'vllm';
  const modelsFor = id => (id === 'vllm' ? saved?.vllm?.models : saved?.localModels) || [];
  const choices = modelsFor(provider);
  const picked = choices.find(m=>m.id===model);
  const dirty = !!saved && (provider !== saved.provider || (local && (model !== saved.model || effort !== (saved.effort || ''))));
  const choose = value => {
    setProvider(value); setError(''); setNotice('');
    const models = isSelfHosted(value) ? modelsFor(value) : [];
    const restore = value === saved.provider && models.some(m=>m.id === saved.model);
    setModel(restore ? saved.model : models.length === 1 ? models[0].id : '');
    setEffort(restore ? saved.effort || '' : '');
  };
  const scan = async () => {
    if (busy) return;
    setBusy('scan');setError('');setNotice('');
    try {
      const result = await api('/ai/providers/'+provider,{method:'POST',body:{action:'refresh'}});
      const host = result.providers.find(p=>p.id===provider);
      const models = host?.offline || host?.empty ? [] : host?.models || [];
      setSaved(p=>remote ? {...p,vllm:{...host,models}} : {...p,localModels:models});
      const match = models.find(m=>m.id===model);
      if (!model && models.length === 1) setModel(models[0].id);
      if (effort && !match?.efforts.includes(effort)) setEffort('');
      await refreshAssistant(userId);
      if (host?.offline) setError(serverLabel(provider)+' is offline. Check the server and refresh again.');
      else if (models.length) setNotice(serverLabel(provider)+' model list refreshed.');
    } catch (e) {
      setError(e.message);
      if (remote) {
        setSaved(p=>({...p,vllm:{offline:true,models:[]}}));
        await refreshAssistant(userId);
      }
    } finally { setBusy(''); }
  };
  const save = async () => {
    if (busy || !provider || (local && !picked)) return;
    setBusy('save');setError('');setNotice('');
    try {
      const result = await api('/assistant/preferences',{method:'PUT',body:local ? {provider,model,effort:effort || null} : {provider:'anthropic'}});
      setSaved(result);
      const effective = await refreshAssistant(userId);
      setNotice(effective ? 'Assistant settings saved.' : 'Settings saved. Reload to refresh the assistant status.');
    }catch(e){setError(e.message);}finally{setBusy('');}
  };
  const claude = status?.claude || (!isSelfHosted(status?.provider) ? status : null);
  return html`<section id="assistant-settings" class="card my-assistant" aria-labelledby="my-assistant-heading">
    <div class="my-assistant-head"><div><h3 id="my-assistant-heading">My assistant</h3>
      <p class="muted">Choose the model for your accountant chat. It can read and update the books in your current business.</p></div>
      ${status && html`<span class=${status.configured ? 'badge ok' : 'badge'}>${status.configured ? 'On' : 'Off'}</span>`}
    </div>
    ${status && html`<p class="my-assistant-current" aria-label="Active accountant assistant"><${Icon} name="sparkle" size=${14}/>
      <span><b>Currently using</b> ${status.configured ? assistantModelLabel(status) : isSelfHosted(status.provider) ? serverLabel(status.provider)+' model unavailable' : 'Claude · connection required'}</span></p>`}
    ${!saved && !error && html`<p class="muted" role="status">Loading assistant settings…</p>`}
    ${saved && html`<div class="my-assistant-fields">
      <${Field} label="Provider"><select aria-label="Provider" disabled=${!!busy} value=${provider} onChange=${e=>choose(e.target.value)}>
        <option value="anthropic">Anthropic · Claude</option><option value="local">Local model</option>
        ${(saved.vllm || remote) && html`<option disabled=${!saved.vllm} value="vllm">vLLM Remote</option>`}</select><//>
      ${local && html`<${Field} label="Model"><select aria-label="Model" disabled=${!!busy || !choices.length} value=${model} onChange=${e=>{setModel(e.target.value);setEffort('');setNotice('');setError('');}}>
        ${!model && html`<option value="">${choices.length ? 'Choose a model' : 'No models available'}</option>`}
        ${model && !picked && html`<option disabled value=${model}>${model} (unavailable)</option>`}
        ${choices.map(m=>html`<option key=${m.id} value=${m.id}>${m.label || m.id}</option>`)}</select><//>
        ${picked?.efforts?.length > 0 && html`<${Field} label="Reasoning effort"><select aria-label="Reasoning effort" disabled=${!!busy} value=${effort} onChange=${e=>{setEffort(e.target.value);setNotice('');}}>
          <option value="">Provider default${picked.defaultEffort ? ' · '+picked.defaultEffort : ''}</option>
          ${picked.efforts.map(level=>html`<option key=${level} value=${level}>${level}</option>`)}</select><//>`}`}
    </div>
    <p class="muted small">${remote ? REMOTE_PRIVACY : local ? LOCAL_PRIVACY : PRIVACY}</p>
    ${local && !choices.length && html`<p class="muted small">${remote && !saved.vllm ? 'vLLM Remote is no longer configured. Choose another provider.' :
      remote && saved.vllm.offline ? 'vLLM Remote is offline. Refresh when the server is available.' :
      remote && saved.vllm.empty ? 'No models are loaded on vLLM Remote. Load a model on the server and refresh.' :
      'Refresh to discover models on your server.'}</p>`}
    <div class="my-assistant-actions"><button class="btn primary" disabled=${!!busy || (local && !picked)} onClick=${save}>${busy === 'save' ? 'Saving…' : 'Save assistant settings'}</button>
      ${local && (!remote || saved.vllm) && html`<button class="btn" disabled=${!!busy} onClick=${scan}><${Icon} name="refresh" size=${14}/>${busy === 'scan' ? 'Refreshing…' : remote ? 'Refresh vLLM models' : 'Refresh local models'}</button>`}
      ${dirty && !busy && html`<span class="muted small">Unsaved selection</span>`}
    </div>
    ${!local && claude && html`<${ClaudeConnection} settings=${claude} userId=${userId}/>`}`}
    ${error && html`<div class="form-error" role="alert">${error} ${!saved && html`<button class="btn sm" onClick=${()=>setAttempt(v=>v+1)}>Retry</button>`}</div>`}
    ${notice && html`<p class="ok-text small" role="status"><${Icon} name="check" size=${13}/>${notice}</p>`}
  </section>`;
}

// ---------------------------------------------------------------------------
// Markdown, reduced to what an answer about books needs
// ---------------------------------------------------------------------------
// Only app links and URLs from server-supplied agent citations are clickable.
// Never let a model invent an outbound link from a bank description.
const APP_LINK = /^#\/b\/\d+\/[a-z]+(\?[^\s]*)?$/;
function inline(text, sources) {
  const out = []; let last = 0; let m;
  const re = /\*\*([^*\n]+?)\*\*|`([^`\n]+?)`|\[([^\]\n]+?)\]\(([^)\s]+?)\)|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g;
  const clean = text.replace(/\\([$*_`~|#[\]()>.!-])/g, '$1');
  while ((m = re.exec(clean))) {
    if (m.index > last) out.push(clean.slice(last, m.index));
    if (m[1] != null) out.push(html`<strong>${m[1]}</strong>`);
    else if (m[2] != null) out.push(html`<code>${m[2]}</code>`);
    else if (m[3] != null && sources?.some(s=>s.url===m[4]) && /^https:\/\//i.test(m[4])) {
      out.push(html`<a class="link" target="_blank" rel="noopener noreferrer" href=${m[4]}>${new URL(m[4]).hostname}</a>`);
    } else if (m[3] != null) out.push(APP_LINK.test(m[4]) ? html`<a class="link" href=${m[4]}>${m[3]}</a>` : /^https?:\/\//i.test(m[4]) && m[4] !== m[3] ? `${m[3]} (${m[4]})` : m[3]);
    else out.push(html`<em>${m[5]}</em>`);
    last = m.index + m[0].length;
  }
  if (last < clean.length) out.push(clean.slice(last));
  return out;
}
const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const isRule = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const numeric = (s) => /^[-–(]?\s*\$?\s*[\d,]+(\.\d+)?\s*%?\)?$/.test(s) || s === '–' || s === '-' || s === '';
const BULLET = /^(\s*)([-*•])\s+(.*)$/; const NUMBER = /^(\s*)(\d+)[.)]\s+(.*)$/;

export function Markdown({ text, sources }) {
  const span = value => inline(value, sources);
  const lines = String(text).replace(/\r/g, '').split('\n'); const out = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^\s*```/.test(line)) {
      const body = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++; out.push(html`<pre>${body.join('\n')}</pre>`);
    } else if (line.includes('|') && i + 1 < lines.length && isRule(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(line); const rule = cells(lines[i + 1]); const rows = []; i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      const right = head.map((_, k) => /-:$/.test(rule[k] || '') || (rows.length > 0 && rows.every((r) => numeric((r[k] || '').replace(/\*\*/g, ''))) && rows.some((r) => (r[k] || '') !== '')));
      out.push(html`<div class="ai-table"><table><thead><tr>${head.map((h, k) => html`<th class=${right[k] ? 'num' : ''}>${span(h)}</th>`)}</tr></thead>
        <tbody>${rows.map((r) => html`<tr>${head.map((_, k) => html`<td class=${right[k] ? 'num' : ''}>${span(r[k] || '')}</td>`)}</tr>`)}</tbody></table></div>`);
    } else if (BULLET.test(line) || NUMBER.test(line)) {
      const ordered = NUMBER.test(line) && !BULLET.test(line); const items = [];
      while (i < lines.length && (BULLET.test(lines[i]) || NUMBER.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const m = lines[i].match(BULLET) || lines[i].match(NUMBER);
        if (m) items.push({ deep: m[1].length >= 2, text: m[3] }); else items[items.length - 1].text += ` ${lines[i].trim()}`;
        i++;
      }
      const li = items.map((it) => html`<li class=${it.deep ? 'deep' : ''}>${span(it.text)}</li>`);
      out.push(ordered ? html`<ol>${li}</ol>` : html`<ul>${li}</ul>`);
    } else if (/^\s*#{1,6}\s+/.test(line)) { out.push(html`<p class="ai-h">${span(line.replace(/^\s*#{1,6}\s+/, ''))}</p>`); i++; }
    else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push(html`<hr />`); i++; }
    else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i]) && !BULLET.test(lines[i]) && !NUMBER.test(lines[i]) && !/^\s*#{1,6}\s+/.test(lines[i]) && !(lines[i].includes('|') && i + 1 < lines.length && isRule(lines[i + 1]) && lines[i + 1].includes('-'))) para.push(lines[i++]);
      out.push(html`<p>${para.flatMap((l, k) => (k ? [html`<br />`, ...span(l)] : span(l)))}</p>`);
    }
  }
  return html`<div class="ai-md">${out}</div>`;
}

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------
/** First questions to offer, shaped by where these books stand. */
const suggestions = (biz) => [
  'How is the business doing this year?',
  biz.reviewCount ? `What are the ${plural(biz.reviewCount, 'transaction')} waiting for my review?` : 'Are the books ready for my accountant?',
  'What were my biggest expenses?',
  biz.uncategorizedCount ? `Help me categorize the ${plural(biz.uncategorizedCount, 'transaction')} without a category` : 'Who did I pay the most this year?',
];
const ago = (utc) => {
  const mins = Math.max(0, Math.round((Date.now() - new Date(`${utc.replace(' ', 'T')}Z`).getTime()) / 60000));
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 36) return `${plural(Math.round(mins / 60), 'hour')} ago`;
  return `${plural(Math.round(mins / 1440), 'day')} ago`;
};

async function readEvents(res, onEvent) {
  const reader = res.body.getReader(); const decoder = new TextDecoder(); let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, cut); buf = buf.slice(cut + 2);
      let event = null; let data = '';
      for (const line of block.split('\n')) { if (line.startsWith('event: ')) event = line.slice(7); else if (line.startsWith('data: ')) data += line.slice(6); }
      if (event) onEvent(event, data ? JSON.parse(data) : {});
    }
  }
}

function Step({ it }) {
  const icon = it.status === 'ok' ? 'check' : it.status === 'running' ? null : it.status === 'declined' ? 'x' : 'alert';
  return html`<div class=${`ai-step ${it.status}`}>
    ${icon ? html`<${Icon} name=${icon} size=${13} />` : html`<span class="ai-spin" aria-hidden="true"></span>`}
    <span class="ai-step-text">${it.status === 'declined' ? 'Not done, you said no: ' : ''}${it.label}${it.status === 'error' && it.error ? html`<span class="ai-step-why">${it.error}</span>` : ''}</span>
  </div>`;
}
function Steps({ group, busy }) {
  const [open, setOpen] = useState(false);
  const quiet = group.filter((it) => it.status === 'ok' && !it.changed);
  if (busy || open || group.length <= 4 || quiet.length < 3) return html`<div class="ai-steps">${group.map((it) => html`<${Step} key=${it.id} it=${it} />`)}</div>`;
  const loud = group.filter((it) => !quiet.includes(it));
  return html`<div class="ai-steps">
    <button class="ai-step ok more" onClick=${() => setOpen(true)}><${Icon} name="check" size=${13} /><span class="ai-step-text">Looked things up in ${plural(quiet.length, 'place')}</span><${Icon} name="down" size=${12} /></button>
    ${loud.map((it) => html`<${Step} key=${it.id} it=${it} />`)}
  </div>`;
}
function Question({ it, answer, onAnswer, disabled }) {
  return html`<div class=${'ai-ask' + (it.ask.danger ? ' danger' : '')} role="group" aria-label=${it.ask.title}>
    <div class="ai-ask-title"><${Icon} name=${it.ask.danger ? 'alert' : 'info'} size=${15} />${it.ask.title}</div>
    ${it.ask.detail && html`<div class="ai-ask-detail">${it.ask.detail}</div>`}
    <div class="ai-ask-actions">
      <button class=${'btn sm' + (answer === false ? ' active' : '')} disabled=${disabled} onClick=${() => onAnswer(false)}>No, leave it</button>
      <button class=${'btn sm ' + (it.ask.danger ? 'danger' : 'primary')} disabled=${disabled} onClick=${() => onAnswer(true)}>${answer === true ? 'Doing it…' : 'Yes, do it'}</button>
    </div>
  </div>`;
}

/** If the chat itself breaks, it steps aside instead of taking the page with it. */
export class AssistantBoundary extends Component {
  constructor() { super(); this.state = { failed: false }; }
  componentDidCatch(error) { console.error(error); this.setState({ failed: true }); toast('The assistant ran into a problem. Reload the page to use it again.', 'error'); }
  render() { return this.state.failed ? null : this.props.children; }
}

export function Assistant({ ctx, route, open, setOpen }) {
  const { bid, biz, reloadAll } = ctx;
  const settings = useAssistant(ctx.user.id);
  const [chat, setChat] = useState(null);
  const [draft, setDraft] = useState(''); const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [answers, setAnswers] = useState({});
  const [history, setHistory] = useState(null);
  const stop = useRef(null); const list = useRef(); const input = useRef(); const stick = useRef(true);
  const dirty = useRef(false); const reloadTimer = useRef(null); const current = useRef(bid);
  const chatKey = `nexgen.${ctx.user.id}.chat.${bid}`;

  // Each business has its own conversation, and its own copy of this component (it is keyed by
  // business). Leaving a business stops the turn in progress: its replies must not land on,
  // or steer, the screen of another one.
  useEffect(() => {
    const saved = Number(localStorage.getItem(chatKey));
    if (saved) api(`/b/${bid}/assistant/chats/${saved}`).then((c) => { if (current.current === bid) setChat(c); }).catch(() => localStorage.removeItem(chatKey));
    return () => { current.current = null; stop.current?.abort(); clearTimeout(reloadTimer.current); };
  }, [bid]);
  useEffect(() => { if (open) { refreshAssistant(ctx.user.id); setTimeout(() => input.current?.focus(), 30); } }, [open]);
  useEffect(() => {
    const key = (e) => { if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen(!open); } };
    addEventListener('keydown', key); return () => removeEventListener('keydown', key);
  }, [open]);
  // Follow the conversation as it grows, unless the reader scrolled up to look at something.
  useEffect(() => { if (stick.current && list.current) list.current.scrollTop = list.current.scrollHeight; }, [chat, draft, status, busy, open]);
  // The panel changes size with the window (and between docked and floating): stay at the latest message.
  useEffect(() => {
    if (!open || !list.current || typeof ResizeObserver === 'undefined') return undefined;
    const el = list.current;
    const ro = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);

  const softReload = () => { dirty.current = true; if (!reloadTimer.current) reloadTimer.current = setTimeout(() => { reloadTimer.current = null; dirty.current = false; reloadAll(); }, 500); };
  const refetch = async (id, tries = 25) => {
    for (let k = 0; k < tries; k++) {
      const c = await api(`/b/${bid}/assistant/chats/${id}`).catch(() => null);
      if (!c || current.current !== bid) return;
      if (!c.busy) { setChat(c); return; }
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  const onEvent = (event, data) => {
    if (event === 'delta') setDraft((d) => d + data.text);
    else if (event === 'status') setStatus(data.text);
    else if (event === 'reset') { setDraft(''); setStatus(''); }
    else if (event === 'item') {
      setChat((c) => (c ? { ...c, items: c.items.some((i) => i.id === data.id) ? c.items.map((i) => (i.id === data.id ? data : i)) : [...c.items, data] } : c));
      if (data.t === 'assistant') setDraft('');
      if (data.t !== 'user') setStatus('');
    } else if (event === 'navigate') location.hash = data.href;
    else if (event === 'changed') softReload();
    else if (event === 'done') setChat(data.chat);
  };
  const run = async (c, path, body) => {
    setBusy(true); setDraft(''); setStatus(''); stick.current = true;
    const ac = new AbortController(); stop.current = ac; let finished = false; let accepted = false;
    try {
      const res = await fetch(`/api/b/${bid}/assistant/chats/${c.id}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
      if (!(res.headers.get('content-type') || '').includes('event-stream')) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'That did not work. Try again.'); }
      accepted = true; // from here on the message is part of the saved conversation
      await readEvents(res, (event, data) => { if (current.current !== bid) return; if (event === 'done') finished = true; onEvent(event, data); });
    } catch (e) {
      if (e.name !== 'AbortError') toast(e instanceof TypeError ? 'Nexgen_accounting is not answering. Check that the app is still running, then try again.' : e.message, 'error');
    }
    if (current.current === bid) {
      // If the stream ended any other way than with its closing event, the saved conversation is the truth.
      if (!finished) await refetch(c.id);
      setBusy(false); setDraft(''); setStatus(''); setAnswers({});
    }
    stop.current = null;
    if (dirty.current || reloadTimer.current) { clearTimeout(reloadTimer.current); reloadTimer.current = null; dirty.current = false; reloadAll(); }
    setTimeout(() => input.current?.focus(), 30);
    return accepted;
  };
  const send = async (override) => {
    const t = (override ?? text).trim();
    if (!t || busy) return;
    let c = chat;
    if (!c) {
      c = await guard(() => api(`/b/${bid}/assistant/chats`, { method: 'POST' }));
      if (!c) return;
      localStorage.setItem(chatKey, c.id); setChat(c);
    }
    setText('');
    const accepted = await run(c, 'messages', { text: t, view: { page: route.page, query: Object.fromEntries(route.query), transaction: onScreen.transaction, selected: onScreen.selected.slice(0, 200) } });
    // Refused before it started (too long, the app not answering…): give the words back.
    if (!accepted && current.current === bid) setText((now) => now || t);
  };
  const asks = chat ? chat.items.filter((i) => i.t === 'tool' && i.status === 'ask') : [];
  const decide = (id, yes) => {
    const next = { ...answers, [id]: yes };
    setAnswers(next);
    if (asks.every((a) => a.id in next)) run(chat, 'confirm', { decisions: next });
  };
  const undo = async () => {
    const c = await guard(() => api(`/b/${bid}/assistant/chats/${chat.id}/undo`, { method: 'POST' }));
    if (c) { setChat(c); reloadAll(); toast('Changes undone'); }
  };
  const fresh = () => { if (busy) return; localStorage.removeItem(chatKey); setChat(null); setAnswers({}); setText(''); setTimeout(() => input.current?.focus(), 30); };
  const openChat = async (id) => { const c = await guard(() => api(`/b/${bid}/assistant/chats/${id}`)); if (c) { localStorage.setItem(chatKey, c.id); setChat(c); setAnswers({}); stick.current = true; } };
  const loadHistory = () => api(`/b/${bid}/assistant/chats`).then(setHistory).catch(() => setHistory([]));
  const forget = async (h) => {
    if (!(await confirmDialog({ title: 'Delete this conversation?', body: `“${h.title}” is removed from the list. Changes it made to the books stay as they are.`, confirmLabel: 'Delete', danger: true }))) return;
    if (await guard(() => api(`/b/${bid}/assistant/chats/${h.id}`, { method: 'DELETE' }))) { if (chat?.id === h.id) fresh(); loadHistory(); }
  };

  if (!open) {
    return html`<button class="ai-fab no-print" onClick=${() => setOpen(true)} aria-label="Open the assistant" title="Ask the assistant (⌘K)">
      <${Icon} name="sparkle" size=${22} />${chat?.waiting ? html`<span class="ai-fab-dot" aria-label="Waiting for your answer"></span>` : ''}
    </button>`;
  }

  // Group consecutive tool steps so a long piece of work reads as one block.
  const blocks = []; const lastChange = chat ? chat.items.filter((i) => i.t === 'changes').pop() : null;
  for (const it of chat?.items || []) {
    if (it.t === 'tool' && it.status !== 'ask') { const prev = blocks[blocks.length - 1]; if (prev?.group) prev.group.push(it); else blocks.push({ id: `g${it.id}`, group: [it] }); } else blocks.push(it);
  }
  const ready = settings?.configured;
  const empty = !chat || !chat.items.length;

  return html`<aside class="ai-panel no-print" role="complementary" aria-label="Assistant" onKeyDown=${(e) => { if (e.key === 'Escape' && !e.defaultPrevented) setOpen(false); }}>
    <header class="ai-head">
      <span class="ai-mark"><${Icon} name="sparkle" size=${15} /></span>
      <div class="ai-title"><b>Assistant</b><span class="muted ellipsis">${biz.name}</span></div>
      ${ready && html`<button class="iconbtn" onClick=${fresh} disabled=${busy || empty} aria-label="New conversation" title="New conversation"><${Icon} name="plus" /></button>
      <${Popover} width=${300} align="right" onOpen=${(v) => v && loadHistory()} button=${html`<button class="iconbtn" aria-label="Earlier conversations" title="Earlier conversations"><${Icon} name="clock" /></button>`}>
        ${(close) => html`<div class="menu">
          <div class="menu-label">Conversations about ${biz.name}</div>
          <div class="menu-scroll">${!history ? html`<div class="empty-small">Loading…</div>` : !history.length ? html`<div class="empty-small">No earlier conversations.</div>` : history.map((h) => html`<div key=${h.id} class=${'ai-hist' + (chat?.id === h.id ? ' on' : '')}>
            <button class="menu-item" disabled=${busy} onClick=${() => { close(); openChat(h.id); }}><span class="grow ellipsis">${h.title}</span><span class="muted small nowrap">${ago(h.updated_at)}</span></button>
            <button class="iconbtn sm" disabled=${busy} onClick=${() => { close(); forget(h); }} aria-label=${`Delete the conversation “${h.title}”`}><${Icon} name="trash" size=${13} /></button>
          </div>`)}</div>
        </div>`}
      <//>`}
      <button class="iconbtn" onClick=${() => setOpen(false)} aria-label="Close the assistant" title="Close (Esc)"><${Icon} name="x" /></button>
    </header>

    <div class="ai-list" ref=${list} onScroll=${(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; }}>
      ${!settings ? html`<div class="ai-empty muted">Loading…</div>` : !ready ? html`<div class="ai-setup">
        <span class="ai-mark lg"><${Icon} name="sparkle" size=${22} /></span>
        <h3>Set up your assistant</h3>
        <p>${isSelfHosted(settings.provider) ? 'Check the selected model and its connection in My assistant.' : 'Choose a model or connect your Claude account in My assistant.'}</p>
        <a class="btn primary" href=${href(bid,'settings',{section:'assistant'})} onClick=${()=>setOpen(false)}>Open My assistant settings</a>
        ${!isSelfHosted(settings.provider) && html`<details class="my-assistant-connection"><summary>Connect Claude here</summary><${KeyForm} userId=${ctx.user.id} label="Connect Claude" /></details>`}
      </div>` : empty ? html`<div class="ai-empty">
        <span class="ai-mark lg"><${Icon} name="sparkle" size=${22} /></span>
        <h3>What would you like to know or change?</h3>
        <p class="muted">I can read everything in ${biz.name}’s books and make changes for you. I ask before deleting anything, and my changes can be undone.</p>
        <div class="ai-suggest">${suggestions(biz).map((q) => html`<button key=${q} class="btn" onClick=${() => send(q)}>${q}</button>`)}</div>
      </div>` : blocks.map((b) => (b.group ? html`<${Steps} key=${b.id} group=${b.group} busy=${busy} />`
        : b.t === 'user' ? html`<div key=${b.id} class="ai-msg user"><div class="ai-bubble">${b.text}</div></div>`
        : b.t === 'assistant' ? html`<div key=${b.id} class="ai-msg bot"><${Markdown} text=${b.text} /></div>`
        : b.t === 'tool' ? html`<${Question} key=${b.id} it=${b} answer=${answers[b.id]} disabled=${busy} onAnswer=${(yes) => decide(b.id, yes)} />`
        : b.t === 'changes' ? html`<div key=${b.id} class="ai-changes"><${Icon} name="shield" size=${13} /><span>${b.undone ? 'These changes were undone.' : `${b.steps === 1 ? 'The books were changed' : `The books were changed in ${b.steps} steps`}. A backup was saved first.`}</span>
            ${!b.undone && b === lastChange && chat.canUndo && !busy ? html`<button class="btn sm" onClick=${undo}><${Icon} name="undo" size=${13} />Undo</button>` : ''}</div>`
        : html`<div key=${b.id} class=${`ai-note ${b.kind}`}><${Icon} name=${b.kind === 'error' ? 'alert' : 'info'} size=${13} /><span>${b.text}</span></div>`))}
      ${busy && draft ? html`<div class="ai-msg bot"><${Markdown} text=${draft} /></div>` : ''}
      ${busy ? html`<div class="ai-status" role="status" aria-live="polite"><span class="ai-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="ai-status-text">${status || (draft ? '' : 'Thinking…')}</span></div>` : ''}
    </div>

    ${ready && html`<footer class="ai-foot">
      ${chat?.long && !busy ? html`<div class="ai-hint">This conversation is getting long, which makes answers slower and costlier. <button class="linkbtn" onClick=${fresh}>Start a new one</button></div>` : ''}
      <div class="ai-compose">
        <textarea ref=${input} rows="1" aria-label="Message to the assistant" placeholder=${asks.length ? 'Answer above, or write something else…' : 'Ask, or say what to change…'} value=${text}
          onInput=${(e) => { setText(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`; e.target.style.overflowY = e.target.scrollHeight > 140 ? 'auto' : 'hidden'; }}
          onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); e.target.style.height = 'auto'; } }}></textarea>
        ${busy ? html`<button class="ai-send stop" onClick=${() => stop.current?.abort()} aria-label="Stop" title="Stop"><${Icon} name="stop" size=${14} /></button>`
          : html`<button class="ai-send" disabled=${!text.trim()} onClick=${() => send()} aria-label="Send" title="Send (Enter)"><${Icon} name="send" size=${16} /></button>`}
      </div>
      <div class="ai-fine">${assistantModelLabel(settings)} · Check important figures against your reports.</div>
    </footer>`}
  </aside>`;
}
