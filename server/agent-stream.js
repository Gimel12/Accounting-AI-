// The provider HTTP boundary sanitizes parser errors. Never include upstream
// data in errors, logs or callbacks. Only validated answer deltas reach emit.
function invalid() { throw new Error('Incomplete model stream.'); }
function string(value) { if (typeof value !== 'string') invalid(); return value; }

// SSE events are separated by a blank line. Ollama sends one JSON object per
// line. A network chunk can end inside a code point, CRLF or JSON string.
async function* frames(body, ndjson, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal:true});
  const cancel = () => { reader.cancel().catch(() => {}); };
  let pending = '', data = [], bytes = 0;
  signal.addEventListener('abort', cancel, {once:true});
  try {
    for (;;) {
      signal.throwIfAborted();
      const {done, value} = await reader.read();
      signal.throwIfAborted();
      bytes += value?.byteLength || 0;
      if (bytes > 32 * 1024 * 1024) invalid();
      const lines = (pending + decoder.decode(value, {stream:!done})).split(/\r?\n/);
      if (done) lines.push('');
      else pending = lines.pop();
      for (const line of lines) {
        signal.throwIfAborted();
        if (ndjson) {
          if (line.trim()) yield JSON.parse(line);
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        } else if (!line && data.length) {
          const frame = data.join('\n').trim();
          data = [];
          if (frame === '[DONE]') return;
          if (frame) yield JSON.parse(frame);
        }
      }
      if (done) return;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

// Hold only a possible key prefix at a fragment boundary. A model echo split
// between deltas must fail before any part of the credential is published.
function protectedText(key, emit) {
  let held = '';
  return (value, final = false) => {
    const text = held + string(value);
    let cut = text.length;
    if (key) {
      if (text.includes(key)) invalid();
      if (!final) {
        for (let i = Math.max(0, text.length - key.length + 1); i < text.length; i++) {
          if (text[i] === key[0] && key.startsWith(text.slice(i))) { cut = i; break; }
        }
      }
    }
    held = text.slice(cut);
    if (cut) emit(text.slice(0, cut));
  };
}

// Some local templates put reasoning inside message.content. Withhold split
// tags (including their attributes) and private text until the closing tag.
// Native reasoning/thinking fields never enter this function.
function localText(emit) {
  let pending = '', depth = 0, content = '';
  return {
    add(chunk) {
      if (chunk == null) return;
      pending += string(chunk);
      let visible = '';
      while (pending) {
        const index = pending.indexOf('<');
        if (index !== 0) {
          const count = index < 0 ? pending.length : index;
          if (!depth) visible += pending.slice(0, count);
          pending = pending.slice(count);
          continue;
        }
        const tag = /^<(\/?)think(?:ing)?(?:\s[^>]*)?>/i.exec(pending);
        if (tag) {
          if (tag[1]) {
            if (!depth) { content = ''; visible = ''; }
            else depth--;
          } else depth++;
          pending = pending.slice(tag[0].length);
          continue;
        }
        if ((pending.length <= 10 && ['<thinking','</thinking'].some(t => t.startsWith(pending.toLowerCase()))) ||
            /^<\/?think(?:ing)?\s[^>]*$/i.test(pending)) {
          if (pending.length > 4096) invalid();
          break;
        }
        if (!depth) visible += '<';
        pending = pending.slice(1);
      }
      if (visible) { content += visible; emit(visible); }
    },
    finish() {
      if (!depth && pending) { content += pending; emit(pending); }
      return content;
    },
  };
}

async function responses(events, emit) {
  const items = new Map();
  for await (const event of events) {
    switch (event.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        emit(event.delta);
        break;
      case 'response.output_item.done':
        items.set(event.output_index, event.item);
        break;
      case 'response.completed': {
        // The completed response carries citations, calls and any encrypted
        // reasoning needed for a stateless continuation. Some compatible hosts
        // send the completed output items separately from the usage summary.
        const response = event.response;
        if (!response.output && items.size) {
          response.output = Array.from({length:items.size}, (_,i) => items.get(i));
        }
        return response;
      }
      case 'error':
      case 'response.failed':
      case 'response.incomplete': invalid();
    }
  }
  invalid();
}

async function messages(events, emit) {
  let answer, block, input = '';
  for await (const event of events) {
    const {type, index, delta} = event;
    if (type === 'error') invalid();
    if (type === 'message_start') {
      if (answer || !Array.isArray(event.message?.content) || event.message.content.length) invalid();
      answer = event.message;
    } else if (type === 'content_block_start') {
      if (!answer || block || index !== answer.content.length) invalid();
      block = event.content_block;
      answer.content.push(block);
      if (block.type === 'text' && block.text) emit(block.text);
    } else if (type === 'content_block_delta') {
      if (!block || index !== answer.content.length - 1) invalid();
      if (delta.type === 'text_delta' && block.type === 'text') {
        block.text = (block.text || '') + string(delta.text);
        emit(delta.text);
      } else if (delta.type === 'citations_delta' && block.type === 'text') {
        (block.citations ??= []).push(delta.citation);
      } else if (delta.type === 'input_json_delta' && ['tool_use','server_tool_use'].includes(block.type)) {
        input += string(delta.partial_json);
      } else if (delta.type === 'thinking_delta' && block.type === 'thinking') {
        block.thinking = (block.thinking || '') + string(delta.thinking);
      } else if (delta.type === 'signature_delta' && block.type === 'thinking') {
        block.signature = string(delta.signature);
      } else invalid();
    } else if (type === 'content_block_stop') {
      if (!block || index !== answer.content.length - 1) invalid();
      if (input) block.input = JSON.parse(input);
      input = '';
      block = null;
    } else if (type === 'message_delta') {
      if (!answer || block) invalid();
      answer.stop_reason = delta.stop_reason;
      answer.usage = {...answer.usage, ...event.usage};
    } else if (type === 'message_stop') {
      if (!answer || block || !answer.stop_reason) invalid();
      return answer;
    }
  }
  invalid();
}

async function chatCompletions(events, emit) {
  const text = localText(emit), calls = [];
  let finish, usage;
  for await (const event of events) {
    if (event.error || !Array.isArray(event.choices)) invalid();
    if (event.usage) usage = event.usage;
    for (const choice of event.choices) {
      if (choice.index != null && choice.index !== 0) continue;
      if (finish) invalid();
      const delta = choice.delta ?? {};
      if (delta.refusal || (delta.role && delta.role !== 'assistant') ||
          (delta.tool_calls != null && !Array.isArray(delta.tool_calls))) invalid();
      text.add(delta.content);
      for (const part of delta.tool_calls ?? []) {
        const index = part.index ?? 0;
        if (!Number.isSafeInteger(index) || index < 0 || index > calls.length ||
            (part.type && part.type !== 'function')) invalid();
        const call = calls[index] ??= {type:'function', function:{name:'', arguments:''}};
        if (part.function?.name != null) call.function.name += string(part.function.name);
        if (part.function?.arguments != null) call.function.arguments += string(part.function.arguments);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
  }
  if (!finish || (finish === 'tool_calls' && !calls.length)) invalid();
  return { choices:[{finish_reason:finish, message:{role:'assistant', content:text.finish(), tool_calls:calls}}], usage };
}

async function ollama(events, emit) {
  const text = localText(emit), calls = [];
  for await (const event of events) {
    const m = event.message;
    if (event.error || (m && m.role !== 'assistant') || (m?.tool_calls != null && !Array.isArray(m.tool_calls))) invalid();
    text.add(m?.content);
    for (const call of m?.tool_calls || []) calls.push(call);
    if (event.done === true) {
      return {...event,message:{role:'assistant',content:text.finish(),tool_calls:calls}};
    }
  }
  invalid();
}

export async function readAgentStream(provider, body, key, signal, onDelta) {
  const emit = protectedText(key, onDelta);
  const events = frames(body, provider === 'ollama', signal);
  const decode = provider === 'ollama' ? ollama : ['local', 'vllm'].includes(provider) ? chatCompletions :
    provider === 'anthropic' ? messages : responses;
  const result = await decode(events, emit);
  signal.throwIfAborted();
  emit('', true);
  return result;
}
