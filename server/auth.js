// Identity and sessions live outside the books, so an accounting restore cannot roll back access.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { chmodSync, closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compare as compareBcrypt } from 'bcryptjs';
import { createClientAiAccess } from './client-ai-access.js';
import { DATA_DIR, all, get } from './db.js';

export const PUBLIC_ORIGIN = process.env.NEXGEN_PUBLIC_ORIGIN ? new URL(process.env.NEXGEN_PUBLIC_ORIGIN).origin : null;
if (PUBLIC_ORIGIN && !PUBLIC_ORIGIN.startsWith('https://')) throw new Error('NEXGEN_PUBLIC_ORIGIN must use HTTPS.');
const COOKIE = PUBLIC_ORIGIN ? '__Host-nexgen_session' : 'nexgen_session';
const SESSION_AGE = 12 * 60 * 60;
const WINDOW = 15 * 60;
const derive = promisify(scrypt);
const COST = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const now = () => Math.floor(Date.now() / 1000);
const digest = (v) => createHash('sha256').update(v).digest('hex');
function refuse(status, message) { throw Object.assign(new Error(message), { status }); }

const path = join(DATA_DIR, 'access.sqlite');
closeSync(openSync(path, 'a', 0o600));
chmodSync(path, 0o600);
const access = new DatabaseSync(path);
access.exec(readFileSync(new URL('./access.sql', import.meta.url), 'utf8'));
const BOOKKEEPING_PERMISSIONS = [
  'upload_documents', 'delete_documents', 'edit_transactions', 'manage_categories',
  'manage_rules', 'manage_payees', 'manage_accounts', 'manage_journal',
];
export const PERMISSIONS = [...BOOKKEEPING_PERMISSIONS, 'organize_documents', 'upload_files', 'use_agents', 'use_grok', 'use_hermes'];

