import { assistantSettings, publicSettings } from './assistant-config.js';
import { ownLocalAssistant, setOwnLocalAssistant } from './auth.js';
import { providerSettings, validateSelection } from './ai-providers.js';

function reject(status, message) { throw Object.assign(new Error(message), {status}); }
function catalog(provider, providers = providerSettings().providers) {
  const host = providers.find(p => p.id === provider);
  if (!host) return null;
  return { models:host.offline || host.empty ? [] : host.models, offline:!!host.offline, empty:!!host.empty };
}
function availableModel(choice) {
  return catalog(choice.provider)?.models.find(m => m.id === choice.model && (!choice.effort || m.efforts.includes(choice.effort)));
}

export function accountantPreferences(user) {
  const local = ownLocalAssistant(user);
  const { model, effort } = local || assistantSettings();
  const { providers } = providerSettings();
  const vllm = catalog('vllm', providers);
  return {provider:local?.provider || 'anthropic', model, effort, localModels:catalog('local', providers)?.models || [], ...(vllm && {vllm})};
}

export function saveAccountantPreferences(user, body) {
  if (body?.provider === 'anthropic') {
    if (Object.keys(body).some(k => k !== 'provider')) reject(400, 'Choose the Anthropic provider to use the practice Claude configuration.');
    setOwnLocalAssistant(user, null);
  } else if (body?.provider === 'local' || body?.provider === 'vllm') {
    if (Object.keys(body).some(k => !['provider','model','effort'].includes(k)) || typeof body.model !== 'string' ||
       (body.effort != null && typeof body.effort !== 'string')) reject(400, 'Choose a listed model and supported reasoning level.');
    const selection = validateSelection(body);
    if (!availableModel(selection)) reject(400, 'Refresh the model list and choose an available model.');
    setOwnLocalAssistant(user, selection);
  } else reject(400, 'Choose a listed assistant provider.');
  return accountantPreferences(user);
}

export function publicAccountantModel(user) {
  const claude = publicSettings();
  const local = ownLocalAssistant(user);
  if (!local) return {...claude, provider:'anthropic', effort:assistantSettings().effort, claude};
  const available = availableModel(local);
  return {
    configured: !!available, source:local.provider, hint:null, ...local, modelName:available?.label || local.model,
    models:claude.models, claude,
  };
}

export function accountantModel(user) {
  const local = ownLocalAssistant(user);
  if (!local) {
    const settings = assistantSettings();
    if (!settings.key) reject(409, 'The assistant is not set up yet. Choose a model or add a Claude API key in Settings.');
    return {...settings, provider:'anthropic'};
  }
  if (!availableModel(local)) {
    const label = local.provider === 'vllm' ? 'vLLM Remote' : 'local';
    reject(409, 'Your selected ' + label + ' model or reasoning level is unavailable. Refresh the model list in My assistant.');
  }
  return local;
}
