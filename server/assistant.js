// The AI assistant: a conversation with Claude that reads and changes the books through tools.
//
// How a turn works: the user's message is added to the saved conversation, Claude answers
// (streamed to the chat window), and when it asks for tools they run here, on this computer,
// through the same API routes the screen uses. Deletions and other hard-to-reverse changes
// stop and wait for the user's yes. The conversation is saved after every step, so a reload
// or a restart never leaves it half-written.
//
// Three rules shape the code:
// 1. The conversation sent back to Claude is append-only and replayed exactly as it was
//    received (including its "thinking" blocks). Claude rejects histories that were edited.
// 2. Before the assistant's first change in a turn, the whole database is backed up, so the
//    turn can be undone with one click as long as nothing else has changed since.
// 3. The API key stays on the server. The screen never receives it.
import Anthropic from '@anthropic-ai/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { all, get, run, tx, actor, logActivity } from './db.js';
import { createBackup, listBackups, restoreBackup } from './backup.js';
import { refreshPayees } from './import.js';
import { relinkRules } from './categorize.js';
import { assistantSettings, publicSettings, saveKey, removeKey, saveModel, looksLikeKey, BASE_URL, MODELS } from './assistant-config.js';
import { TOOL, API_TOOLS, checkInput, withoutNulls, ToolError, chartOfBooks } from './assistant-tools.js';
import { accountantPreferences, saveAccountantPreferences, publicAccountantModel, accountantModel } from './accountant-model.js';
import { checkLocalHosts } from './ai-providers.js';
import { askLocalAccountant } from './assistant-local.js';
import { SYSTEM, contextBlock } from './assistant-prompt.js';

// max_tokens: room for the model's thinking plus its answer. A request reserves the whole amount
// against the account's output allowance per minute, so accounts with a small allowance (new
// ones) get the smaller steps automatically.
const TOKEN_STEPS = [16000, 8000, 4000];
const MAX_STEPS = 40;          // model calls in one turn, so a confused loop cannot run forever
const MAX_TEXT = 8000;         // characters in one user message
const MAX_RESULT = 120000;     // characters of one tool result
const LONG_CHAT = 150000;      // tokens: suggest starting a new chat
const TOO_LONG_CHAT = 600000;  // tokens: refuse to continue this chat
const BOOT = randomUUID();     // undo is only offered by the same run of the app that made the change
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
const now = () => new Date().toISOString();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---------------------------------------------------------------------------
// Talking to Claude
// ---------------------------------------------------------------------------
// No automatic retries by the SDK: askResilient retries here, where the cause is known.
const client = (key) => new Anthropic({ apiKey: key, baseURL: BASE_URL, maxRetries: 0 });

// If Anthropic rejects the full request, the same request is tried again in plainer forms.
// The level that worked is remembered until the app restarts.
//   0  everything: fallback to another model when a request is declined, automatic caching
//   1  without the beta features
//   2  nothing optional at all
let plainness = 0;
let tokenStep = 0; // index into TOKEN_STEPS that this account accepts
let smallerWorked = 0; // times a smaller answer size was tried on a guess and worked
const toolsFor = (level) => (level < 2 ? API_TOOLS : API_TOOLS.map(({ eager_input_streaming: _eager, ...t }) => t));
const fingerprint = (level) => sha([SYSTEM, toolsFor(level)]);

function requestBody(settings, messages, level, maxTokens) {
  const body = {
    model: settings.model,
    max_tokens: maxTokens,
    // The marker caches the tools and the instructions together: they are the same on every request.
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    tools: toolsFor(level),
    messages,
  };
  if (level < 2) {
    body.thinking = { type: 'adaptive', display: 'summarized' };
    body.output_config = { effort: settings.effort };
  }
  if (level < 1) {
    body.cache_control = { type: 'ephemeral' }; // also cache the conversation so far
    body.betas = [FALLBACK_BETA];
    body.fallbacks = 'default'; // if a request is declined by a safety filter, Anthropic retries it on another model
  }
  return body;
}

const isThinking = (b) => b.type === 'thinking' || b.type === 'redacted_thinking';
const hasThinking = (messages) => messages.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(isThinking));
// A message cannot be empty, so a reply that was nothing but thinking keeps a placeholder.
const withoutThinking = (messages) => messages.map((m) => {
  if (m.role !== 'assistant' || !Array.isArray(m.content)) return m;
  const content = m.content.filter((b) => !isThinking(b));
  return { ...m, content: content.length ? content : [{ type: 'text', text: '(no reply)' }] };
});

/**
 * What may be sent back to Claude from one of its replies. When a safety filter handed the
 * reply over to another model partway through, the blocks the first model produced before
 * the hand-over (thinking and tool calls) must not be replayed; the marker itself stays.
 */
function replayable(content) {
  const cut = content.map((b) => b.type).lastIndexOf('fallback');
  if (cut < 0) return content;
  return content.filter((b, i) => i >= cut || b.type === 'text');
}