// Only a grant with every previous privilege represented full access. Apply once so
// an accountant can subsequently remove either new privilege without it coming back.
atomic(() => {
  const migration = 'folder-permissions-v1';
  if (access.prepare('SELECT name FROM access_migrations WHERE name=?').get(migration)) return;
  const update = access.prepare('UPDATE grants SET permissions=? WHERE user_id=? AND tenant_key=?');
  for (const grant of access.prepare('SELECT user_id,tenant_key,permissions FROM grants').all()) {
    const permissions = JSON.parse(grant.permissions);
    if (BOOKKEEPING_PERMISSIONS.every(p => permissions.includes(p))) {
      const expanded = [...new Set([...permissions, 'organize_documents', 'upload_files'])];
      update.run(JSON.stringify(expanded), grant.user_id, grant.tenant_key);
    }
  }
  access.prepare('INSERT INTO access_migrations(name) VALUES(?)').run(migration);
});
// Existing accounts already have permanent credentials.
atomic(() => {
  if (!access.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'must_change_password')) {
    access.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
  }
  // Existing personal selections always referred to the original local server.
  if (!access.prepare('PRAGMA table_info(accountant_ai_preferences)').all().some(c => c.name === 'provider')) {
    access.exec("ALTER TABLE accountant_ai_preferences ADD COLUMN provider TEXT NOT NULL DEFAULT 'local' CHECK(provider IN ('local','vllm'))");
  }
});
const usersById = (id) => access.prepare('SELECT * FROM users WHERE id=?').get(id);
const usersByName = (name) => access.prepare('SELECT * FROM users WHERE username=?').get(name);
function atomic(fn) {
  access.exec('BEGIN IMMEDIATE');
  try { const result = fn(); access.exec('COMMIT'); return result; }
  catch (e) { access.exec('ROLLBACK'); throw e; }
}
function usernameOf(value) {
  if (typeof value !== 'string' || !/^[a-z0-9._+@-]{2,100}$/i.test(value.trim())) refuse(400, 'Enter a username using 2–100 letters, numbers, periods, hyphens, underscores, + or @.');
  return value.trim();
}
function checkNewPassword(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 256) refuse(400, 'Use a password with 12–256 characters.');
}
async function hashPassword(value) {
  const salt = randomBytes(16);
  const key = await derive(value, salt, 32, COST);
  return ['scrypt1', salt.toString('hex'), key.toString('hex')].join(':');
}
const dummy = 'scrypt1:' + '00'.repeat(16) + ':' + '00'.repeat(32);
async function matches(value, record) {
  if (record.startsWith('$2')) return compareBcrypt(value, record);
  const [version, salt, key] = record.split(':');
  if (version !== 'scrypt1') return false;
  const derived = await derive(value, Buffer.from(salt, 'hex'), 32, COST);
  const saved = Buffer.from(key, 'hex');
  return saved.length === derived.length && timingSafeEqual(derived, saved);
}
function checkedGrants(list) {
  if (!Array.isArray(list) || list.length > 1000) refuse(400, 'Choose the businesses and permissions for this user.');
  const seen = new Set();
  return list.map((g) => {
    if (!g || !Number.isSafeInteger(g.business_id) || seen.has(g.business_id)) refuse(400, 'Choose each business only once.');
    const business = get('SELECT id,tenant_key FROM businesses WHERE id=?', g.business_id);
    if (!business) refuse(400, 'One of the selected businesses no longer exists.');
    if (!Array.isArray(g.permissions) || g.permissions.some((p) => !PERMISSIONS.includes(p))) refuse(400, 'Choose valid client permissions.');
    seen.add(business.id);
    return { business_id: business.id, tenant_key: business.tenant_key, permissions: [...new Set(g.permissions)] };
  });
}
function setGrants(id, list) {
  access.prepare('DELETE FROM grants WHERE user_id=?').run(id);
  const insert = access.prepare('INSERT INTO grants(user_id,business_id,tenant_key,permissions) VALUES(?,?,?,?)');
  for (const g of list) insert.run(id, g.business_id, g.tenant_key, JSON.stringify(g.permissions));
}
function currentTenantKey(userId, businessId) {
  const row = usersById(userId);
  if (!row || row.role !== 'client' || !row.active || row.must_change_password || !row.password_hash) return null;
  const key = get('SELECT tenant_key FROM businesses WHERE id=?', businessId)?.tenant_key;
  if (!key) return null;
  return access.prepare('SELECT tenant_key FROM grants WHERE user_id=? AND business_id=? AND tenant_key=?').get(userId, businessId, key)?.tenant_key ?? null;
}
const clientAi = createClientAiAccess(access, atomic, currentTenantKey);
export const clientAiStatus = clientAi.status;
export const reserveClientAi = clientAi.reserve;
export const finishClientAi = clientAi.finish;
export const releaseClientAi = clientAi.release;
export const getClientChatStore = () => access;

function clientAccount(id) {
  const row = usersById(Number(id) || 0);
  if (!row) refuse(404, 'User not found.');
  if (row.role !== 'client') refuse(403, 'Select a client account.');
  return row;
}
export const requireClientAccount = id => publicUser(clientAccount(id));

