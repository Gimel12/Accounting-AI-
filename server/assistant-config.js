// The assistant's Claude API key and options. They live in their own file next to the
// database, never inside it: backups and "Download everything" must not carry the key.
// The key never leaves the server: the screen only ever learns whether one is saved.
import { readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = join(DATA_DIR, 'assistant.json');

export const MODELS = [
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', note: 'Most capable' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'About half the cost' },
];
export const DEFAULT_MODEL = MODELS[0].id;
export const EFFORTS = ['low', 'medium', 'high'];
export const DEFAULT_EFFORT = 'medium';

// Only for automated tests and unusual setups. The app deliberately ignores the ANTHROPIC_*
// variables other tools use: the books go to Anthropic only after a key is saved here on purpose.
const ENV_KEY = (process.env.CUADRA_AI_KEY || '').trim();
export const BASE_URL = (process.env.CUADRA_AI_BASE_URL || '').trim() || 'https://api.anthropic.com';
export const OFFICIAL_API = BASE_URL === 'https://api.anthropic.com';

const read = () => { try { const v = JSON.parse(readFileSync(FILE, 'utf8')); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
function write(v) {
  if (!Object.keys(v).length) { rmSync(FILE, { force: true }); return; }
  writeFileSync(FILE, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });
  chmodSync(FILE, 0o600); // the mode above only applies when the file is new
}

export const looksLikeKey = (s) => /^sk-ant-[A-Za-z0-9_-]{16,400}$/.test(s);

/** Everything the server needs to call Claude. `key` is empty when the assistant is off. */
export function assistantSettings() {
  const f = read();
  const saved = typeof f.apiKey === 'string' ? f.apiKey.trim() : '';
  return {
    key: saved || ENV_KEY,
    source: saved ? 'app' : ENV_KEY ? 'env' : null,
    model: MODELS.some((m) => m.id === f.model) ? f.model : DEFAULT_MODEL,
    effort: EFFORTS.includes(f.effort) ? f.effort : DEFAULT_EFFORT,
  };
}

/** What the screen may know: never the key itself. */
export function publicSettings() {
  const s = assistantSettings();
  return {
    configured: !!s.key,
    source: s.source,
    hint: s.key ? `…${s.key.slice(-4)}` : null,
    model: s.model,
    modelName: MODELS.find((m) => m.id === s.model).name,
    models: MODELS,
  };
}

export const saveKey = (key) => write({ ...read(), apiKey: key });
export function removeKey() { const f = read(); delete f.apiKey; write(f); }
export function saveModel(model) { write({ ...read(), model }); }
