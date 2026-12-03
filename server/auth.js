// Identity and sessions live outside the books, so an accounting restore cannot roll back access.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { chmodSync, closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compare as compareBcrypt } from 'bcryptjs';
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
export const PERMISSIONS = [...BOOKKEEPING_PERMISSIONS, 'organize_documents', 'upload_files'];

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
function publicUser(row) {
  const grants = access.prepare('SELECT business_id,tenant_key,permissions FROM grants WHERE user_id=? ORDER BY business_id').all(row.id)
    .filter(g => get('SELECT 1 AS found FROM businesses WHERE id=? AND tenant_key=?', g.business_id, g.tenant_key))
    .map(g => ({business_id:g.business_id, permissions:JSON.parse(g.permissions)}));
  return { id: row.id, username: row.username, role: row.role, active: !!row.active, grants };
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
  return row ? publicUser(row) : null;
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
    if (!ok || !current?.active || current.password_hash !== row.password_hash || current.username !== row.username) refuse(401, 'Incorrect username or password.');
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
function insertUser(name, hash, role, grants) {
  if (usersByName(name)) refuse(409, 'That username is already in use.');
  const id = Number(access.prepare('INSERT INTO users(username,password_hash,role) VALUES(?,?,?)').run(name, hash, role).lastInsertRowid);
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

export function registerAuth(on) {
  const quiet = {quiet:true};
  on('GET', '/api/auth/session', c => ({user:c.user}), quiet);
  on('POST', '/api/auth/login', async c => {
    const b = await c.json();
    const row = await checkCredential(b.username, b.password, c.req);
    issueSession(c, row.id);
    return { user: publicUser(row) };
  }, quiet);
  on('POST', '/api/auth/logout', c => {
    access.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(c.req));
    setCookie(c.res, '', 0);
    return {ok:true};
  }, quiet);
  on('POST', '/api/auth/password', async c => {
    const b = await c.json();
    checkNewPassword(b.password);
    const row = await checkCredential(c.user.username, b.currentPassword, c.req);
    const hash = await hashPassword(b.password);
    c.reauthorize();
    atomic(() => {
      const n = access.prepare('UPDATE users SET password_hash=? WHERE id=? AND password_hash=? AND active=1').run(hash, row.id, row.password_hash);
      if (!n.changes) refuse(409, 'Your credentials changed. Sign in again.');
      access.prepare('DELETE FROM sessions WHERE user_id=?').run(row.id);
      issueSession(c, row.id);
    });
    return {ok:true};
  }, quiet);
  on('GET', '/api/access/users', () => access.prepare('SELECT * FROM users ORDER BY username').all().map(publicUser), quiet);
  on('POST', '/api/access/users', async c => {
    const b = await c.json();
    onlyFields(b, ['username','password','grants']);
    const name = usernameOf(b.username);
    checkNewPassword(b.password);
    const hash = await hashPassword(b.password);
    c.reauthorize();
    return atomic(() => insertUser(name, hash, 'client', checkedGrants(b.grants ?? [])));
  }, quiet);
  on('PATCH', '/api/access/users/:id', async c => {
    const b = await c.json();
    onlyFields(b, ['username','password','grants','active']);
    const id = Number(c.params.id) || 0;
    const name = 'username' in b ? usernameOf(b.username) : undefined;
    if ('active' in b && typeof b.active !== 'boolean') refuse(400, 'Choose whether this login is active.');
    let hash;
    if ('password' in b) { checkNewPassword(b.password); hash = await hashPassword(b.password); }
    c.reauthorize();
    return atomic(() => {
      const found = usersById(id);
      if (!found) refuse(404, 'User not found.');
      if (found.role !== 'client') refuse(403, 'Use your profile to change your accountant password.');
      if (name && usersByName(name) && usersByName(name).id !== id) refuse(409, 'That username is already in use.');
      if ('grants' in b) setGrants(id, checkedGrants(b.grants));
      access.prepare('UPDATE users SET username=?, password_hash=?, active=? WHERE id=?')
        .run(name ?? found.username, hash ?? found.password_hash, 'active' in b ? Number(b.active) : found.active, id);
      if (hash || b.active === false || (name && name !== found.username)) access.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      return publicUser(usersById(id));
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
const publicRoutes = new Set(['/api/auth/login','/api/auth/logout','/api/auth/session']);
export function authorize(user, route, params) {
  if (publicRoutes.has(route.path)) return;
  if (!user) refuse(401, 'Please sign in.');
  if (user.role === 'accountant' || route.path === '/api/auth/password' || (route.method === 'GET' && route.path === '/api/businesses')) return;
  const prefix = '/api/b/:bid';
  if (route.path.startsWith(prefix + '/')) {
    const path = route.path.slice(prefix.length);
    const bid = Number(params.bid);
    requirePermission(user, bid);
    if (route.method === 'GET' && read.has(path)) return;
    const permission = writes.get(route.method + ' ' + path);
    if (permission) return requirePermission(user, bid, permission);
  }
  refuse(403, 'Accountant access is required.');
}

export function forgetBusiness(key) {
  access.prepare('DELETE FROM grants WHERE tenant_key=?').run(key);
}