function publicUser(row, session = false) {
  const info = {id: row.id, username: row.username, role: row.role, active: !!row.active,
    mustChangePassword: !!row.must_change_password, hasPassword: !!row.password_hash};
  if (session && info.mustChangePassword) return {...info, grants:[], ai:null};
  const grants = access.prepare('SELECT business_id,tenant_key,permissions FROM grants WHERE user_id=? ORDER BY business_id').all(row.id)
    .filter(g => get('SELECT 1 AS found FROM businesses WHERE id=? AND tenant_key=?', g.business_id, g.tenant_key))
    .map(g => ({business_id:g.business_id, permissions:JSON.parse(g.permissions)}));
  let ai = row.role === 'client' ? clientAi.status(row.id) : null;
  if (session && ai && grants.length && grants.every(g=>g.permissions.includes('use_agents'))) {
    ai = {remaining:ai.remaining,resetAt:ai.resetAt};
  }
  return {...info, grants, ai};
}
function tokenHash(req) {
  const pair = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(COOKIE + '='));
  const token = pair?.slice(COOKIE.length + 1) || '';
  return /^[A-Za-z0-9_-]{43}$/.test(token) ? digest(token) : '';
}
export function principal(req) {
  const hash = tokenHash(req);
  if (!hash) return null;
  const row = access.prepare('SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires>? AND u.active=1').get(hash, now());
  return row ? publicUser(row, true) : null;
}
function setCookie(res, value, seconds) {
  res.setHeader('Set-Cookie', COOKIE + '=' + value + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + seconds + (PUBLIC_ORIGIN ? '; Secure' : ''));
}
function issueSession(c, id) {
  const token = randomBytes(32).toString('base64url');
  access.prepare('DELETE FROM sessions WHERE expires<=? OR token_hash=?').run(now(), tokenHash(c.req));
  access.prepare('INSERT INTO sessions(token_hash,user_id,expires) VALUES(?,?,?)').run(digest(token), id, now() + SESSION_AGE);
  setCookie(c.res, token, SESSION_AGE);
}
// Reserve before hashing so parallel guesses count as well.
function reserveAttempt(name, req) {
  const time = now();
  const peer = req.socket.remoteAddress || 'local';
  const forwarded = req.headers['cf-connecting-ip'];
  // Enable only for a loopback-only origin exclusively reached through the Cloudflare tunnel.
  const trustCloudflare = process.env.NEXGEN_TRUST_CLOUDFLARE_IP === '1' && PUBLIC_ORIGIN
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer);
  const address = trustCloudflare && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer;
  const keys = ['u:' + digest(name.toLowerCase()), 'p:' + digest(address)];
  atomic(() => {
    access.prepare('DELETE FROM login_attempts WHERE until<=?').run(time);
    for (const [i, key] of keys.entries()) {
      const count = access.prepare('SELECT count FROM login_attempts WHERE key=?').get(key)?.count || 0;
      if (count >= [8,40][i]) refuse(429, 'Too many sign-in attempts. Try again in 15 minutes.');
      access.prepare('INSERT INTO login_attempts(key,until,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET count=count+1').run(key, time + WINDOW);
    }
  });
  return keys;
}
function releaseSuccessfulAttempt([userKey, peerKey]) {
  access.prepare('DELETE FROM login_attempts WHERE key=?').run(userKey);
  access.prepare('UPDATE login_attempts SET count=MAX(0,count-1) WHERE key=?').run(peerKey);
}
let busy = 0;
async function checkCredential(username, password, req) {
  if (busy >= 4) refuse(429, 'Sign-in is busy. Try again in a moment.');
  if (typeof password !== 'string' || !password.length || password.length > 256) refuse(401, 'Incorrect username or password.');
  const name = typeof username === 'string' && username.trim().length <= 100 ? username.trim() : '';
  const keys = reserveAttempt(name, req);
  busy++;
  try {
    const row = usersByName(name);
    const ok = await matches(password, row?.password_hash || dummy);
    // A reset or disable may finish during the asynchronous password check.
    const current = row && usersById(row.id);
    if (!ok || !current?.active || !current.password_hash || current.password_hash !== row.password_hash || current.username !== row.username) refuse(401, 'Incorrect username or password.');
    if (row.password_hash.startsWith('$2')) {
      const hash = await hashPassword(password);
      const update = access.prepare('UPDATE users SET password_hash=? WHERE id=? AND password_hash=? AND username=? AND active=1').run(hash, row.id, row.password_hash, row.username);
      if (!update.changes) refuse(401, 'Sign in again.');
      current.password_hash = hash;
    }
    releaseSuccessfulAttempt(keys);
    return current;
  } finally { busy--; }
}
function onlyFields(b, allowed) {
  if (Object.keys(b).some(k => !allowed.includes(k))) refuse(400, 'This account setting cannot be changed here.');
}
function insertUser(name, hash, role, grants, temporary = false) {
  if (usersByName(name)) refuse(409, 'That username is already in use.');
  const id = Number(access.prepare('INSERT INTO users(username,password_hash,role,must_change_password) VALUES(?,?,?,?)').run(name, hash, role, Number(temporary)).lastInsertRowid);
  setGrants(id, grants);
  return publicUser(usersById(id));
}
export async function provisionAccountant(username, password) {
  checkNewPassword(password);
  const name = usernameOf(username);
  const hash = await hashPassword(password);
  return atomic(() => insertUser(name, hash, 'accountant', []));
}
export function importHtpasswd(lines, owner, client) {
  const records = new Map(lines.split(/\r?\n/).filter(Boolean).map(line => {
    const divider = line.indexOf(':');
    return [line.slice(0, divider), line.slice(divider + 1)];
  }));
  const roles = [[usernameOf(owner),'accountant'],[usernameOf(client),'client']];
  if (owner.toLowerCase() === client.toLowerCase()) refuse(400, 'Choose two distinct accounts.');
  const grants = checkedGrants(all('SELECT id FROM businesses').map(b => ({business_id:b.id, permissions:PERMISSIONS})));
  return atomic(() => roles.map(([name, role]) => {
    const hash = records.get(name);
    if (!hash || !/^\$2[aby]\$(?:0[4-9]|1[0-5])\$[./a-zA-Z0-9]{53}$/.test(hash)) refuse(400, 'Missing or unsupported bcrypt record for ' + name + '.');
    const found = usersByName(name);
    if (found?.role === role) return {username:name,status:'already present'};
    if (found) refuse(409, 'That user is already registered with a different role.');
    insertUser(name, hash, role, role === 'client' ? grants : []);
    return {username:name,status:'imported'};
  }));
}

