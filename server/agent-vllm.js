// An optional operator-managed vLLM server, separate from the original local
// runtime. The web app cannot pick the endpoint or read its paired credential.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ipaddr from 'ipaddr.js';

export function vllmConnection(directory) {
  let config;
  try { config = JSON.parse(readFileSync(join(directory, 'vllm-connection.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw new Error('Invalid vLLM Remote configuration.'); }
  try {
    const { baseUrl, maxTokens = 8192, temperature = 0.6, model = '', qwenThinkingOff = false } = config;
    const url = new URL(baseUrl);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const internal = host === 'localhost' || (ipaddr.isValid(host) &&
      ['private', 'loopback', 'uniqueLocal', 'carrierGradeNat'].includes(ipaddr.process(host).range()));
    if (!(url.protocol === 'https:' || (url.protocol === 'http:' && internal)) ||
        url.username || url.password || url.search || url.hash || !/^\/(v1\/?)?$/.test(url.pathname) ||
        !Number.isInteger(maxTokens) || maxTokens < 64 || maxTokens > 1048576 ||
        !Number.isFinite(temperature) || temperature < 0 || temperature > 2 ||
        typeof model !== 'string' || typeof qwenThinkingOff !== 'boolean') throw new Error();
    return { base: url.origin + '/v1', runtime: 'vllm', temperature, maxTokens, preferredModel: model, qwenThinkingOff };
  } catch { throw new Error('Invalid vLLM Remote configuration.'); }
}

export function vllmPayload(config, payload, model) {
  const body = { ...payload };
  if (model?.context) body.max_tokens = Math.min(body.max_tokens, Math.floor(model.context / 2));
  if (config.qwenThinkingOff && !body.reasoning_effort && /(^|\/)qwen4[-.]/i.test(body.model)) {
    body.chat_template_kwargs = { reasoning_effort: 'off' };
  }
  return body;
}