/**
 * One request to Claude, streamed. Resolves to the complete message.
 *
 * Tool inputs stream in as fragments of JSON, and the SDK reads them leniently: input that
 * was cut short or malformed can come back as a smaller but valid-looking object. So the raw
 * text of every tool input is kept and parsed strictly; any that fails is listed in
 * `message.damaged` (tool call id -> raw text) and is never run.
 */
async function ask(api, settings, messages, level, maxTokens, { emit, signal }) {
  const stream = api.beta.messages.stream(requestBody(settings, messages, level, maxTokens), { signal });
  let lastStatus = 0; const raw = new Map();
  stream.on('text', (delta) => emit('delta', { text: delta }));
  stream.on('thinking', (_delta, snapshot) => {
    if (Date.now() - lastStatus < 200) return;
    lastStatus = Date.now();
    emit('status', { text: snapshot.slice(-240) });
  });
  stream.on('streamEvent', (e) => {
    if (e.type === 'content_block_start' && e.content_block.type === 'tool_use') raw.set(e.index, { id: e.content_block.id, text: '' });
    else if (e.type === 'content_block_delta' && e.delta.type === 'input_json_delta' && raw.has(e.index)) raw.get(e.index).text += e.delta.partial_json;
  });
  const message = await stream.finalMessage();
  const damaged = new Map();
  for (const r of raw.values()) {
    try { const v = JSON.parse(r.text || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object'); }
    catch { damaged.set(r.id, r.text); }
  }
  return Object.assign(message, { damaged });
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(new Anthropic.APIUserAbortError()); return; }
  const stop = () => { clearTimeout(timer); reject(new Anthropic.APIUserAbortError()); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});
const header = (e, name) => { try { return e.headers?.get?.(name) ?? null; } catch { return null; } };
const retryAfter = (e) => { const n = Number(header(e, 'retry-after')); return Number.isFinite(n) && n > 0 ? Math.ceil(n) : null; };
/** The account's output-token allowance per minute, when Anthropic reports it. */
const outputAllowance = (e) => { const n = Number(header(e, 'anthropic-ratelimit-output-tokens-limit')); return Number.isFinite(n) && n > 0 ? n : null; };
// Errors that arrive in the middle of a stream carry a type but no HTTP status, so both are checked.
const isRateLimit = (e) => e instanceof Anthropic.RateLimitError || e.type === 'rate_limit_error';
const isRejected = (e) => e instanceof Anthropic.BadRequestError || (e.status == null && e.type === 'invalid_request_error');
const isTransient = (e) => e instanceof Anthropic.APIConnectionError || e instanceof Anthropic.InternalServerError || e.type === 'overloaded_error' || e.type === 'api_error';

/**
 * Ask Claude, and ask again when the failure has a known cure:
 * - a saved conversation whose thinking blocks no longer verify: drop them (the saved
 *   conversation only changes if that request then succeeds);
 * - an optional request feature this account does not accept: send a plainer request;
 * - an output allowance smaller than the answer size asked for: ask for a smaller one. The
 *   smaller size is remembered when Anthropic said the allowance was the reason, or when the
 *   guess has worked twice;
 * - a dropped connection or an overloaded service: try again, twice;
 * - a tool request that arrived as unreadable JSON: nothing ran, so ask again.
 * Tools only run after a complete reply, so asking again never repeats a change.
 */
async function askResilient(api, settings, chat, io) {
  let level = plainness; let step = tokenStep; let messages = chat.messages;
  let stripped = false; let unreadable = 0; let transient = 0; let waited = false; let sure = false;
  for (;;) {
    io.verifyTurn();
    try {
      const message = await ask(api, settings, messages, level, TOKEN_STEPS[step], io);
      // Only now is a cure known to have worked, so only now is it kept.
      chat.messages = messages;
      if (level !== plainness) { console.error(now(), `Assistant: Anthropic accepted the request only in plainer form (level ${level}).`); plainness = level; }
      if (step !== tokenStep && (sure || ++smallerWorked >= 2)) { console.error(now(), `Assistant: this account needs a smaller answer size (max_tokens ${TOKEN_STEPS[step]}).`); tokenStep = step; }
      chat.state.fingerprint = fingerprint(level);
      return message;
    } catch (e) {
      if (io.signal.aborted || e instanceof Anthropic.APIUserAbortError) throw e;
      let again = null;
      if (!(e instanceof Anthropic.APIError)) {
        if (e instanceof Anthropic.AnthropicError && unreadable++ < 2) again = 'because a tool request in the reply could not be read';
      } else if (isRejected(e)) {
        if (!stripped && hasThinking(messages)) again = 'without the saved thinking';
        else if (level < 2) { level++; again = `in a plainer form (level ${level})`; }
        if (again) { messages = withoutThinking(messages); stripped = true; }
      } else if (isRateLimit(e)) {
        const allowance = outputAllowance(e); const wait = retryAfter(e);
        if (step < TOKEN_STEPS.length - 1 && (allowance == null || allowance < TOKEN_STEPS[step])) { sure = allowance != null; step++; again = `with a smaller answer size (${TOKEN_STEPS[step]} tokens)`; }
        else if (!waited && wait != null && wait <= 20) { waited = true; io.emit('status', { text: `Anthropic asked to wait ${wait} seconds…` }); await sleep(wait * 1000, io.signal); again = 'after the wait Anthropic asked for'; }
      } else if (isTransient(e) && transient++ < 2) {
        await sleep(600 * transient, io.signal);
        again = 'after a connection problem';
      }
      if (!again) throw e;
      // The SDK's own message for an unreadable tool request quotes the request, which is book data: keep it out of the log.
      console.error(now(), `Assistant: ${e instanceof Anthropic.APIError ? e.apiMessage || e.message : 'unreadable tool request'}. Asking again ${again}.`);
      io.emit('reset', {});
    }
  }
}

/** Turn an SDK error into something a person can act on. */
function explain(e) {
  const said = e.apiMessage || e.error?.error?.message;
  const api = (text) => (said ? `${text} Anthropic said: “${clip(String(said), 300)}”` : text);
  if (e instanceof Anthropic.APIUserAbortError) return { kind: 'stopped', message: 'Stopped.' };
  if (e instanceof Anthropic.AuthenticationError) return { kind: 'key', message: 'Anthropic did not accept the API key. Check it in Settings, under AI assistant.' };
  if (e instanceof Anthropic.PermissionDeniedError) return { kind: 'key', message: api('This API key is not allowed to use the selected model.') };
  if (e instanceof Anthropic.NotFoundError) return { kind: 'key', message: api('The selected model is not available for this API key. Choose another model in Settings.') };
  if (e instanceof Anthropic.APIError && (e.status === 402 || e.type === 'billing_error')) return { kind: 'key', message: api('There is a billing problem with this Anthropic account. Check its credit balance in the Anthropic Console.') };
  if (e instanceof Anthropic.APIError && isRateLimit(e)) { const wait = retryAfter(e); return { kind: 'busy', message: `Anthropic is limiting requests for this key right now. Wait ${wait ? `about ${wait} seconds` : 'a minute'} and try again. New Anthropic accounts start with low limits, which rise as the account is used.` }; }
  if (e instanceof Anthropic.APIError && isRejected(e)) return { kind: 'rejected', message: api('Anthropic could not process this request.') };
  if (e instanceof Anthropic.APIConnectionError) return { kind: 'offline', message: 'Could not reach Anthropic. Check the internet connection and try again.' };
  if (e instanceof Anthropic.APIError && isTransient(e)) return { kind: 'busy', message: 'Anthropic is having trouble right now. Try again in a moment.' };
  if (e instanceof Anthropic.APIError) return { kind: 'rejected', message: api('Anthropic returned an error.') };
  if (e instanceof Anthropic.AnthropicError) { console.error(now(), 'Assistant: a tool request in the reply could not be read, three times in a row.'); return { kind: 'rejected', message: 'Claude’s reply arrived damaged and could not be used. Nothing was changed by that step. Try again.' }; }
  console.error(now(), 'Assistant failed:', e);
  return { kind: 'internal', message: 'The assistant ran into a problem inside the app. Try again; if it keeps happening, restart Nexgen_accounting.' };
}

/** Check a key with Anthropic. Counting tokens is free and exercises the key, the model and the tools. */
async function verify(key, settings) {
  const api = client(key);
  const hello = [{ role: 'user', content: 'Hello' }];
  try { await api.beta.messages.countTokens({ model: settings.model, messages: hello }); }
  catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, fatal: true, message: 'Anthropic did not accept this key. Copy it again from the Anthropic Console and paste the whole key.' };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, message: 'The key was saved, but Anthropic could not be reached to check it. Check the internet connection.' };
    return { ok: false, message: explain(e).message };
  }
  try {
    const r = await api.beta.messages.countTokens({ model: settings.model, system: [{ type: 'text', text: SYSTEM }], tools: toolsFor(plainness), messages: hello });
    return { ok: true, tokens: r.input_tokens };
  } catch (e) {
    if (!(e instanceof Anthropic.APIError)) throw e;
    console.error(now(), 'Assistant: the full setup was rejected while checking the key:', e.message);
    return { ok: false, message: `The key works, but Anthropic rejected the assistant's setup. ${explain(e).message}` };
  }
}