export function registerAuth(on, onClientChange = () => {}) {
  const quiet = {quiet:true};
  on('GET', '/api/auth/session', c => ({user:c.user}), quiet);
  on('POST', '/api/auth/login', async c => {
    const b = await c.json();
    const row = await checkCredential(b.username, b.password, c.req);
    return atomic(() => {
      const current = usersById(row.id);
      if (!current?.active || !current.password_hash || current.password_hash !== row.password_hash || current.username !== row.username) {
        refuse(401, 'Your login changed. Sign in again.');
      }
      issueSession(c, current.id);
      return { user: publicUser(current, true) };
    });
  }, quiet);
  on('POST', '/api/auth/logout', c => {
    access.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(c.req));
    setCookie(c.res, '', 0);
    return {ok:true};
  }, quiet);
  on('POST', '/api/auth/password', async c => {
    const b = await c.json();
    checkNewPassword(b.password);
    const row = c.user.mustChangePassword ? usersById(c.user.id) : await checkCredential(c.user.username, b.currentPassword, c.req);
    if (row.must_change_password && await matches(b.password, row.password_hash)) refuse(400, 'Choose a permanent password different from your temporary password.');
    const hash = await hashPassword(b.password);
    c.reauthorize();
    return atomic(() => {
      const n = access.prepare('UPDATE users SET password_hash=?,must_change_password=0 WHERE id=? AND password_hash=? AND active=1')
        .run(hash, row.id, row.password_hash);
      if (!n.changes) refuse(409, 'Your credentials changed. Sign in again.');
      access.prepare('DELETE FROM sessions WHERE user_id=?').run(row.id);
      issueSession(c, row.id);
      return {ok:true, user:publicUser(usersById(row.id), true)};
    });
  }, quiet);
  on('GET', '/api/access/users', () => access.prepare('SELECT * FROM users ORDER BY username').all().map(row => publicUser(row)), quiet);
  on('POST', '/api/access/users', async c => {
    const b = await c.json();
    onlyFields(b, ['username','password','grants','ai']);
    const name = usernameOf(b.username);
    const temporaryPassword = 'password' in b ? b.password : randomBytes(24).toString('base64url');
    checkNewPassword(temporaryPassword);
    const hash = await hashPassword(temporaryPassword);
    const validate = 'ai' in b ? (await import('./ai-providers.js')).validateSelection : null;
    c.reauthorize();
    return atomic(() => {
      const user = insertUser(name, hash, 'client', checkedGrants(b.grants ?? []), true);
      if ('ai' in b) clientAi.configure(user.id, b.ai, validate);
      return {...publicUser(usersById(user.id)), temporaryPassword};
    });
  }, quiet);
  on('PATCH', '/api/access/users/:id', async c => {
    const b = await c.json();
    onlyFields(b, ['username','password','grants','active','ai','resetPassword','clearPassword']);
    const id = Number(c.params.id) || 0;
    const before = clientAccount(id);
    const name = 'username' in b ? usernameOf(b.username) : undefined;
    if ('active' in b && typeof b.active !== 'boolean') refuse(400, 'Choose whether this login is active.');
    const actions = ['password','resetPassword','clearPassword'].filter(k => k in b);
    if (actions.length > 1 || ('resetPassword' in b && b.resetPassword !== true) || ('clearPassword' in b && b.clearPassword !== true)) {
      refuse(400, 'Choose a single password action.');
    }
    let hash, temporaryPassword;
    if ('password' in b || b.resetPassword) {
      temporaryPassword = b.resetPassword ? randomBytes(24).toString('base64url') : b.password;
      checkNewPassword(temporaryPassword);
      hash = await hashPassword(temporaryPassword);
    } else if (b.clearPassword) hash = '';
    const validate = 'ai' in b ? (await import('./ai-providers.js')).validateSelection : null;
    c.reauthorize();
    return atomic(() => {
      const found = clientAccount(id);
      if (hash !== undefined && found.password_hash !== before.password_hash) refuse(409, 'Another password change finished first. Reload the account and try again.');
      if (name && usersByName(name) && usersByName(name).id !== id) refuse(409, 'That username is already in use.');
      if ('grants' in b) setGrants(id, checkedGrants(b.grants));
      if ('ai' in b) clientAi.configure(id, b.ai, validate, id);
      access.prepare('UPDATE users SET username=?,password_hash=?,must_change_password=?,active=? WHERE id=?')
        .run(name ?? found.username, hash ?? found.password_hash, hash !== undefined ? 1 : found.must_change_password,
          'active' in b ? Number(b.active) : found.active, id);
      if (hash !== undefined || b.active === false || (name && name !== found.username)) access.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      onClientChange(id);
      const user = publicUser(usersById(id));
      return temporaryPassword ? {...user, temporaryPassword} : user;
    });
  }, quiet);
}

