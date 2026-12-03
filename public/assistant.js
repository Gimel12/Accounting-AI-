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
let known = null; const watchers = new Set();
export const refreshAssistant = () => api('/assistant').then((s) => { known = s; watchers.forEach((f) => f(s)); return s; }).catch(() => null);
export function useAssistant() {
  const [s, setS] = useState(known);
  useEffect(() => { watchers.add(setS); if (!known) refreshAssistant(); return () => { watchers.delete(setS); }; }, []);
  return s;
}

const KEYS_URL = 'https://console.anthropic.com/settings/keys';
const PRIVACY = 'When the assistant is on, your questions and the parts of the books it looks up to answer them (transactions, payees, totals) are sent to Anthropic’s Claude API over an encrypted connection. Nothing is sent while it is off.';

function KeyForm({ label = 'Save key', onSaved }) {
  const [key, setKey] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const save = async () => {
    const k = key.trim();
    if (!k || busy) return;
    setBusy(true); setError('');
    try {
      const r = await api('/assistant/key', { method: 'PUT', body: { key: k } });
      setKey(''); await refreshAssistant();
      if (r.check?.ok) toast('The assistant is connected'); else toast(r.check?.message || 'Key saved', 'error');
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

/** The "AI assistant" card on the Settings page. */
export function AssistantSettings() {
  const s = useAssistant();
  const [testing, setTesting] = useState(false); const [replacing, setReplacing] = useState(false);
  useEffect(() => { refreshAssistant(); }, []);
  if (!s) return html`<section class="card"><h3>AI assistant</h3><p class="muted">Loading…</p></section>`;
  const test = async () => { setTesting(true); const r = await guard(() => api('/assistant/test', { method: 'POST' })); setTesting(false); if (r) toast(r.message, r.ok ? 'ok' : 'error'); };
  const remove = async () => {
    if (!(await confirmDialog({ title: 'Remove the Claude API key?', body: 'The assistant is switched off and nothing more is sent to Anthropic. Your conversations stay here, and you can add a key again at any time.', confirmLabel: 'Remove key', danger: true }))) return;
    if (await guard(() => api('/assistant/key', { method: 'DELETE' }))) { await refreshAssistant(); setReplacing(false); toast('Key removed. The assistant is off.'); }
  };
  const setModel = async (model) => { if (await guard(() => api('/assistant/model', { method: 'PUT', body: { model } }))) { await refreshAssistant(); toast('Model changed'); } };
  return html`<section class="card" id="assistant-settings">
    <h3>AI assistant ${s.configured ? html`<span class="badge ok">On</span>` : html`<span class="badge">Off</span>`}</h3>
    <p class="muted">Ask questions about your books and have changes made for you, from the chat bubble at the bottom right. It runs on Claude, with an API key from your own Anthropic account, so you pay Anthropic only for what you use.</p>
    ${s.configured ? html`
      <dl class="about">
        <dt>API key</dt><dd>${s.source === 'env' ? 'Provided when the app was started' : html`Saved on this Mac, ending in <span class="mono">${s.hint.replace('…', '')}</span>`}</dd>
        <dt>Model</dt><dd><select class="ai-model" aria-label="Model" value=${s.model} onChange=${(e) => setModel(e.target.value)}>${s.models.map((m) => html`<option key=${m.id} value=${m.id}>${m.name} · ${m.note}</option>`)}</select></dd>
      </dl>
      ${replacing && html`<${Field} label="New key" hint="It replaces the saved one as soon as Anthropic accepts it."><${KeyForm} label="Replace key" onSaved=${() => setReplacing(false)} /><//>`}
      <div class="card-actions left">
        <button class="btn" disabled=${testing} onClick=${test}><${Icon} name="zap" size=${14} />${testing ? 'Testing…' : 'Test the connection'}</button>
        ${s.source !== 'env' && html`<button class="btn" onClick=${() => setReplacing(!replacing)}><${Icon} name="pencil" size=${14} />${replacing ? 'Cancel' : 'Replace the key'}</button>`}
        ${s.source !== 'env' && html`<button class="btn danger-text" onClick=${remove}><${Icon} name="trash" size=${14} />Remove the key</button>`}
      </div>` : html`
      <${Field} label="Claude API key" hint=${html`Create one at <a class="link" href=${KEYS_URL} target="_blank" rel="noopener noreferrer">console.anthropic.com</a>, then paste it here. It is checked with Anthropic before it is saved.`}><${KeyForm} /><//>`}
    <p class="muted small">${PRIVACY} The key is kept in a file only you can read, in the data folder on this Mac. It is not part of backups or of “Download everything”, and it is never shown again.</p>
  </section>`;
}

// ---------------------------------------------------------------------------
// Markdown, reduced to what an answer about books needs
// ---------------------------------------------------------------------------
// Only links into the app itself are clickable. A web address the model writes is shown as plain
// text: a reply shaped by something hostile in a bank description must not be able to send the
// reader (and whatever the link carries) to another site with one click.
const APP_LINK = /^#\/b\/\d+\/[a-z]+(\?[^\s]*)?$/;
function inline(text) {
  const out = []; let last = 0; let m;
  const re = /\*\*([^*\n]+?)\*\*|`([^`\n]+?)`|\[([^\]\n]+?)\]\(([^)\s]+?)\)|(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g;
  const clean = text.replace(/\\([$*_`~|#[\]()>.!-])/g, '$1');
  while ((m = re.exec(clean))) {
    if (m.index > last) out.push(clean.slice(last, m.index));
    if (m[1] != null) out.push(html`<strong>${m[1]}</strong>`);
    else if (m[2] != null) out.push(html`<code>${m[2]}</code>`);
    else if (m[3] != null) out.push(APP_LINK.test(m[4]) ? html`<a class="link" href=${m[4]}>${m[3]}</a>` : /^https?:\/\//i.test(m[4]) && m[4] !== m[3] ? `${m[3]} (${m[4]})` : m[3]);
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

export function Markdown({ text }) {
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
      out.push(html`<div class="ai-table"><table><thead><tr>${head.map((h, k) => html`<th class=${right[k] ? 'num' : ''}>${inline(h)}</th>`)}</tr></thead>
        <tbody>${rows.map((r) => html`<tr>${head.map((_, k) => html`<td class=${right[k] ? 'num' : ''}>${inline(r[k] || '')}</td>`)}</tr>`)}</tbody></table></div>`);
    } else if (BULLET.test(line) || NUMBER.test(line)) {
      const ordered = NUMBER.test(line) && !BULLET.test(line); const items = [];
      while (i < lines.length && (BULLET.test(lines[i]) || NUMBER.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const m = lines[i].match(BULLET) || lines[i].match(NUMBER);
        if (m) items.push({ deep: m[1].length >= 2, text: m[3] }); else items[items.length - 1].text += ` ${lines[i].trim()}`;
        i++;
      }
      const li = items.map((it) => html`<li class=${it.deep ? 'deep' : ''}>${inline(it.text)}</li>`);
      out.push(ordered ? html`<ol>${li}</ol>` : html`<ul>${li}</ul>`);
    } else if (/^\s*#{1,6}\s+/.test(line)) { out.push(html`<p class="ai-h">${inline(line.replace(/^\s*#{1,6}\s+/, ''))}</p>`); i++; }
    else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push(html`<hr />`); i++; }
    else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !/^\s*```/.test(lines[i]) && !BULLET.test(lines[i]) && !NUMBER.test(lines[i]) && !/^\s*#{1,6}\s+/.test(lines[i]) && !(lines[i].includes('|') && i + 1 < lines.length && isRule(lines[i + 1]) && lines[i + 1].includes('-'))) para.push(lines[i++]);
      out.push(html`<p>${para.flatMap((l, k) => (k ? [html`<br />`, ...inline(l)] : inline(l)))}</p>`);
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
  const settings = useAssistant();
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
  useEffect(() => { if (open) { refreshAssistant(); setTimeout(() => input.current?.focus(), 30); } }, [open]);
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
        <h3>Meet your bookkeeping assistant</h3>
        <p>Ask about your numbers in plain words, or tell it what to do: categorize, clean up payees, add rules, prepare a period. It works on Claude and needs an API key from your Anthropic account.</p>
        <${KeyForm} label="Turn on" />
        <p class="muted small">Create a key at <a class="link" href=${KEYS_URL} target="_blank" rel="noopener noreferrer">console.anthropic.com</a>. ${PRIVACY} You can remove the key in <a class="link" href=${href(bid, 'settings')}>Settings</a>.</p>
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
      <div class="ai-fine">${settings.modelName} · Answers can be wrong: check what matters.</div>
    </footer>`}
  </aside>`;
}