// ---------------------------------------------------------------------------
// Saved conversations
// ---------------------------------------------------------------------------
const running = new Map(); // chat ID -> accountant, selected model and controller for this in-flight reply

function loadChat(bid, id) {
  const r = get('SELECT * FROM assistant_chats WHERE id=? AND business_id=?', Number(id) || 0, bid);
  if (!r) return null;
  return { id: r.id, business_id: r.business_id, title: r.title, created_at: r.created_at, updated_at: r.updated_at, messages: JSON.parse(r.messages), items: JSON.parse(r.items), state: JSON.parse(r.state) };
}
function saveChat(chat) {
  run("UPDATE assistant_chats SET title=?, messages=?, items=?, state=?, updated_at=datetime('now') WHERE id=?", chat.title, JSON.stringify(chat.messages), JSON.stringify(chat.items), JSON.stringify(chat.state), chat.id);
}
/**
 * If the app stopped between a tool request and its results (a crash, a restart), the saved
 * conversation ends with requests nobody answered. Claude refuses such a history, so they
 * are answered now.
 */
function closeOpenCalls(chat) {
  const last = chat.messages[chat.messages.length - 1];
  if (last?.role !== 'assistant' || !Array.isArray(last.content)) return;
  const calls = last.content.filter((b) => b.type === 'tool_use');
  if (!calls.length) return;
  chat.messages.push({ role: 'user', content: calls.map((t) => ({ type: 'tool_result', tool_use_id: t.id, is_error: true, content: 'This step was interrupted before its result was recorded. Look at the books before repeating it.' })) });
  for (const it of chat.items) if (it.t === 'tool' && (it.status === 'running' || it.status === 'ask')) { it.status = 'error'; it.error = 'Interrupted.'; delete it.ask; }
}
/** How a step that was asked about, and not done, is described afterwards: by its question. */
const unasked = (item) => (item.ask?.title ? item.ask.title.replace(/\?$/, '') : item.label);
const addItem = (chat, item) => { const it = { id: (chat.state.seq = (chat.state.seq || 0) + 1), ...item }; chat.items.push(it); return it; };

