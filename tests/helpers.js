// Starts a private copy of the app on a random port with an empty, temporary data
// folder, so tests never touch real books.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const ownerName = 'test-accountant';
const ownerPassword = randomBytes(24).toString('hex');

/** `data` reuses a folder left by an earlier server (stopped with `stop({ keep: true })`), to test restarts. */
export async function startServer({ env = {}, data: existingData } = {}) {
  const data = existingData || mkdtempSync(join(tmpdir(), 'nexgen-accounting-test-'));
  if (!existingData) {
    execFileSync(process.execPath, ['server/provision.js', '--data', data, 'accountant', ownerName], {
      cwd: ROOT, input: ownerPassword + '\n', stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  const port = 21000 + Math.floor(Math.random() * 20000);
  // An isolated server may only use provider endpoints and key files selected by the fixture.
  const isolatedEnv = { ...process.env };
  for (const key of Object.keys(isolatedEnv)) if (key.startsWith('NEXGEN_LOCAL_AI_') || key === 'NEXGEN_PROVIDER_MASTER_KEY_FILE') delete isolatedEnv[key];
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js', '--host', '127.0.0.1', '--port', String(port), '--data', data], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...isolatedEnv, NEXGEN_PUBLIC_ORIGIN: '', CUADRA_AI_KEY: '', CUADRA_AI_BASE_URL: 'http://127.0.0.1:9', ...env } });
  let log = '';
  child.stderr.on('data', (d) => { log += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${log}`)), 15000);
    child.stdout.on('data', (d) => { log += d; if (/running at/.test(String(d))) { clearTimeout(timer); resolve(); } });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited with ${code}: ${log}`)); });
  });
  const base = `http://localhost:${port}`;
  const stop = async ({ keep = false } = {}) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    if (!keep) rmSync(data, { recursive: true, force: true });
  };
  try {
    const owner = testSession(base);
    const login = await owner.login(ownerName, ownerPassword);
    assert.equal(login.status, 200, 'fixture accountant login');
    return { ...owner, base, port, data, stop, session: () => testSession(base), logs: () => log };
  } catch (error) {
    await stop();
    throw error;
  }
}

// Each client keeps its own session cookie, just like a separate browser profile.
export function testSession(base) {
  let cookie = '';
  const request = async (path, options = {}) => {
    const headers = new Headers(options.headers);
    if (cookie) headers.set('Cookie', cookie);
    const response = await fetch(`${base}/api${path}`, { ...options, headers });
    const issued = response.headers.get('set-cookie');
    if (issued) cookie = issued.split(';', 1)[0];
    return response;
  };
  const call = async (path, opts = {}) => {
    const res = await request(path, opts);
    const buf = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get('content-type') || '';
    let data = buf;
    if (type.includes('json')) data = JSON.parse(buf.toString('utf8'));
    else if (type.startsWith('text/')) data = buf.toString('utf8');
    return { status: res.status, data, headers: res.headers };
  };
  const send = (method) => (path, body) => call(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  /** POST to a route that answers with server-sent events. Resolves when the stream ends. */
  const stream = async (path, body, { signal, onEvent } = {}) => {
    const res = await request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), signal });
    if (!(res.headers.get('content-type') || '').includes('event-stream')) return { status: res.status, data: await res.json(), events: [] };
    const events = []; let buf = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, cut); buf = buf.slice(cut + 2);
        const event = block.match(/^event: (.*)$/m)?.[1]; const dataLine = block.match(/^data: (.*)$/m)?.[1];
        if (!event) continue;
        const e = { event, data: JSON.parse(dataLine) }; events.push(e); onEvent?.(e);
      }
    }
    const of = (name) => events.filter((e) => e.event === name).map((e) => e.data);
    return { status: res.status, events, of, chat: of('done')[0]?.chat, text: of('delta').map((d) => d.text).join('') };
  };
  return {
    call, request, stream, cookie: () => cookie,
    login: (username, password) => send('POST')('/auth/login', { username, password }),
    post: send('POST'), patch: send('PATCH'), put: send('PUT'),
    del: (path) => call(path, { method: 'DELETE' }),
    upload: (bid, name, content, account) => call(`/b/${bid}/documents?filename=${encodeURIComponent(name)}${account ? `&account=${account}` : ''}`, { method: 'POST', body: content }),
  };
}

/** Positioned text lines shaped like the output of server/pdftext.js. `>` marks an indented continuation line. */
export function fakePages(...pages) {
  return pages.map((lines, i) => {
    let y = 760;
    return { page: i + 1, lines: lines.map((raw) => { y -= 12; const indent = raw.startsWith('>'); const text = indent ? raw.slice(1) : raw; const x = indent ? 71 : 35; return { y, x, text, items: [{ x, text }] }; }) };
  });
}