// Explicit route-template allowlists keep new endpoints accountant-only until reviewed.
const read = new Set([
  '/accounts','/categories','/transactions','/transactions/:id','/review','/payees','/rules',
  '/documents','/documents/:id/file','/folders','/files','/files/:id/file','/journal','/overview','/reports/pnl','/reports/balance-sheet',
  '/reports/cashflow','/reports/workbook','/export/transactions.csv','/activity',
]);
const writes = new Map();
for (const [permission, routes] of Object.entries({
  upload_documents: ['POST /documents'], upload_files: ['POST /files'],
  organize_documents: ['POST /folders','PATCH /folders/:id','DELETE /folders/:id','PATCH /documents/:id','PATCH /files/:id'],
  delete_documents: ['DELETE /documents/:id','DELETE /files/:id'],
  edit_transactions: ['POST /transactions','POST /transactions/bulk','PATCH /transactions/:id','DELETE /transactions/:id','PUT /transactions/:id/splits','POST /review/start'],
  manage_categories: ['POST /categories','PATCH /categories/:id','DELETE /categories/:id'],
  manage_rules: ['POST /rules','PATCH /rules/:id','DELETE /rules/:id','POST /rules/apply'],
  manage_payees: ['POST /payees/rename'], manage_accounts: ['POST /accounts','PATCH /accounts/:id','DELETE /accounts/:id'],
  manage_journal: ['POST /journal','DELETE /journal/:id'],
})) for (const route of routes) writes.set(route, permission);

