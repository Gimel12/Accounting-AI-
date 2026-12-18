// Translate the accountant chat's stored Messages history for the local OpenAI-compatible runtime.
// The main assistant loop is the only place that validates, approves and executes accounting actions.
import { randomUUID } from 'node:crypto';
import { runLocalAccountantModel } from './ai-providers.js';

function textBlocks(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
}

// Some local templates place private thinking markup inside the content string.
function visibleText(text) {
  if (typeof text !== 'string') return '';
  const stripped = text.replace(/<think(?:\s[^>]*)?>[\s\S]*?(?:<\/think\s*>|$)/gi, '');
  const ends = [...stripped.matchAll(/<\/think\s*>/ig)];
  return (ends.length ? stripped.slice(ends.at(-1).index + ends.at(-1)[0].length) : stripped).trim();
}

function historyForLocal(system, messages) {
  const history = [{ role: 'system', content: textBlocks(system) }];
  for (const m of messages) {
    const blocks = Array.isArray(m.content) ? m.content : [];
    if (m.role === 'assistant') {
      const content = visibleText(textBlocks(m.content));
      const calls = blocks.filter(b => b.type === 'tool_use').map(b => ({
        id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input) },
      }));
      if (content || calls.length) history.push({ role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (m.role === 'user') {
      // User turns may start with tool results and then continue with ordinary text after a confirmation.
      for (const block of blocks.filter(b => b.type === 'tool_result')) {
        history.push({ role: 'tool', tool_call_id: block.tool_use_id,
          content: (block.is_error ? 'Tool error: ' : '') + textBlocks(block.content) });
      }
      const content = textBlocks(m.content);
      if (content) history.push({ role: 'user', content });
    }
  }
  return history;
}

function invalidReply() {
  return Object.assign(new Error('The local model returned an invalid tool response. Try again.'), { status: 502 });
}

export async function askLocalAccountant({ provider = 'local', model, effort, system, tools, messages, signal, emit }, send = runLocalAccountantModel) {
  const catalog = tools.map(({name, description, input_schema}) => ({
    type: 'function', function: { name, description, parameters: input_schema },
  }));
  const allowedNames = new Set(tools.map(t => t.name));
  const result = await send({ provider, model, effort, messages: historyForLocal(system, messages), tools: catalog, signal });
  signal?.throwIfAborted();
  const choice = result?.choices?.[0];
  if (!choice?.message || !['stop','tool_calls','length','content_filter'].includes(choice.finish_reason)) throw invalidReply();
  const u = result.usage || {};
  const usage = { input_tokens: Number(u.prompt_tokens) || 0, output_tokens: Number(u.completion_tokens) || 0 };
  const damaged = new Map();
  if (choice.finish_reason === 'content_filter' || choice.message.refusal) return { content: [], stop_reason: 'refusal', usage, damaged };
  const content = [];
  const text = visibleText(choice.message.content);
  const calls = choice.message.tool_calls ?? [];
  if (!Array.isArray(calls)) throw invalidReply();
  // Cut-off tool calls cannot be executed, even when a prefix happens to be valid JSON.
  if (choice.finish_reason === 'length' && calls.length) return { content, stop_reason: 'max_tokens', usage, damaged };
  if (text) content.push({type:'text', text});
  for (const call of calls) {
    if (call?.type !== 'function' || !allowedNames.has(call.function?.name)) throw invalidReply();
    // Locally issued IDs prevent duplicate or missing provider identifiers from joining the wrong tool result.
    const id = 'call_' + randomUUID().replaceAll('-', '');
    const raw = call.function.arguments;
    let input = {};
    try {
      if (typeof raw !== 'string') throw invalidReply();
      const value = JSON.parse(raw);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidReply();
      input = value;
    } catch { damaged.set(id, typeof raw === 'string' ? raw.slice(0, 1000) : 'Invalid tool arguments'); }
    content.push({ type: 'tool_use', id, name: call.function.name, input });
  }
  if (text) emit?.('delta', {text});
  return { content, stop_reason: choice.finish_reason === 'length' ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn', usage, damaged };
}
