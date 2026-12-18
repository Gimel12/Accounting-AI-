// One model step. Only pass history assembled by the server. The returned messages
// include provider-private continuation blocks and must stay out of API responses.
// Append one { role:'tool', id, content: string } per call before the next step.
function fail(message = 'The model returned an invalid reply. Please try again.', status = 502) {
  throw Object.assign(new Error(message), { status });
}

const tokens = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const invalidCall = () => fail('The model returned an invalid tool request. Please try again.');

function validateCalls(calls, tools) {
  const ids = new Set();
  for (const { id, name, input } of calls) {
    if (typeof id !== 'string' || !id || ids.has(id) || !tools.some(t => t.name === name) ||
        !input || typeof input !== 'object' || Array.isArray(input)) invalidCall();
    ids.add(id);
  }
}

// Only construct links from provider citations. Never expose search snippets,
// model reasoning or raw result blocks in the user-visible source list.
function cite(sources, citation) {
  const raw = citation?.url;
  if (typeof raw !== 'string' || raw.length > 4096 || !URL.canParse(raw)) return '';
  const link = new URL(raw);
  if (link.protocol !== 'https:' || link.username || link.password) return '';
  const url = link.href.replace(/[()|]/g, c => '%' + c.charCodeAt(0).toString(16));
  const title = typeof citation.title === 'string' && citation.title.trim() ? citation.title.trim().slice(0, 256) : link.hostname;
  if (!sources.some(source => source.url === url)) sources.push({ url, title });
  return '[' + link.hostname + '](' + url + ')';
}

function annotatedText(part, sources) {
  if (typeof part.text !== 'string' || !Array.isArray(part.annotations ?? [])) fail();
  const chars = Array.from(part.text); // API offsets count code points, not UTF-16 code units.
  let answer = '', offset = 0;
  for (const a of part.annotations || []) {
    if (a?.type !== 'url_citation') continue;
    const link = cite(sources, a);
    if (!link) continue;
    const start = a.start_index, end = a.end_index;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < offset || end < start || end > chars.length) continue;
    const span = chars.slice(start, end).join('');
    // Normalize OpenAI and Grok citation markers without erasing cited prose.
    const marker = /^\s*(?:\(?\[.+?\]\(https?:\/\/.+?\)\)?|\[\d+\]|\uE200cite[^\uE201]*\uE201)\s*$/u.test(span);
    answer += chars.slice(offset, marker ? start : end).join('') + ' ' + link;
    offset = end;
  }
  return answer + chars.slice(offset).join('');
}

async function responsesStep({ provider, model, effort, system, messages, tools, web, send }) {
  const input = messages.map(m => m.role === 'tool' ? { type: 'function_call_output', call_id: m.id, output: m.content } : m);
  const catalog = tools.map(({ name, description, input_schema }) => ({
    type: 'function', name, description, parameters: input_schema, strict: false,
  }));
  if (web) catalog.push({ type: 'web_search' });
  const response = await send('/responses', {
    model, store: false, max_output_tokens: 12000,
    // Explicit for OpenAI versions predating automatic stateless reasoning.
    ...(provider === 'openai' ? { include: ['reasoning.encrypted_content'] } : {}),
    input: system ? [{ role: 'system', content: system }, ...input] : input,
    ...(effort ? { reasoning: { effort } } : {}),
    ...(catalog.length ? { tools: catalog } : {}),
    ...(web && !tools.length ? { tool_choice: 'required' } : {}),
    ...(web && provider === 'openai' ? { max_tool_calls: 4 } : {}),
  });
  if (!Array.isArray(response?.output) || response.error || response.incomplete_details ||
      (response.status && response.status !== 'completed')) fail();
  const calls = [], sources = [], text = [];
  let searches = 0;
  for (const item of response.output) {
    if (!item || (item.status && item.status !== 'completed')) fail();
    if (item.type === 'function_call') {
      let input;
      try { input = JSON.parse(item.arguments); } catch { invalidCall(); }
      calls.push({ id: item.call_id, name: item.name, input });
    } else if (item.type === 'message') {
      if (!Array.isArray(item.content)) fail();
      for (const part of item.content) {
        if (!part) fail();
        if (part.type === 'output_text') text.push(annotatedText(part, sources));
        else if (part.type === 'refusal' && typeof part.refusal === 'string') text.push(part.refusal);
      }
    } else if (item.type === 'web_search_call') searches++;
  }
  const usage = { inputTokens: tokens(response.usage?.input_tokens), outputTokens: tokens(response.usage?.output_tokens),
    searches: searches || tokens(response.usage?.num_server_side_tools_used) };
  // With store:false the next request needs every output item, including encrypted reasoning.
  return { text: text.join('\n').trim(), calls, sources, usage, messages: [...input, ...response.output], paused: false };
}

