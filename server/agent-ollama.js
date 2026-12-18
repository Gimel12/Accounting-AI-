// Optional second on-premises runtime. Read only operator-managed settings.
// Client input never chooses a network address or supplies a credential.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function ollamaConnection(directory) {
  let config;
  try { config=JSON.parse(readFileSync(join(directory,'ollama-connection.json'),'utf8')); }
  catch (e) { if (e.code==='ENOENT') return null; throw e; }
  const {baseUrl,maxTokens=32768,temperature=0.6,context=32768,model=''}=config;
  const url=new URL(baseUrl);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !/^\/(v1\/?)?$/.test(url.pathname) || !Number.isInteger(maxTokens) || maxTokens<64 || maxTokens>1048576 ||
      !Number.isInteger(context) || context<4096 || context>1048576 || !Number.isFinite(temperature) ||
      temperature<0 || temperature>2) throw new Error('Invalid Ollama service configuration.');
  return {base:url.origin,runtime:'ollama',temperature,maxTokens,context,preferredModel:model};
}

export function installedModels(result) {
  if (!Array.isArray(result?.models)) return null;
  return result.models.filter(m=>typeof m?.name==='string' && m.size>0 && !m.remote_host && !m.remote_model &&
    !/(?:-cloud|:cloud)$/i.test(m.name) && (!Array.isArray(m.capabilities) ||
      (m.capabilities.includes('tools') && m.capabilities.includes('completion')))).map(m=>({id:m.name}));
}

// Use Ollama's native context control so the workstation can keep the model
// on its GPU. Translate calls at this boundary and reuse the validated local
// tool loop. Never expose private thinking fields to callers.
export async function ollamaChat(config,payload,send) {
  const names=new Map();
  const messages=payload.messages.map(m=>{
    if (m.role==='tool') return {role:'tool',tool_name:names.get(m.tool_call_id),content:m.content};
    if (!m.tool_calls) return m;
    return {role:'assistant',content:m.content || '',tool_calls:m.tool_calls.map(({id,function:fn})=>{
      names.set(id,fn.name);
      return {function:{name:fn.name,arguments:JSON.parse(fn.arguments)}};
    })};
  });
  const result=await send({
    model:payload.model,messages,stream:payload.stream===true,think:false,
    options:{num_ctx:config.context,num_predict:config.maxTokens,temperature:config.temperature},
    ...(payload.tools?.length ? {tools:payload.tools} : {}),
  });
  const message=result?.message;
  if (!result?.done || result.done_reason!=='stop' || result.error || message?.role!=='assistant' ||
      (message.tool_calls!=null && !Array.isArray(message.tool_calls))) {
    throw Object.assign(new Error('The local reply was incomplete. Please try a shorter request.'),{status:502});
  }
  const calls=message.tool_calls?.map(({function:fn})=>({
    type:'function',function:{name:fn?.name,arguments:JSON.stringify(fn?.arguments)},
  }));
  return {choices:[{finish_reason:calls?.length?'tool_calls':'stop',
    message:{role:'assistant',content:message.content,tool_calls:calls}}],
    usage:{prompt_tokens:result.prompt_eval_count,completion_tokens:result.eval_count}};
}