function changingModel(chat, settings) {
  return (chat.state.provider || 'anthropic') !== settings.provider ||
    (chat.state.model && chat.state.model !== settings.model);
}
function resumeOnNewModel(chat, priorItems, currentInput) {
  const history = [];
  let length = 0;
  for (let i = priorItems - 1; i >= 0; i--) {
    const item = chat.items[i];
    let entry;
    if (item.t === 'user' || item.t === 'assistant') entry = {role:item.t, text:item.text};
    else if (item.t === 'tool') entry = {action:item.label, status:item.status};
    else continue;
    length += JSON.stringify(entry).length;
    if (length > 32000) break;
    history.push(entry);
  }
  const content = [];
  if (history.length) content.push({type:'text', text:'Visible conversation before the accountant switched models. Completed actions have already run. Check the current books for details.\\n' + JSON.stringify(history.reverse())});
  chat.messages = [{role:'user', content:[...content, ...currentInput]}];
  delete chat.state.fingerprint;
  if (chat.state.usage) chat.state.usage.last = 0;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
export function registerAssistant({ on, onB, bad, callApi, changes, STREAMED, SECURITY, today }) {
  const canUndo = (chat) => {
    const c = chat.state.lastChange;
    return !!c && !c.undone && !c.lasting && !c.mixed && c.boot === BOOT && c.seq === changes() && !chat.state.pending && listBackups().some((b) => b.name === c.backup);
  };
  const publicChat = (chat) => ({
    id: chat.id, title: chat.title, created_at: chat.created_at, updated_at: chat.updated_at,
    items: chat.items, waiting: !!chat.state.pending, busy: running.has(chat.id), canUndo: canUndo(chat),
    long: (chat.state.usage?.last || 0) > LONG_CHAT,
  });
  const theChat = (c) => loadChat(c.bid, c.params.id) || bad('That conversation no longer exists.', 404);
  const theKey = () => { const s = assistantSettings(); if (!s.key) bad('The assistant is not set up yet. Add a Claude API key in Settings.', 409); return s; };

  // ----- Setup -----
  on('GET', '/api/assistant', async c => {
    const current = publicAccountantModel(c.user);
    if (current.provider === 'anthropic') return current;
    await checkLocalHosts();
    c.reauthorize();
    return publicAccountantModel(c.user);
  });
  on('GET', '/api/assistant/preferences', async c => {
    await checkLocalHosts();
    c.reauthorize();
    return accountantPreferences(c.user);
  });
  on('PUT', '/api/assistant/preferences', async c => {
    const body = await c.json();
    if (body?.provider === 'vllm' || body?.provider === 'local') await checkLocalHosts();
    c.reauthorize();
    const saved = saveAccountantPreferences(c.user, body);
    for (const turn of running.values()) {
      if (turn.userId === c.user.id && (turn.provider !== saved.provider || turn.model !== saved.model || turn.effort !== saved.effort)) turn.controller.abort();
    }
    return saved;
  }, {quiet:true});
  on('PUT', '/api/assistant/key', async (c) => {
    const key = String((await c.json()).key ?? '').trim();
    if (!looksLikeKey(key)) bad('That does not look like a Claude API key. It starts with “sk-ant-” and has no spaces.');
    const check = await verify(key, assistantSettings());
    if (check.fatal) bad(check.message);
    c.reauthorize();
    saveKey(key);
    return { ...publicAccountantModel(c.user), check };
  }, { quiet: true });
  on('DELETE', '/api/assistant/key', c => { removeKey(); return publicAccountantModel(c.user); }, { quiet: true });
  on('PUT', '/api/assistant/model', async (c) => {
    const { model } = await c.json();
    if (!MODELS.some((m) => m.id === model)) bad('Choose one of the listed models.');
    saveModel(model);
    return publicAccountantModel(c.user);
  }, { quiet: true });
  on('POST', '/api/assistant/test', async () => { const s = theKey(); const check = await verify(s.key, s); return { ok: check.ok, message: check.ok ? `Connected to ${publicSettings().modelName}.` : check.message }; }, { quiet: true });

  // ----- Conversations -----
  onB('GET', '/assistant/chats', (c) => all("SELECT id, title, updated_at, json_array_length(items) n FROM assistant_chats WHERE business_id=? AND json_array_length(items) > 0 ORDER BY updated_at DESC, id DESC LIMIT 50", c.bid));
  onB('POST', '/assistant/chats', (c) => {
    // Reuse a conversation nobody has written in yet, so empty ones never pile up.
    const empty = get("SELECT id FROM assistant_chats WHERE business_id=? AND json_array_length(items) = 0 ORDER BY id DESC LIMIT 1", c.bid);
    const id = empty?.id ?? Number(run('INSERT INTO assistant_chats (business_id) VALUES (?)', c.bid).lastInsertRowid);
    return publicChat(loadChat(c.bid, id));
  }, { quiet: true });
  onB('GET', '/assistant/chats/:id', (c) => publicChat(theChat(c)));
  onB('DELETE', '/assistant/chats/:id', (c) => {
    const chat = theChat(c);
    if (running.has(chat.id)) bad('The assistant is still working in that conversation.', 409);
    run('DELETE FROM assistant_chats WHERE id=?', chat.id);
  }, { quiet: true });

  // ----- A turn -----
  const toolContext = (bid, emit) => ({
    bid,
    get business() { return get('SELECT * FROM businesses WHERE id=?', bid); },
    api: (method, path, { query, body, absolute } = {}) => callApi(method, absolute ? path : `/api/b/${bid}${path}`, { query, body }),
    emit,
  });
  const refusal = (tu, text) => ({ type: 'tool_result', tool_use_id: tu.id, is_error: true, content: text });

  /** Run one tool the model asked for. Never throws: a failure becomes an error result the model can read. */
  async function runTool(chat, tu, item, emit) {
    const tool = TOOL.get(tu.name); const turn = chat.state.turn;
    const writes = tool.mode === 'write' && !tool.quiet;
    const before = changes();
    let result;
    try {
      if (writes && !turn.backup) { turn.backup = createBackup('before-assistant').name; turn.seq0 = before; turn.boot = BOOT; }
      // Someone else changed the books meanwhile, or the app restarted and the count started over:
      // either way the backup no longer stands for "just before the assistant".
      if (writes && (turn.boot !== BOOT || before !== turn.seq0 + turn.own)) turn.mixed = true;
      const out = await actor.run('assistant', () => tool.run(toolContext(chat.business_id, emit), tu.input));
      const text = JSON.stringify(out);
      if (text.length > MAX_RESULT) throw new ToolError('That is too much to read at once. Ask for less: a shorter period, a smaller limit or a narrower search.');
      result = { type: 'tool_result', tool_use_id: tu.id, content: text };
      Object.assign(item, { status: 'ok', label: tool.label(tu.input, out) });
    } catch (e) {
      const known = e instanceof ToolError || Number.isInteger(e.status);
      if (!known) console.error(now(), `Assistant tool ${tu.name} failed:`, e);
      const message = known ? e.message : 'The app hit an internal problem while doing this. Nothing was changed by this step.';
      result = refusal(tu, message);
      Object.assign(item, { status: 'error', label: tool.label(tu.input), error: clip(message, 300) });
    }
    const moved = changes() - before;
    if (moved > 0 && !tool.quiet) { turn.own += moved; turn.wrote = true; turn.steps = (turn.steps || 0) + 1; if (tool.lasting) turn.lasting = true; item.changed = true; emit('changed', {}); }
    delete item.ask;
    emit('item', item);
    return result;
  }

  /** Keep asking Claude and running its tools until it has nothing more to do, or needs a yes. */
  async function loop(chat, io, settings, verifyTurn) {
    const local = settings.provider === 'local' || settings.provider === 'vllm';
    const api = local ? null : client(settings.key);
    const { emit, signal } = io;
    const usage = (chat.state.usage ||= { in: 0, out: 0, read: 0, write: 0, last: 0 });
    for (let step = 0; ; step++) {
      if (signal.aborted) throw new Anthropic.APIUserAbortError();
      if (step >= MAX_STEPS) { emit('item', addItem(chat, { t: 'note', kind: 'info', text: 'The assistant stopped after many steps. Say “continue” if there is more to do.' })); return; }
      verifyTurn();
      const message = local
        ? await askLocalAccountant({ provider:settings.provider, model:settings.model, effort:settings.effort, system:SYSTEM, tools:API_TOOLS,
          messages:chat.messages, signal:io.signal, emit:io.emit })
        : await askResilient(api, settings, chat, io);
      verifyTurn();
      const u = message.usage || {};
      usage.in += u.input_tokens || 0; usage.out += u.output_tokens || 0; usage.read += u.cache_read_input_tokens || 0; usage.write += u.cache_creation_input_tokens || 0;
      usage.last = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);

      if (message.stop_reason === 'refusal') {
        // Declined by a safety filter: whatever arrived is incomplete and is not kept.
        emit('reset', {});
        emit('item', addItem(chat, { t: 'note', kind: 'error', text: 'The assistant declined to answer this request. Try wording it differently.' }));
        return;
      }
      const content = replayable(message.content);
      const calls = content.filter((b) => b.type === 'tool_use');
      if (message.stop_reason === 'max_tokens' && calls.length) {
        // A tool request cut off mid-way must never run: its input may be incomplete.
        emit('reset', {});
        emit('item', addItem(chat, { t: 'note', kind: 'error', text: 'The answer was cut off before the assistant could finish. Nothing was changed by that last step. Try asking for a smaller piece.' }));
        return;
      }
      // A reply with neither words nor tool requests (only thinking) says nothing and is not kept.
      if (!calls.length && !content.some((b) => b.type === 'text' && b.text.trim())) {
        emit('reset', {});
        emit('item', addItem(chat, { t: 'note', kind: 'info', text: message.stop_reason === 'max_tokens' ? 'The assistant ran out of room before it could answer. Try asking for something smaller, or ask again.' : 'The assistant had nothing to add. Try asking again.' }));
        return;
      }
      chat.messages.push({ role: 'assistant', content });
      for (const b of content) if (b.type === 'text' && b.text.trim()) emit('item', addItem(chat, { t: 'assistant', text: b.text }));
      if (message.stop_reason === 'max_tokens') emit('item', addItem(chat, { t: 'note', kind: 'info', text: 'The answer was cut off because it got too long. Ask for the rest, or for a shorter version.' }));
      saveChat(chat);
      if (message.stop_reason === 'pause_turn') continue;
      if (!calls.length) return;

      // Run what can run now; anything that needs a yes waits for the user.
      const results = {}; const awaiting = [];
      for (const call of calls) {
        verifyTurn();
        const tool = TOOL.get(call.name);
        // The saved conversation keeps the request exactly as Claude sent it; the tool gets a tidied copy.
        const tu = { id: call.id, name: call.name, input: tool && call.input && typeof call.input === 'object' ? withoutNulls(tool.schema, call.input) : call.input };
        const item = addItem(chat, { t: 'tool', tool: tu.name, status: 'running', label: tool && !message.damaged.has(tu.id) && !checkInput(tool.schema, tu.input) ? tool.label(tu.input) : tu.name.replace(/_/g, ' ') });
        const fail = (text) => { Object.assign(item, { status: 'error', error: clip(text, 300) }); emit('item', item); results[tu.id] = refusal(tu, text); };
        if (!tool) { fail(`There is no tool named ${tu.name}.`); continue; }
        if (message.damaged.has(tu.id)) { Object.assign(item, { status: 'error', error: 'The request for this step arrived incomplete, so it was not run.' }); emit('item', item); results[tu.id] = refusal(tu, JSON.stringify({ INVALID_JSON: message.damaged.get(tu.id) })); continue; }
        const problem = checkInput(tool.schema, tu.input);
        if (problem) { Object.assign(item, { status: 'error', error: problem }); emit('item', item); results[tu.id] = refusal(tu, JSON.stringify({ INVALID_JSON: JSON.stringify(tu.input), problem })); continue; }
        let question = null;
        if (tool.confirm) { try { question = await tool.confirm(toolContext(chat.business_id, emit), tu.input); } catch (e) { if (!(e instanceof ToolError) && !Number.isInteger(e.status)) console.error(now(), e); fail(e instanceof ToolError || Number.isInteger(e.status) ? e.message : 'The app could not prepare this step.'); continue; } }
        if (question) { Object.assign(item, { status: 'ask', ask: question, label: question.title.replace(/\?$/, '') }); emit('item', item); awaiting.push({ id: tu.id, name: tu.name, input: tu.input, item: item.id }); continue; }
        emit('item', item);
        results[tu.id] = await runTool(chat, tu, item, emit);
        saveChat(chat);
      }
      if (awaiting.length) { chat.state.pending = { order: calls.map((t) => t.id), results, awaiting }; saveChat(chat); return; }
      chat.messages.push({ role: 'user', content: calls.map((t) => results[t.id]) });
      saveChat(chat);
    }
  }

  /** Close a turn: remember what can be undone and tell the chat window what changed. */
  function finishTurn(chat, emit) {
    const turn = chat.state.turn;
    if (chat.state.pending || !turn) return;
    if (turn.wrote) {
      chat.state.lastChange = { backup: turn.backup, seq: turn.seq0 + turn.own, mixed: !!turn.mixed || turn.boot !== BOOT, lasting: !!turn.lasting, boot: turn.boot, at: now() };
      emit('item', addItem(chat, { t: 'changes', steps: turn.steps || 1, lasting: !!turn.lasting }));
    }
    chat.state.turn = null;
  }

  /** Stream a turn to the chat window as server-sent events. */
  async function streamTurn(c, chat, prepare) {
    if (running.has(chat.id)) bad('The assistant is still working on the previous message.', 409);
    const settings = accountantModel(c.user);
    const switching = changingModel(chat, settings);
    const previousItems = chat.items.length;
    const verifyTurn = () => {
      ac.signal.throwIfAborted();
      c.authorizeBusiness();
      const current = accountantModel(c.user);
      if (current.provider !== settings.provider || current.model !== settings.model || current.effort !== settings.effort) {
        bad('Your assistant model changed during this reply. Send the message again to continue with the selected model.', 409);
      }
    };
    const { res } = c;
    const ac = new AbortController();
    running.set(chat.id, {userId:c.user.id, provider:settings.provider, model:settings.model, effort:settings.effort, controller:ac});
    res.writeHead(200, { ...SECURITY, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const emit = (event, data) => { if (!res.writableEnded && !res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    const ping = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': waiting\n\n'); }, 15000);
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    try {
      const currentInput = await prepare(emit, switching, verifyTurn);
      if (switching) resumeOnNewModel(chat, previousItems, currentInput);
      chat.state.provider = settings.provider;
      chat.state.model = settings.model;
      saveChat(chat);
      await loop(chat, { emit, signal: ac.signal, verifyTurn }, settings, verifyTurn);
    } catch (e) {
      let why;
      if (ac.signal.aborted) why = {kind:'stopped', message:'Stopped.'};
      else if (e.status && !(e instanceof Anthropic.APIError)) why = {kind:'error', message:e.message};
      else if (settings.provider === 'vllm') why = {kind:'error', message:'vLLM Remote could not finish this reply. Check the server connection and try again.'};
      else if (settings.provider === 'local') why = {kind:'error', message:'The local model could not finish this reply. Check the local AI service and try again.'};
      else why = explain(e);
      emit('reset', {});
      emit('item', addItem(chat, { t: 'note', kind: why.kind === 'stopped' ? 'info' : 'error', text: why.message }));
    } finally {
      clearInterval(ping);
      running.delete(chat.id);
      try { finishTurn(chat, emit); saveChat(chat); } catch (e) { console.error(now(), 'Assistant: could not save the conversation:', e); }
      emit('done', { chat: publicChat(chat) });
      res.end();
    }
    return STREAMED;
  }

  onB('POST', '/assistant/chats/:id/messages', async (c) => {
    const chat = theChat(c); const b = await c.json();
    const text = String(b.text ?? '').trim();
    if (!text) bad('Write a message first.');
    if (text.length > MAX_TEXT) bad(`That message is too long (${MAX_TEXT} characters at most).`);
    if ((chat.state.usage?.last || 0) > TOO_LONG_CHAT && !changingModel(chat, accountantModel(c.user))) bad('This conversation has become too long to continue. Start a new chat: the books keep everything that was done here.', 409);
    return streamTurn(c, chat, (emit, switching) => {
      const s = chat.state; const blocks = [];
      // A question left unanswered counts as a no: the model is told, and the new message follows.
      if (s.pending) {
        for (const w of s.pending.awaiting) {
          s.pending.results[w.id] = { type: 'tool_result', tool_use_id: w.id, content: 'Not done. The user did not approve this step; they sent a new message instead.' };
          const item = chat.items.find((x) => x.id === w.item); if (item) { Object.assign(item, { status: 'declined', label: unasked(item) }); delete item.ask; emit('item', item); }
        }
        blocks.push(...s.pending.order.map((id) => s.pending.results[id]));
        s.pending = null;
        // That turn may already have changed the books before it stopped to ask: record it, so
        // the changes are shown and can be undone, before the new turn begins.
        finishTurn(chat, emit);
      } else closeOpenCalls(chat);
      // Instructions or tools changed since this conversation was saved (an app update): the
      // saved thinking no longer verifies, so it is dropped once and the conversation goes on.
      if (s.fingerprint && s.fingerprint !== fingerprint(plainness)) chat.messages = withoutThinking(chat.messages);
      const ids = (v) => (Array.isArray(v) ? v.filter((x) => Number.isInteger(x) && x > 0).slice(0, 200) : []);
      const view = b.view && typeof b.view === 'object' ? { page: String(b.view.page || ''), query: b.view.query && typeof b.view.query === 'object' ? b.view.query : {}, transaction: ids([b.view.transaction])[0] || null, selected: ids(b.view.selected) } : null;
      const chart = sha(chartOfBooks(c.bid));
      blocks.push({ type: 'text', text: contextBlock(c.business, { today: today(), view, chart: !!switching || !chat.messages.length || s.chart !== chart, notes: s.notes || [] }) }, { type: 'text', text });
      s.chart = chart;
      s.notes = [];
      const last = chat.messages[chat.messages.length - 1];
      // After an interrupted turn the conversation already ends with a user message: continue it.
      if (last?.role === 'user') last.content = [...(Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content) }]), ...blocks];
      else chat.messages.push({ role: 'user', content: blocks });
      s.turn = { backup: null, seq0: 0, own: 0, mixed: false, wrote: false, lasting: false, steps: 0 };
      if (!chat.title) chat.title = clip(text.replace(/\s+/g, ' '), 70);
      emit('item', addItem(chat, { t: 'user', text }));
      return blocks.filter(block => block.type === 'text');
    });
  }, { quiet: true });

  onB('POST', '/assistant/chats/:id/confirm', async (c) => {
    const chat = theChat(c); const b = await c.json();
    const pending = chat.state.pending;
    if (!pending) bad('There is nothing waiting for an answer in this conversation.', 409);
    const decisions = b.decisions && typeof b.decisions === 'object' ? b.decisions : {};
    return streamTurn(c, chat, async (emit, switching, verifyTurn) => {
      chat.state.turn ||= { backup: null, seq0: 0, own: 0, mixed: false, wrote: false, lasting: false, steps: 0 };
      for (const w of pending.awaiting) {
        verifyTurn();
        const item = chat.items.find((x) => x.id === w.item) || addItem(chat, { t: 'tool', tool: w.name });
        if (decisions[w.item] === true) { Object.assign(item, { status: 'running' }); emit('item', item); pending.results[w.id] = await runTool(chat, { id: w.id, name: w.name, input: w.input }, item, emit); }
        else {
          Object.assign(item, { status: 'declined', label: unasked(item) }); delete item.ask; emit('item', item);
          pending.results[w.id] = { type: 'tool_result', tool_use_id: w.id, content: 'The user said no. This was NOT done. Do not try it again, and do not look for another way to do the same thing, unless the user asks.' };
        }
      }
      chat.messages.push({ role: 'user', content: pending.order.map((id) => pending.results[id]) });
      chat.state.pending = null;
      if (switching) return [
        {type:'text', text:contextBlock(c.business, {today:today(), chart:true})},
        {type:'text', text:'The accountant has responded to the pending action confirmations. Summarize the outcome using the recorded action statuses above.'},
      ];
    });
  }, { quiet: true });

  onB('POST', '/assistant/chats/:id/undo', (c) => {
    const chat = theChat(c);
    // The whole database is swapped: no conversation may be in the middle of changing it.
    if (running.size) bad('The assistant is still working. Wait for it to finish, or stop it, and try again.', 409);
    if (!canUndo(chat)) bad('These changes can no longer be undone from here, because the books have changed since. Settings has the backup taken just before them.', 409);
    const change = chat.state.lastChange;
    // The backup is a copy of everything, conversations included: carry today's conversations across.
    const chats = all('SELECT * FROM assistant_chats');
    try { restoreBackup(change.backup); } catch (e) { bad(e.message); }
    refreshPayees(); relinkRules();
    tx(() => {
      run('DELETE FROM assistant_chats');
      for (const r of chats) if (get('SELECT 1 x FROM businesses WHERE id=?', r.business_id)) run('INSERT INTO assistant_chats (id, business_id, title, created_at, updated_at, messages, items, state) VALUES (?,?,?,?,?,?,?,?)', r.id, r.business_id, r.title, r.created_at, r.updated_at, r.messages, r.items, r.state);
    });
    const fresh = loadChat(c.bid, chat.id);
    fresh.state.lastChange = { ...change, undone: true };
    (fresh.state.notes ||= []).push('The user pressed Undo. Every change you made in your previous turn was reverted: the books are exactly as they were before it.');
    // Only the latest turn's changes were taken back: earlier turns keep theirs.
    const taken = fresh.items.filter((it) => it.t === 'changes').pop(); if (taken) taken.undone = true;
    addItem(fresh, { t: 'note', kind: 'info', text: 'Undone. The books are back to how they were before those changes.' });
    saveChat(fresh);
    logActivity(c.bid, 'settings', "Undid the assistant's last changes");
    return publicChat(fresh);
  });

  return { busy: () => running.size > 0 };
}