export function hasPermission(user, bid, permission) {
  return user.role === 'accountant' || user.grants.some(g => g.business_id === bid && g.permissions.includes(permission));
}
export function requirePermission(user, bid, permission) {
  if (user.role === 'accountant') return;
  const grant = user.grants.find(g => g.business_id === bid);
  if (!grant) refuse(404, 'Business not found.');
  if (permission && !grant.permissions.includes(permission)) refuse(403, 'Your accountant has not enabled this action for this business.');
}
const clientAgentActions = new Set(['/agents/send','/agents/decision','/agents/stop','/agents/save',
  '/agents/threads/remove','/agents/routines/save','/agents/routines/toggle','/agents/routines/run','/agents/routines/remove']);
const publicRoutes = new Set(['/api/auth/login','/api/auth/logout','/api/auth/session']);
export function authorize(user, route, params) {
  if (publicRoutes.has(route.path)) return;
  // This one endpoint is authenticated by a single-use callback ticket.
  if (route.method === 'POST' && route.path === '/api/agents/grok/result') return;
  if (!user) refuse(401, 'Please sign in.');
  if (route.path === '/api/auth/password') return;
  if (user.mustChangePassword) refuse(403, 'Set your permanent password before opening the workspace.');
  if (user.role === 'accountant' || (route.method === 'GET' && route.path === '/api/businesses')) return;
  const prefix = '/api/b/:bid';
  if (route.path.startsWith(prefix + '/')) {
    const path = route.path.slice(prefix.length);
    const bid = Number(params.bid);
    requirePermission(user, bid);
    if (path === '/agents' || path.startsWith('/agents/')) {
      requirePermission(user, bid, 'use_agents');
      if ((route.method==='GET' && (path==='/agents' || path==='/agents/stream')) || (route.method==='POST' && clientAgentActions.has(path))) return;
      refuse(403, 'Only your accountant can configure agents.');
    }
    if ((path === '/client-ai' && route.method === 'GET') || (path === '/client-ai/messages' && route.method === 'POST')) {
      if (hasPermission(user,bid,'use_agents')) refuse(403, 'Open Agents to use the assistants assigned to this business.');
      return;
    }
    if (route.method === 'GET' && read.has(path)) return;
    const permission = writes.get(route.method + ' ' + path);
    if (permission) return requirePermission(user, bid, permission);
  }
  refuse(403, 'Accountant access is required.');
}

// Background work has no session cookie. Resolve the original principal on
// every privileged step, including after a grant change or a books restore.
export function routineUser(uid, bid, tenant) {
  const row = usersById(uid);
  if (!row?.active || !row.password_hash || row.must_change_password) refuse(403, 'Login unavailable. Check client access.');
  const business = get('SELECT * FROM businesses WHERE id=? AND tenant_key=?', bid, tenant);
  if (!business) refuse(404, 'Business unavailable.');
  const user = publicUser(row,true);
  authorize(user, {method:'GET',path:'/api/b/:bid/agents'}, {bid});
  return {user,business};
}

export function forgetBusiness(key) {
  access.prepare('DELETE FROM grants WHERE tenant_key=?').run(key);
}

function accountantId(user) {
  if (user?.role !== 'accountant' || !Number.isSafeInteger(user.id)) refuse(403, 'An accountant login is required.');
  return user.id;
}
export function ownLocalAssistant(user) {
  return access.prepare('SELECT provider,model,effort FROM accountant_ai_preferences WHERE user_id=?').get(accountantId(user)) || null;
}
export function setOwnLocalAssistant(user, selection) {
  const id = accountantId(user);
  if (!selection) {
    access.prepare('DELETE FROM accountant_ai_preferences WHERE user_id=?').run(id);
    return;
  }
  access.prepare('INSERT INTO accountant_ai_preferences(user_id,provider,model,effort) VALUES(?,?,?,?) ' +
    'ON CONFLICT(user_id) DO UPDATE SET provider=excluded.provider,model=excluded.model,effort=excluded.effort')
    .run(id, selection.provider, selection.model, selection.effort ?? null);
}