function messagesHistory(messages) {
  const history = [];
  let results;
  for (const m of messages) {
    if (m.role !== 'tool') {
      history.push(m);
      results = null;
    } else {
      // Anthropic requires all parallel results in one immediately following user turn.
      if (!results) {
        results = [];
        history.push({ role: 'user', content: results });
      }
      results.push({ type: 'tool_result', tool_use_id: m.id, content: m.content });
    }
  }
  return history;
}

async function localStep({ model, effort, system, tools, signal, local, send }, messages) {
  // Reuse the accountant's OpenAI-compatible adapter, including its private
  // reasoning filter and local tool ID generation. It also imports ai-providers.
  const { askLocalAccountant } = await import('./assistant-local.js');
  return askLocalAccountant({ model, effort, system, tools, signal, messages }, args =>
    send('/chat/completions', {
      model, messages: args.messages, max_tokens: local.maxTokens, temperature: local.temperature,
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(args.tools.length ? { tools: args.tools, tool_choice: 'auto' } : {}),
    }));
}

async function messagesStep(options) {
  const { provider, model, effort, system, details, tools, web, send } = options;
  const messages = messagesHistory(options.messages);
  const catalog = tools.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  // Direct searches only. Do not grant code execution for dynamic filtering.
  if (web) catalog.push({ type: 'web_search_20250305', name: 'web_search', max_uses: 4 });
  const answer = provider === 'local' ? await localStep(options, messages) : await send('/messages', {
    model, messages, max_tokens: Math.min(12000, details.maxOutputTokens || 12000),
    ...(system ? { system } : {}),
    ...(details.adaptive ? { thinking: { type: 'adaptive' } } : {}),
    ...(effort ? { output_config: { effort } } : {}),
    ...(catalog.length ? { tools: catalog } : {}),
  });
  if (!Array.isArray(answer?.content) || answer.damaged?.size ||
      !['end_turn', 'tool_use', 'pause_turn', 'stop_sequence'].includes(answer.stop_reason)) fail();
  const calls = [], sources = [];
  let text = '';
  for (const block of answer.content) {
    if (!block) fail();
    if (block.type === 'text') {
      if (typeof block.text !== 'string' || !Array.isArray(block.citations ?? [])) fail();
      text += block.text;
      for (const citation of block.citations || []) {
        if (citation?.type !== 'web_search_result_location') continue;
        const link = cite(sources, citation);
        if (link) text += ' ' + link;
      }
    } else if (block.type === 'tool_use') {
      calls.push({ id: block.id, name: block.name, input: block.input });
    }
  }
  if ((answer.stop_reason === 'tool_use') !== (calls.length > 0)) invalidCall();
  const u = answer.usage;
  const usage = {
    inputTokens: tokens(u?.input_tokens) + tokens(u?.cache_creation_input_tokens) + tokens(u?.cache_read_input_tokens),
    outputTokens: tokens(u?.output_tokens), searches: tokens(u?.server_tool_use?.web_search_requests),
  };
  return { text: text.trim(), calls, sources, usage, paused: answer.stop_reason === 'pause_turn',
    messages: [...messages, { role: 'assistant', content: answer.content }] };
}

export async function agentStep({ provider, model, effort, system, messages, tools = [], web = false,
  signal, request, onDelta, details = {}, local = {} }) {
  if (!['local', 'anthropic', 'openai', 'xai'].includes(provider)) fail('Choose a supported agent model.', 400);
  if (provider === 'local' && web) fail('This model does not provide hosted web search.', 400);
  if (!Array.isArray(messages) || !messages.length) fail('Provide a conversation for the agent.', 400);
  const send = async (path, payload) => {
    signal?.throwIfAborted();
    // The provider service owns key access, timeouts and HTTP error sanitization.
    if (onDelta) payload.stream = true;
    const result = await request(path, payload, signal, onDelta);
    signal?.throwIfAborted();
    return result;
  };
  const step = ['openai', 'xai'].includes(provider) ? responsesStep : messagesStep;
  const result = await step({ provider, model, effort, system, messages, tools, web, signal, send, details, local });
  validateCalls(result.calls, tools);
  if (!result.text && !result.paused && !result.calls.length) fail('The model returned no reply. Try another model.');
  if (web && !tools.length && !result.paused && !result.sources.length) {
    fail('The search returned no verifiable sources. Try another query.');
  }
  return result;
}
