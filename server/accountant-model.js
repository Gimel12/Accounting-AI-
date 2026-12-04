import { assistantSettings, publicSettings } from './assistant-config.js';
import { ownLocalAssistant, setOwnLocalAssistant } from './auth.js';
import { providerSettings, validateSelection } from './ai-providers.js';

const localModels = () => providerSettings().providers.find(p => p.id === 'local')?.models || [];
function reject(status, message) { throw Object.assign(new Error(message), {status}); }

export function accountantPreferences(user) {
  const local = ownLocalAssistant(user);
  const { model, effort } = local || assistantSettings();
  return {provider:local ? 'local' : 'anthropic', model, effort, localModels:localModels()};
}

export function saveAccountantPreferences(user, body) {
  if (body.provider === 'anthropic') {
    if (Object.keys(body).some(k => k !== 'provider')) reject(400, 'Choose the Anthropic provider to use the practice Claude configuration.');
    setOwnLocalAssistant(user, null);
  } else if (body.provider === 'local') {
    if (Object.keys(body).some(k => !['provider','model','effort'].includes(k)) || typeof body.model !== 'string' ||
       (body.effort != null && typeof body.effort !== 'string')) reject(400, 'Choose a listed local model and supported reasoning level.');
    const selection = validateSelection(body);
    setOwnLocalAssistant(user, selection);
  } else reject(400, 'Choose Local or Anthropic.');
  return accountantPreferences(user);
}

export function publicAccountantModel(user) {
  const claude = publicSettings();
  const local = ownLocalAssistant(user);
  if (!local) return {...claude, provider:'anthropic', effort:assistantSettings().effort, claude};
  const available = localModels().find(m => m.id === local.model);
  return {
    configured: !!available && (!local.effort || available.efforts.includes(local.effort)),
    source:'local', hint:null, provider:'local', ...local, modelName:available?.label || local.model,
    models:claude.models, claude,
  };
}

export function accountantModel(user) {
  const local = ownLocalAssistant(user);
  if (!local) {
    const settings = assistantSettings();
    if (!settings.key) reject(409, 'The assistant is not set up yet. Choose a local model or add a Claude API key in Settings.');
    return {...settings, provider:'anthropic'};
  }
  const found = localModels().find(m => m.id === local.model);
  if (!found || (local.effort && !found.efforts.includes(local.effort))) {
    reject(409, 'Your selected local model or reasoning level is unavailable. Refresh the local model list in Settings.');
  }
  return {provider:'local', ...local};
}
