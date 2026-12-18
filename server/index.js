import { isRefund, refundSql } from './transaction-kind.js';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { ROOT, PORT, HOST, VERSION, DATA_DIR } from './config.js';
import { all, get, run, tx, createBusiness, logActivity, closeDb, actor, UPLOAD_DIR, BACKUP_DIR, SCHEMA_VERSION } from './db.js';
import { importStatement, deleteStatement, continuity, refreshOpening, removeStoredFile, refreshPayees, ImportError } from './import.js';
import { categorize, loadContext, recategorize, rememberPayee, relinkRules } from './categorize.js';
import { profitAndLoss, balanceSheet, cashFlow, buildColumns, payees, overview, workbook, longDate, openingOf } from './reports.js';
import { createBackup, listBackups, restoreBackup, fullBackupZip, lastBackup } from './backup.js';
import { xlsx } from './xlsx.js';
import { TYPE_LABELS } from './categories.js';
import { registerDocumentLibrary, uploadDestination } from './document-library.js';
import { streamLessonVideo } from './learn-media.js';
import { registerAssistant } from './assistant.js';
import { registerAiProviders } from './ai-providers.js';
import { registerAgents } from './agents.js';
import { registerClientChat } from './client-chat.js';

import { authorize, principal, registerAuth, requireClientAccount, requirePermission, hasPermission, forgetBusiness, PUBLIC_ORIGIN } from './auth.js';

const PUBLIC = join(ROOT, 'public');
const MAX_BODY = 30 * 1024 * 1024;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.csv': 'text/csv; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.tsv': 'text/plain; charset=utf-8' };
const STATIC_MIME = { ...MIME, '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.vtt': 'text/vtt; charset=utf-8' };
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
};

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
async function readBody(req, limit = MAX_BODY) {
  const tooLarge = () => {
    req.resume();
    bad(limit === MAX_BODY ? 'That file is too large (30 MB max).' : 'Request too large.', 413);
  };
  if (Number(req.headers['content-length']) > limit) tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function readJson(req, limit) {
  const b = await readBody(req, limit);
  if (!b.length) return {};
  let v; try { v = JSON.parse(b.toString('utf8')); } catch { bad('The request could not be understood.'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad('The request could not be understood.');
  return v;
}
const send = (res, status, body, headers = {}) => {
  const raw = Buffer.isBuffer(body) || typeof body === 'string';
  res.writeHead(status, { 'Content-Type': raw ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY, ...headers });
  res.end(raw ? body : JSON.stringify(body));
};
const file = (body, type, filename, inline = false) => ({ __file: true, body, type, filename, inline });
const sendFile = async (res, f) => {
  const ascii = f.filename.replace(/[^\x20-\x7e]/g, '-').replace(/["\\]/g, '');
  const encoded = encodeURIComponent(f.filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const { 'Content-Security-Policy': _csp, ...headers } = SECURITY;
  if (!f.inline) headers['Content-Security-Policy'] = "sandbox; default-src 'none'";
  if (Number.isSafeInteger(f.size)) headers['Content-Length'] = f.size;
  res.writeHead(200, { ...headers, 'Content-Type': f.type, 'Cache-Control': 'no-store', 'Content-Disposition': `${f.inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}` });
  if (f.body instanceof Readable) {
    try { await pipeline(f.body, res); }
    catch (e) { if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE' && e.code !== 'ECONNRESET') throw e; }
  } else res.end(f.body);
};
// Text cells that start like a formula are neutralized so a spreadsheet never runs them.
const csvCell = (v) => { let s = v == null ? '' : String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const money = (c) => (c / 100).toFixed(2);
const dollars = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
const cents = (v) => { const n = Number(String(v ?? '').replace(/[$,\s]/g, '')); if (!Number.isFinite(n)) bad('Enter a valid amount.'); return Math.round(n * 100); };
const today = () => new Date().toLocaleDateString('en-CA');
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (iso) => { const [y, m, d] = String(iso).split('-').map(Number); return `${MON[m - 1]} ${d}, ${y}`; };
const ALWAYS = '0000-01-01'; // stands for "from the beginning": inside any closed period
const assertOpen = (business, ...dates) => {
  if (business.closed_through && dates.some((d) => d && d <= business.closed_through)) bad(`The books are closed through ${longDate(business.closed_through)}. Reopen them in Settings to change this.`, 423);
};

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
const routes = [];
/** `quiet` routes do not change the books themselves (backups, the assistant's own conversation). */
function on(method, path, handler, { quiet = false } = {}) {
  const keys = [];
  const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
  routes.push({ method, path, re, keys, handler, quiet });
}
/** Routes under /api/b/:bid receive the business, already checked. */
const onB = (method, path, handler, opts) => on(method, `/api/b/:bid${path}`, (c) => {
  const business = get('SELECT * FROM businesses WHERE id=?', Number(c.params.bid) || 0);
  if (!business) bad('Business not found', 404);
  const authorizeBusiness = () => {
    const user = c.reauthorize();
    // An administrator may replace the books while an upload is being read or parsed.
    if (get('SELECT tenant_key FROM businesses WHERE id=?', business.id)?.tenant_key !== business.tenant_key) bad('This business changed. Reload and try again.', 409);
    return user;
  };
  return handler({ ...c, bid: business.id, business, authorizeBusiness,
    json: async () => { const body = await c.json(); authorizeBusiness(); return body; },
    need: permission => requirePermission(authorizeBusiness(), business.id, permission),
    can: permission => hasPermission(authorizeBusiness(), business.id, permission),
  });
}, opts);

let assistant = null; // set where the assistant's routes are registered
let dirty = false; // something changed since the last backup
let changeCount = 0; // every change to the books, whoever made it: lets the assistant tell whether its last edit can still be undone
const markChanged = () => { dirty = true; changeCount++; };
const STREAMED = Symbol('the handler wrote the response itself');

function findRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = pathname.match(r.re);
    if (m) return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
  }
  return bad('Not found', 404);
}

async function api(req, res, url) {
  const { route, params } = findRoute(req.method, url.pathname);
  const c = { req, res, q: url.searchParams, params, user: null };
  c.reauthorize = () => {
    c.user = principal(req);
    authorize(c.user, route, params);
    return c.user;
  };
  c.reauthorize();
  // Finish reading structured writes before resolving row IDs. Otherwise a slow request
  // could retain an object that was removed or replaced in another business meanwhile.
  const upload = route.method === 'POST' && ['/api/b/:bid/documents', '/api/b/:bid/files'].includes(route.path);
  let body = {};
  if (['POST', 'PUT', 'PATCH'].includes(route.method) && !upload) {
    const callback = route.path === '/api/agents/grok/result';
    if (callback && !/^[\w-]{43}$/.test(req.headers['x-mfb-result'] || '')) bad('No active return ticket.',404);
    body = await readJson(req, callback ? 65536 : route.path.startsWith('/api/auth/') ? 4096 : 1024 * 1024);
    c.reauthorize();
  }
  c.json = async () => body;
  c.raw = async () => { const bytes = await readBody(req); c.reauthorize(); return bytes; };
  const out = await actor.run(c.user?.username || null, () => route.handler(c));
  if (req.method !== 'GET' && !route.quiet) markChanged();
  if (out === STREAMED) return undefined;
  return out && out.__file ? sendFile(res, out) : send(res, 200, out ?? { ok: true });
}

/**
 * Run an API route from inside the server, exactly as the screen would call it. The
 * assistant's tools use this, so they get the same validation, closed-period checks
 * and activity log as a person does.
 */
async function callApi(method, path, { query = {}, body } = {}) {
  const url = new URL(path, 'http://localhost');
  // The address must be exactly what was asked for: "../" inside it would walk to another route.
  if (url.pathname !== path) bad('Not found', 404);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const { route, params } = findRoute(method, url.pathname);
  const internalAccountant = {role:'accountant', grants:[]};
  const out = await route.handler({ req: null, res: null, user:internalAccountant, reauthorize: () => internalAccountant, q: url.searchParams, params, json: async () => body ?? {}, raw: async () => Buffer.alloc(0) });
  if (method !== 'GET' && !route.quiet) markChanged();
  return out ?? { ok: true };
}

// ---------------------------------------------------------------------------
// App + businesses
// ---------------------------------------------------------------------------
function accountWithBalance(a) {
  const t = get('SELECT COALESCE(SUM(amount),0) s, COUNT(*) n, MAX(date) last FROM transactions WHERE account_id=?', a.id);
  const j = get("SELECT COALESCE(SUM(debit-credit),0) s FROM journal_lines WHERE kind='account' AND ref_id=?", a.id);
  const statementCount = get('SELECT COUNT(*) n FROM statements WHERE account_id=?', a.id).n;
  return { ...a, statementCount, balance: openingOf(a).amount + t.s + j.s, txnCount: t.n, lastDate: t.last };
}
function businessSummary({tenant_key: _privateKey, ...b}) {
  const accounts = all('SELECT * FROM accounts WHERE business_id=? ORDER BY id', b.id).map(accountWithBalance);
  const s = get('SELECT COUNT(*) n, COALESCE(SUM(needs_review),0) review, MIN(date) first, MAX(date) last FROM transactions WHERE business_id=?', b.id);
  const uncategorized = get('SELECT COUNT(DISTINCT txn_id) n FROM ledger WHERE business_id=? AND category_id IS NULL', b.id).n;
  return { ...b, accounts, balance: accounts.reduce((sum, a) => sum + a.balance, 0), txnCount: s.n, reviewCount: s.review, uncategorizedCount: uncategorized, firstDate: s.first, lastDate: s.last };
}
const theBusiness = (id) => get('SELECT * FROM businesses WHERE id=?', Number(id) || 0) || bad('Business not found', 404);

registerAuth(on, uid => agentScheduler.pauseInvalid(uid));
registerAiProviders(on, {requireClientAccount});
registerClientChat({on, onB, today});
const agentScheduler = registerAgents({on, onB, today, STREAMED, SECURITY, readBooks: async (context, path, {query = {}} = {}) => {
  // Reuse the same GET handlers and per-request authorization as the signed-in user.
  const url = new URL('/api/b/' + context.bid + path, 'http://localhost');
  if (url.pathname !== '/api/b/' + context.bid + path) bad('Invalid tool path.');
  const {route, params} = findRoute('GET', url.pathname);
  const reauthorize = () => {
    const user = context.authorizeBusiness();
    authorize(user, route, params);
    return user;
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v != null && v !== '') q.set(k, v);
  return route.handler({user: reauthorize(), params, reauthorize, q});
}});
on('GET', '/api/app', () => ({ name: 'Nexgen_accounting', version: VERSION, schema: SCHEMA_VERSION, dataDir: DATA_DIR, backupDir: BACKUP_DIR, node: process.version, lastBackup: lastBackup() }));
on('GET', '/api/businesses', c => all('SELECT * FROM businesses ORDER BY id')
  .filter(b => c.user.role === 'accountant' || c.user.grants.some(g => g.business_id === b.id))
  .map(businessSummary));
on('POST', '/api/businesses', async (c) => {
  const b = await c.json(); const name = text(b.name, 120);
  if (!name) bad('Give the business a name.');
  if (get('SELECT id FROM businesses WHERE name = ? COLLATE NOCASE', name)) bad('A business with that name already exists.');
  return businessSummary(theBusiness(createBusiness(name, text(b.entity_type, 60))));
});
on('PATCH', '/api/businesses/:id', async (c) => {
  const cur = theBusiness(c.params.id); const b = await c.json();
  const name = 'name' in b ? text(b.name, 120) : cur.name;
  if (!name) bad('Give the business a name.');
  if (get('SELECT id FROM businesses WHERE name = ? COLLATE NOCASE AND id != ?', name, cur.id)) bad('A business with that name already exists.');
  let closed = cur.closed_through;
  if ('closed_through' in b) { if (b.closed_through && !isDate(b.closed_through)) bad('Choose a valid date.'); closed = b.closed_through || null; }
  run('UPDATE businesses SET name=?, entity_type=?, closed_through=? WHERE id=?', name, 'entity_type' in b ? text(b.entity_type, 60) : cur.entity_type, closed, cur.id);
  if (closed !== cur.closed_through) logActivity(cur.id, 'settings', closed ? `Closed the books through ${longDate(closed)}` : 'Reopened the books');
  if (name !== cur.name) logActivity(cur.id, 'settings', `Renamed the business from ${cur.name} to ${name}`);
  return businessSummary(theBusiness(cur.id));
});
on('DELETE', '/api/businesses/:id', (c) => {
  const b = theBusiness(c.params.id);
  const backup = createBackup('before-delete');
  forgetBusiness(b.tenant_key);
  run('DELETE FROM businesses WHERE id=?', b.id);
  // Original statements are set aside rather than destroyed, in case the backup is ever restored.
  const dir = join(UPLOAD_DIR, String(b.id));
  if (existsSync(dir)) { const trash = join(DATA_DIR, 'trash'); mkdirSync(trash, { recursive: true }); renameSync(dir, join(trash, `${backup.name.replace(/\.db$/, '')}-business-${b.id}`)); }
  return { ok: true, backup: backup.name };
});

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------
const ACCOUNT_TYPES = ['checking', 'savings', 'credit_card', 'cash', 'loan'];
const theAccount = (c) => get('SELECT * FROM accounts WHERE id=? AND business_id=?', Number(c.params.id) || 0, c.bid) || bad('Account not found', 404);

onB('GET', '/accounts', (c) => all('SELECT * FROM accounts WHERE business_id=? ORDER BY id', c.bid).map(accountWithBalance));
onB('POST', '/accounts', async (c) => {
  const b = await c.json(); const name = text(b.name, 80);
  if (!name) bad('Give the account a name.');
  const type = ACCOUNT_TYPES.includes(b.type) ? b.type : 'checking';
  const hasOpening = b.opening_balance !== undefined && b.opening_balance !== null && String(b.opening_balance).trim() !== '';
  if (hasOpening && cents(b.opening_balance) !== 0) assertOpen(c.business, isDate(b.opening_date) ? b.opening_date : ALWAYS);
  const id = Number(run('INSERT INTO accounts (business_id, name, institution, type, last4, opening_balance, opening_date, opening_manual) VALUES (?,?,?,?,?,?,?,?)',
    c.bid, name, text(b.institution, 60), type, text(b.last4, 20).replace(/\D/g, '').slice(-4), hasOpening ? cents(b.opening_balance) : 0, isDate(b.opening_date) ? b.opening_date : null, hasOpening ? 1 : 0).lastInsertRowid);
  logActivity(c.bid, 'account', `Added account ${name}`);
  return accountWithBalance(get('SELECT * FROM accounts WHERE id=?', id));
});
onB('PATCH', '/accounts/:id', async (c) => {
  const a = theAccount(c); const b = await c.json();
  const name = 'name' in b ? text(b.name, 80) : a.name;
  if (!name) bad('Give the account a name.');
  const type = ACCOUNT_TYPES.includes(b.type) ? b.type : a.type;
  const firstActivity = () => get('SELECT MIN(date) d FROM transactions WHERE account_id=?', a.id).d;
  // Moving an account between assets and liabilities rewrites every balance sheet it appears in.
  if (type !== a.type) assertOpen(c.business, firstActivity(), a.opening_balance ? a.opening_date || ALWAYS : null);
  let opening = null;
  if ('opening_balance' in b) {
    const blank = b.opening_balance === null || String(b.opening_balance).trim() === '';
    if (blank && a.opening_manual) { assertOpen(c.business, a.opening_date || ALWAYS); opening = 'auto'; }
    else if (!blank) {
      const amount = cents(b.opening_balance); const date = isDate(b.opening_date) ? b.opening_date : a.opening_date;
      if (!a.opening_manual || amount !== a.opening_balance || date !== a.opening_date) { assertOpen(c.business, a.opening_date || ALWAYS, date || ALWAYS); opening = { amount, date }; }
    }
  }
  tx(() => {
    run('UPDATE accounts SET name=?, institution=?, type=?, last4=? WHERE id=?', name, 'institution' in b ? text(b.institution, 60) : a.institution, type, 'last4' in b ? text(b.last4, 20).replace(/\D/g, '').slice(-4) : a.last4, a.id);
    if (opening === 'auto') { run('UPDATE accounts SET opening_manual=0 WHERE id=?', a.id); refreshOpening(a.id); }
    else if (opening) run('UPDATE accounts SET opening_balance=?, opening_date=?, opening_manual=1 WHERE id=?', opening.amount, opening.date, a.id);
    if (opening) logActivity(c.bid, 'account', `Changed the opening balance of ${name}`);
  });
  return accountWithBalance(get('SELECT * FROM accounts WHERE id=?', a.id));
});
onB('DELETE', '/accounts/:id', (c) => {
  const a = theAccount(c);
  if (get("SELECT 1 x FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.business_id=? AND jl.kind='account' AND jl.ref_id=?", c.bid, a.id)) bad('Journal entries use this account. Delete those entries first.', 409);
  assertOpen(c.business, get('SELECT MIN(date) d FROM transactions WHERE account_id=?', a.id).d, a.opening_balance ? a.opening_date || ALWAYS : null);
  const files = all('SELECT stored_name FROM statements WHERE account_id=?', a.id);
  const n = get('SELECT COUNT(*) n FROM transactions WHERE account_id=?', a.id).n;
  if (files.length) c.need('delete_documents');
  if (n) c.need('edit_transactions');
  createBackup('before-delete');
  tx(() => { run('DELETE FROM accounts WHERE id=?', a.id); logActivity(c.bid, 'account', `Deleted account ${a.name} and its ${plural(n, 'transaction')}`); });
  for (const f of files) removeStoredFile(c.bid, f.stored_name);
});

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------
const theCategory = (c) => get('SELECT * FROM categories WHERE id=? AND business_id=?', Number(c.params.id) || 0, c.bid) || bad('Category not found', 404);
const validCategory = (bid, id) => (id == null || id === '' ? null : (get('SELECT id FROM categories WHERE id=? AND business_id=? AND system=0', Number(id) || 0, bid) || bad('Category not found.')).id);

onB('GET', '/categories', (c) => {
  const from = isDate(c.q.get('from')) ? c.q.get('from') : '0000-01-01'; const to = isDate(c.q.get('to')) ? c.q.get('to') : '9999-12-31';
  const stats = new Map(all('SELECT category_id id, COUNT(*) n, SUM(amount) s FROM ledger WHERE business_id=? AND date>=? AND date<=? GROUP BY category_id', c.bid, from, to).map((r) => [r.id, r]));
  const used = new Set(all('SELECT DISTINCT category_id id FROM ledger WHERE business_id=? AND category_id IS NOT NULL', c.bid).map(row => row.id));
  const ruleCategories = new Set(all('SELECT DISTINCT category_id id FROM rules WHERE business_id=?', c.bid).map(row => row.id));
  return {
    types: TYPE_LABELS,
    categories: all('SELECT * FROM categories WHERE business_id=? ORDER BY sort, id', c.bid).map((x) => ({ ...x, hasTxnDependencies: used.has(x.id), hasRuleDependencies: ruleCategories.has(x.id), count: stats.get(x.id)?.n || 0, total: stats.get(x.id)?.s || 0 })),
    uncategorized: { n: stats.get(null)?.n || 0, s: stats.get(null)?.s || 0 },
  };
});
onB('POST', '/categories', async (c) => {
  const b = await c.json(); const name = text(b.name, 80);
  if (!name) bad('Give the category a name.');
  let type = b.type; let parent = null;
  if (b.parent_id) { parent = get('SELECT * FROM categories WHERE id=? AND business_id=? AND parent_id IS NULL AND system=0', Number(b.parent_id) || 0, c.bid) || bad('Parent category not found.'); type = parent.type; }
  if (!TYPE_LABELS[type]) bad('Choose a category type.');
  if (get('SELECT 1 x FROM categories WHERE business_id=? AND name = ? COLLATE NOCASE AND parent_id IS ?', c.bid, name, parent?.id ?? null)) bad('A category with that name already exists there.');
  const id = tx(() => {
    const sort = parent ? get('SELECT COALESCE(MAX(sort), ?) s FROM categories WHERE parent_id=?', parent.sort, parent.id).s : get('SELECT COALESCE(MAX(sort),0) s FROM categories WHERE business_id=? AND type=?', c.bid, type).s;
    run('UPDATE categories SET sort = sort + 1 WHERE business_id=? AND sort > ?', c.bid, sort);
    return Number(run('INSERT INTO categories (business_id, parent_id, name, type, description, sort) VALUES (?,?,?,?,?,?)', c.bid, parent?.id ?? null, name, type, text(b.description, 200), sort + 1).lastInsertRowid);
  });
  logActivity(c.bid, 'category', `Added category ${parent ? `${parent.name} › ` : ''}${name}`);
  return get('SELECT * FROM categories WHERE id=?', id);
});
onB('PATCH', '/categories/:id', async (c) => {
  const cat = theCategory(c); const b = await c.json();
  const name = 'name' in b ? text(b.name, 80) : cat.name;
  if (!name) bad('Give the category a name.');
  run('UPDATE categories SET name=?, description=? WHERE id=?', name, 'description' in b ? text(b.description, 200) : cat.description, cat.id);
  if (name !== cat.name) logActivity(c.bid, 'category', `Renamed category ${cat.name} to ${name}`);
});
onB('DELETE', '/categories/:id', (c) => {
  const cat = theCategory(c);
  if (cat.system || cat.key === 'transfer') bad('The reports need this category, so it cannot be deleted.');
  if (get('SELECT id FROM categories WHERE parent_id=?', cat.id)) bad('Delete its subcategories first.');
  if (get("SELECT 1 x FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.business_id=? AND jl.kind='category' AND jl.ref_id=?", c.bid, cat.id)) bad('Journal entries use this category. Delete those entries first.', 409);
  const used = get('SELECT COUNT(*) n, MIN(date) first FROM ledger WHERE category_id=?', cat.id);
  const rules = get('SELECT COUNT(*) n FROM rules WHERE category_id=?', cat.id).n;
  if ((used.n || rules) && !c.q.get('force')) bad(`${plural(used.n, 'transaction')} and ${plural(rules, 'rule')} use this category. The transactions will become uncategorized and the rules will be deleted.`, 409);
  if (used.n) c.need('edit_transactions');
  if (rules) c.need('manage_rules');
  assertOpen(c.business, used.first);
  tx(() => {
    run("UPDATE transactions SET category_id=NULL, needs_review=1, cat_source='none', rule_id=NULL WHERE category_id=?", cat.id);
    run('UPDATE transactions SET needs_review=1 WHERE id IN (SELECT transaction_id FROM splits WHERE category_id=?)', cat.id);
    run('DELETE FROM categories WHERE id=?', cat.id);
    logActivity(c.bid, 'category', `Deleted category ${cat.name}${used.n ? ` (${plural(used.n, 'transaction')} became uncategorized)` : ''}`);
  });
});

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------
const SORTS = { date: 't.date', amount: 't.amount', payee: 't.payee COLLATE NOCASE', category: 'c.name COLLATE NOCASE' };
const TXN_SELECT = `SELECT t.*, c.name category_name, c.type category_type, pc.name parent_name, a.name account_name, a.last4 account_last4, a.institution,
  (SELECT COUNT(*) FROM splits s WHERE s.transaction_id = t.id) split_count`;
const TXN_FROM = 'FROM transactions t LEFT JOIN categories c ON c.id=t.category_id LEFT JOIN categories pc ON pc.id=c.parent_id JOIN accounts a ON a.id=t.account_id';

/** WHERE pieces shared by the list, its totals and the CSV export. `cat` filters ledger lines (alias l). */
function txnFilters(bid, q) {
  const w = ['t.business_id = ?']; const p = [bid];
  const search = (q.get('search') || '').trim().slice(0, 100);
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
    const num = Number(search.replace(/[$,]/g, ''));
    if (/^-?[\d$,.]+$/.test(search) && Number.isFinite(num)) { w.push("(abs(t.amount) = ? OR t.description LIKE ? ESCAPE '\\' OR t.payee LIKE ? ESCAPE '\\')"); p.push(Math.round(Math.abs(num) * 100), like, like); }
    else { w.push("(t.description LIKE ? ESCAPE '\\' OR t.payee LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\')"); p.push(like, like, like); }
  }
  if (Number(q.get('account'))) { w.push('t.account_id = ?'); p.push(Number(q.get('account'))); }
  if (Number(q.get('statement'))) { w.push('t.statement_id = ?'); p.push(Number(q.get('statement'))); }
  if (isDate(q.get('from'))) { w.push('t.date >= ?'); p.push(q.get('from')); }
  if (isDate(q.get('to'))) { w.push('t.date <= ?'); p.push(q.get('to')); }
  if (q.get('review') === '1') w.push('t.needs_review = 1');
  if (q.get('dir') === 'in') w.push('t.amount > 0');
  if (q.get('dir') === 'out') w.push('t.amount < 0');
  if (q.get('payee')) { w.push('t.payee = ? COLLATE NOCASE'); p.push(q.get('payee')); }
  let cat = null; const c = q.get('category'); const exact = Number(q.get('exact_category'));
  if (c === 'none') cat = { sql: 'l.category_id IS NULL', params: [] };
  else if (c === 'none-in') cat = { sql: `l.category_id IS NULL AND l.amount > 0 AND NOT ${refundSql('t', 'l.amount')}`, params: [] };
  else if (c === 'none-refund') cat = { sql: `l.category_id IS NULL AND ${refundSql('t', 'l.amount')}`, params: [] };
  else if (c === 'none-out') cat = { sql: 'l.category_id IS NULL AND l.amount < 0', params: [] };
  else if (Number(c)) cat = { sql: '(l.category_id = ? OR l.category_id IN (SELECT id FROM categories WHERE parent_id = ?))', params: [Number(c), Number(c)] };
  else if (exact) cat = { sql: 'l.category_id = ?', params: [exact] };
  return { w, p, cat };
}
const theTxn = (c) => get('SELECT * FROM transactions WHERE id=? AND business_id=?', Number(c.params.id) || 0, c.bid) || bad('Transaction not found', 404);
function txnDetail(bid, id) {
  const t = get(`${TXN_SELECT} ${TXN_FROM} WHERE t.id=? AND t.business_id=?`, id, bid);
  t.splits = all('SELECT s.id, s.category_id, s.amount, s.note, c.name category_name, c.type category_type FROM splits s LEFT JOIN categories c ON c.id=s.category_id WHERE s.transaction_id=? ORDER BY s.id', id);
  t.similar = get('SELECT COUNT(*) n FROM transactions WHERE business_id=? AND payee = ? COLLATE NOCASE AND id != ? AND (amount > 0) = ?', bid, t.payee, id, t.amount > 0 ? 1 : 0).n;
  t.similarAny = get('SELECT COUNT(*) n FROM transactions WHERE business_id=? AND payee = ? COLLATE NOCASE AND id != ?', bid, t.payee, id).n;
  t.rule = t.rule_id ? get('SELECT id, note, field, op, pattern, needs_review FROM rules WHERE id=?', t.rule_id) : null;
  t.statement = t.statement_id ? get('SELECT filename, reconciled FROM statements WHERE id=?', t.statement_id) : null;
  return t;
}
/**
 * Set (or clear) one category on a transaction; any split is removed. Either way it is
 * now a decision made by hand, so rules leave it alone, including "no category yet".
 */
function setCategory(id, categoryId) {
  run('DELETE FROM splits WHERE transaction_id=?', id);
  run("UPDATE transactions SET category_id=?, cat_source='manual', needs_review=?, review_required=0, rule_id=NULL, is_split=0 WHERE id=?", categoryId || null, categoryId ? 0 : 1, id);
}
/**
 * "Looks right" is an answer: the category becomes a hand-made choice, so re-applying
 * rules can never send the transaction back to the review queue.
 */
function setReviewed(id, reviewed) {
  if (reviewed) run("UPDATE transactions SET needs_review=0, review_required=0, cat_source='manual', rule_id=NULL WHERE id=?", id);
  else run('UPDATE transactions SET needs_review=1 WHERE id=?', id);
}
const catName = (id) => (id ? get('SELECT name FROM categories WHERE id=?', id)?.name : null) || 'Uncategorized';

onB('GET', '/transactions', (c) => {
  const { w, p, cat } = txnFilters(c.bid, c.q);
  const sort = SORTS[c.q.get('sort')] || 't.date'; const dir = c.q.get('order') === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(Math.max(Number(c.q.get('limit')) || 100, 1), 5000); const offset = Math.max(Number(c.q.get('offset')) || 0, 0);
  const where = w.join(' AND ');
  const agg = cat
    ? get(`SELECT COUNT(DISTINCT t.id) n, COALESCE(SUM(l.amount),0) s, COALESCE(SUM(CASE WHEN l.amount>0 THEN l.amount ELSE 0 END),0) pos, COALESCE(SUM(CASE WHEN l.amount<0 THEN l.amount ELSE 0 END),0) neg
           FROM transactions t JOIN ledger l ON l.txn_id = t.id WHERE ${where} AND ${cat.sql}`, ...p, ...cat.params)
    : get(`SELECT COUNT(*) n, COALESCE(SUM(t.amount),0) s, COALESCE(SUM(CASE WHEN t.amount>0 THEN t.amount ELSE 0 END),0) pos, COALESCE(SUM(CASE WHEN t.amount<0 THEN t.amount ELSE 0 END),0) neg FROM transactions t WHERE ${where}`, ...p);
  const rows = cat
    ? all(`${TXN_SELECT}, (SELECT SUM(l.amount) FROM ledger l WHERE l.txn_id = t.id AND ${cat.sql}) matched ${TXN_FROM}
           WHERE ${where} AND EXISTS (SELECT 1 FROM ledger l WHERE l.txn_id = t.id AND ${cat.sql}) ORDER BY ${sort} ${dir}, t.statement_id ${dir}, t.seq ${dir}, t.id ${dir} LIMIT ? OFFSET ?`, ...cat.params, ...p, ...cat.params, limit, offset)
    : all(`${TXN_SELECT} ${TXN_FROM} WHERE ${where} ORDER BY ${sort} ${dir}, t.statement_id ${dir}, t.seq ${dir}, t.id ${dir} LIMIT ? OFFSET ?`, ...p, limit, offset);
  return { rows, total: agg.n, sum: agg.s, in: agg.pos, out: agg.neg };
});
onB('GET', '/transactions/:id', (c) => txnDetail(c.bid, theTxn(c).id));
onB('POST', '/transactions', async (c) => {
  const b = await c.json();
  const a = get('SELECT * FROM accounts WHERE id=? AND business_id=?', Number(b.account_id) || 0, c.bid) || bad('Choose an account.');
  if (!isDate(b.date)) bad('Choose a date.');
  const amount = cents(b.amount); if (!amount) bad('Enter an amount other than zero.');
  const payee = text(b.payee, 120); if (!payee) bad('Say who was paid or who paid.');
  assertOpen(c.business, b.date);
  const row = { date: b.date, description: text(b.description, 300) || payee, payee, method: 'Manual', counter_account: null, amount };
  const chosen = validCategory(c.bid, b.category_id);
  const k = chosen ? { category_id: chosen, needs_review: 0, cat_source: 'manual', rule_id: null } : categorize(row, loadContext(c.bid));
  const id = Number(run(`INSERT INTO transactions (business_id, account_id, date, description, payee, bank_payee, method, amount, category_id, needs_review, cat_source, rule_id, note, manual)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)`, c.bid, a.id, row.date, row.description, payee, payee, 'Manual', amount, k.category_id, k.needs_review, k.cat_source, k.rule_id, text(b.note, 500)).lastInsertRowid);
  logActivity(c.bid, 'transaction', `Added a manual transaction: ${payee} ${dollars(amount)} on ${shortDate(b.date)}`);
  return txnDetail(c.bid, id);
});
onB('POST', '/transactions/bulk', async (c) => {
  const b = await c.json();
  if (b.remember) c.need('manage_rules');
  const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean))].slice(0, 5000);
  const rows = ids.map((id) => get('SELECT id, date, payee, is_split FROM transactions WHERE id=? AND business_id=?', id, c.bid)).filter(Boolean);
  if (!rows.length) bad('Select at least one transaction.');
  assertOpen(c.business, ...rows.map((r) => r.date));
  const setCat = 'category_id' in b; const categoryId = setCat ? validCategory(c.bid, b.category_id) : null;
  let rule = null; let alsoChanged = 0; let skipped = 0;
  tx(() => {
    for (const r of rows) {
      if (setCat && r.is_split) skipped++; // a split was built line by line: never flatten it in bulk
      else if (setCat) setCategory(r.id, categoryId);
      else if ('needs_review' in b) setReviewed(r.id, !b.needs_review);
    }
    if (b.remember && categoryId) { rule = rememberPayee(c.bid, rows[0].id, categoryId); if (rule) alsoChanged = recategorize(c.bid); }
    const who = new Set(rows.map((r) => r.payee.toLowerCase())).size === 1 ? `“${rows[0].payee}”` : plural(rows.length, 'transaction');
    logActivity(c.bid, 'transaction', setCat ? `Categorized ${who}${rows.length > 1 && who.startsWith('“') ? ` (${rows.length})` : ''} as ${catName(categoryId)}${rule ? ' and remembered it' : ''}` : `Marked ${who} as ${b.needs_review ? 'needing review' : 'reviewed'}`);
  });
  return { ok: true, updated: rows.length - skipped, skipped, rule, alsoChanged };
});
onB('PATCH', '/transactions/:id', async (c) => {
  const t = theTxn(c); const b = await c.json();
  const numbers = 'category_id' in b || 'date' in b || 'amount' in b || 'account_id' in b;
  if (numbers) assertOpen(c.business, t.date, isDate(b.date) ? b.date : null);
  tx(() => {
    if ('note' in b) run('UPDATE transactions SET note=? WHERE id=?', text(b.note, 500), t.id);
    if ('needs_review' in b) setReviewed(t.id, !b.needs_review);
    if ('payee' in b && text(b.payee, 120)) run('UPDATE transactions SET payee=? WHERE id=?', text(b.payee, 120), t.id);
    if ('category_id' in b) {
      const id = validCategory(c.bid, b.category_id);
      setCategory(t.id, id);
      logActivity(c.bid, 'transaction', `Categorized “${t.payee}” ${dollars(t.amount)} (${shortDate(t.date)}) as ${catName(id)}`);
    }
    if (t.manual) {
      if ('date' in b) { if (!isDate(b.date)) bad('Choose a date.'); run('UPDATE transactions SET date=? WHERE id=?', b.date, t.id); }
      if ('amount' in b) {
        const amount = cents(b.amount); if (!amount) bad('Enter an amount other than zero.');
        if (t.is_split && amount !== t.amount) bad('Remove the split before changing the amount.');
        run('UPDATE transactions SET amount=? WHERE id=?', amount, t.id);
      }
      if ('account_id' in b) { const a = get('SELECT id FROM accounts WHERE id=? AND business_id=?', Number(b.account_id) || 0, c.bid) || bad('Choose an account.'); run('UPDATE transactions SET account_id=? WHERE id=?', a.id, t.id); }
      if ('payee' in b && text(b.payee, 120)) run('UPDATE transactions SET description = CASE WHEN description = ? THEN ? ELSE description END, bank_payee=? WHERE id=?', t.payee, text(b.payee, 120), text(b.payee, 120), t.id);
    }
  });
  return txnDetail(c.bid, t.id);
});
onB('DELETE', '/transactions/:id', (c) => {
  const t = theTxn(c);
  if (!t.manual) bad('Only transactions you added by hand can be deleted. To remove imported ones, delete the statement they came from.');
  assertOpen(c.business, t.date);
  tx(() => { run('DELETE FROM transactions WHERE id=?', t.id); logActivity(c.bid, 'transaction', `Deleted the manual transaction ${t.payee} ${dollars(t.amount)} on ${shortDate(t.date)}`); });
});
onB('PUT', '/transactions/:id/splits', async (c) => {
  const t = theTxn(c); const b = await c.json();
  assertOpen(c.business, t.date);
  const lines = (Array.isArray(b.splits) ? b.splits : []).slice(0, 50).map((s) => ({ category_id: s.category_id, amount: cents(s.amount), note: text(s.note, 200) })).filter((s) => s.amount !== 0);
  if (!lines.length) {
    tx(() => { run('DELETE FROM splits WHERE transaction_id=?', t.id); if (t.is_split) run("UPDATE transactions SET is_split=0, needs_review=1, cat_source='manual' WHERE id=?", t.id); logActivity(c.bid, 'transaction', `Removed the split on “${t.payee}” ${dollars(t.amount)}`); });
    return txnDetail(c.bid, t.id);
  }
  if (lines.length < 2) bad('A split needs at least two lines. To use one category, just pick it.');
  for (const l of lines) { if (!l.category_id) bad('Choose a category for every line.'); l.category_id = validCategory(c.bid, l.category_id); }
  const sum = lines.reduce((s, l) => s + l.amount, 0);
  if (sum !== t.amount) bad(`The lines add up to ${dollars(sum)}, but the transaction is ${dollars(t.amount)}.`);
  tx(() => {
    run('DELETE FROM splits WHERE transaction_id=?', t.id);
    for (const l of lines) run('INSERT INTO splits (transaction_id, category_id, amount, note) VALUES (?,?,?,?)', t.id, l.category_id, l.amount, l.note);
    run("UPDATE transactions SET is_split=1, category_id=NULL, cat_source='manual', needs_review=0, review_required=0, rule_id=NULL WHERE id=?", t.id);
    logActivity(c.bid, 'transaction', `Split “${t.payee}” ${dollars(t.amount)} (${shortDate(t.date)}) into ${lines.length} categories`);
  });
  return txnDetail(c.bid, t.id);
});

// ---------------------------------------------------------------------------
// Review queue: flagged transactions grouped the way a person would answer them
// ---------------------------------------------------------------------------
onB('GET', '/review', (c) => {
  const rows = all(`SELECT t.id, t.date, t.payee, t.description, t.amount, t.category_id, t.cat_source, t.method, t.counter_account, r.note rule_note
    FROM transactions t LEFT JOIN rules r ON r.id = t.rule_id WHERE t.business_id=? AND t.needs_review=1 ORDER BY t.date, t.id`, c.bid);
  const ownAccounts = new Set(all("SELECT last4 FROM accounts WHERE business_id=? AND last4 != ''", c.bid).map((a) => a.last4));
  const groups = new Map();
  for (const t of rows) {
    const stage = isRefund(t) ? 'refunds' : t.method === 'Transfer' || t.method === 'Card payment' ? 'transfers' : t.amount > 0 ? 'income' : 'expenses';
    const key = `${t.payee.toLowerCase()}|${t.amount > 0 ? 'in' : 'out'}|${t.category_id ?? ''}|${stage}|${t.counter_account || ''}`;
    let g = groups.get(key);
    if (!g) {
      const why = isRefund(t) ? 'Refund or reversal: choose the original expense category, or owner money if the purchase was personal.' : t.rule_note || (t.category_id == null ? 'Nothing recognized this payee yet.'
        : t.method === 'Transfer' || t.method === 'Card payment' ? (t.counter_account && ownAccounts.has(t.counter_account) ? 'The other account is listed in these books. Confirm ownership and upload both sides of the transfer.' : 'The other account is not in these books, so someone has to say what this is.')
          : 'Matched a common merchant name. Confirm it was a business expense.');
      g = { key, stage, linkedAccount: !!t.counter_account && ownAccounts.has(t.counter_account), payee: t.payee, dir: t.amount > 0 ? 'in' : 'out', category_id: t.category_id, count: 0, total: 0, first: t.date, last: t.date, why, items: [] };
      groups.set(key, g);
    }
    g.count++; g.total += t.amount; g.last = t.date;
    g.items.push({ id: t.id, date: t.date, description: t.description, amount: t.amount });
  }
  return [...groups.values()].sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
});

// Start a complete review without disturbing decisions already made by hand.
onB('POST', '/review/start', (c) => tx(() => {
  const changed = get("SELECT COUNT(*) n FROM transactions WHERE business_id=? AND manual=0 AND cat_source!='manual' AND is_split=0 AND needs_review=0 AND date>?", c.bid, c.business.closed_through || '').n;
  run("UPDATE transactions SET needs_review=1, review_required=1 WHERE business_id=? AND manual=0 AND cat_source!='manual' AND is_split=0 AND date>?", c.bid, c.business.closed_through || '');
  if (changed) logActivity(c.bid, 'transaction', `Added ${changed} automatically categorized transactions to the review queue`);
  return { changed };
}));

// ---------------------------------------------------------------------------
// Payees
// ---------------------------------------------------------------------------
onB('GET', '/payees', (c) => {
  const from = isDate(c.q.get('from')) ? c.q.get('from') : '0000-01-01'; const to = isDate(c.q.get('to')) ? c.q.get('to') : '9999-12-31';
  const rows = payees(c.bid, { from, to });
  if (c.q.get('format') !== 'csv') return rows;
  const lines = ['Payee,Transactions,Received,Paid,Usual category,First,Last', ...rows.map((r) => [csvCell(r.payee), r.n, money(r.received), money(r.paid), csvCell(r.category || ''), r.first, r.last].join(','))];
  return file(lines.join('\n'), MIME['.csv'], `${c.business.name} - Payees.csv`);
});
onB('POST', '/payees/rename', async (c) => {
  const b = await c.json(); const from = text(b.from, 120); const to = text(b.to, 120);
  if (!from || !to) bad('Enter the new name.');
  if (from === to) bad('That is already the name.');
  const rows = all('SELECT bank_payee FROM transactions WHERE business_id=? AND payee = ? COLLATE NOCASE', c.bid, from);
  if (!rows.length) bad('No transactions have that payee.', 404);
  if (get("SELECT 1 AS used FROM rules WHERE business_id=? AND field='payee' AND op='equals' AND pattern=? COLLATE NOCASE", c.bid, from)) c.need('manage_rules');
  tx(() => {
    run('UPDATE transactions SET payee=? WHERE business_id=? AND payee = ? COLLATE NOCASE', to, c.bid, from);
    // Remember it, so the next statement uses the new name too.
    for (const bp of new Set(rows.map((r) => r.bank_payee).filter(Boolean))) run('INSERT INTO payee_aliases (business_id, bank_payee, payee) VALUES (?,?,?) ON CONFLICT(business_id, bank_payee) DO UPDATE SET payee=excluded.payee', c.bid, bp, to);
    run('UPDATE payee_aliases SET payee=? WHERE business_id=? AND payee = ? COLLATE NOCASE', to, c.bid, from);
    run("UPDATE rules SET pattern=? WHERE business_id=? AND field='payee' AND op='equals' AND pattern = ? COLLATE NOCASE", to, c.bid, from);
    logActivity(c.bid, 'payee', `Renamed payee “${from}” to “${to}” (${plural(rows.length, 'transaction')})`);
  });
  return { ok: true, renamed: rows.length };
});

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------
const FIELDS = ['payee', 'description', 'method']; const OPS = ['contains', 'equals', 'starts', 'regex']; const DIRS = ['any', 'in', 'out'];
function ruleFromBody(bid, b) {
  const pattern = text(b.pattern, 200);
  if (!pattern) bad('Enter the text to match.');
  const op = OPS.includes(b.op) ? b.op : 'contains';
  if (op === 'regex') { try { new RegExp(pattern); } catch { bad('That pattern is not a valid regular expression.'); } }
  const categoryId = validCategory(bid, b.category_id) || bad('Choose a category.');
  return [FIELDS.includes(b.field) ? b.field : 'payee', op, pattern, DIRS.includes(b.direction) ? b.direction : 'any', categoryId, b.needs_review ? 1 : 0, text(b.note, 200), Number.isFinite(Number(b.priority)) && b.priority !== '' && b.priority != null ? Math.round(Number(b.priority)) : 50];
}
const theRule = (c) => get('SELECT * FROM rules WHERE id=? AND business_id=?', Number(c.params.id) || 0, c.bid) || bad('Rule not found', 404);

onB('GET', '/rules', (c) => all(`SELECT r.*, c.name category_name, (SELECT COUNT(*) FROM transactions t WHERE t.rule_id = r.id) hits
  FROM rules r LEFT JOIN categories c ON c.id=r.category_id WHERE r.business_id=? ORDER BY r.priority DESC, r.id DESC`, c.bid));
onB('POST', '/rules', async (c) => {
  const v = ruleFromBody(c.bid, await c.json());
  return tx(() => {
    const id = Number(run('INSERT INTO rules (business_id, field, op, pattern, direction, category_id, needs_review, note, priority) VALUES (?,?,?,?,?,?,?,?,?)', c.bid, ...v).lastInsertRowid);
    const changed = c.can('edit_transactions') ? recategorize(c.bid) : 0;
    logActivity(c.bid, 'rule', `Added a rule: ${v[0]} ${v[1]} “${v[2]}” → ${catName(v[4])} (${plural(changed, 'transaction')} updated)`);
    return { id, changed };
  });
});
onB('PATCH', '/rules/:id', async (c) => {
  const r = theRule(c); const v = ruleFromBody(c.bid, { ...r, ...(await c.json()) });
  return tx(() => {
    run('UPDATE rules SET field=?, op=?, pattern=?, direction=?, category_id=?, needs_review=?, note=?, priority=? WHERE id=?', ...v, r.id);
    const changed = c.can('edit_transactions') ? recategorize(c.bid) : 0;
    logActivity(c.bid, 'rule', `Changed the rule for “${v[2]}” (${plural(changed, 'transaction')} updated)`);
    return { id: r.id, changed };
  });
});
onB('DELETE', '/rules/:id', (c) => {
  const r = theRule(c);
  return tx(() => {
    run('DELETE FROM rules WHERE id=?', r.id);
    const changed = c.can('edit_transactions') ? recategorize(c.bid) : 0;
    logActivity(c.bid, 'rule', `Deleted the rule for “${r.pattern}” (${plural(changed, 'transaction')} updated)`);
    return { ok: true, changed };
  });
});
onB('POST', '/rules/apply', (c) => {
  c.need('edit_transactions');
  return { changed: tx(() => recategorize(c.bid)) };
});

// ---------------------------------------------------------------------------
// Documents (statements)
// ---------------------------------------------------------------------------
registerDocumentLibrary(onB, file);
const theStatement = (c) => get('SELECT * FROM statements WHERE id=? AND business_id=?', Number(c.params.id) || 0, c.bid) || bad('Document not found', 404);

onB('GET', '/documents', (c) => {
  const gaps = continuity(c.bid);
  return all('SELECT s.*, a.name account_name, a.last4 account_last4 FROM statements s LEFT JOIN accounts a ON a.id=s.account_id WHERE s.business_id=? ORDER BY s.period_start DESC, s.id DESC', c.bid)
    .map(({ checks_json: checks, sha256: _sha, stored_name: _stored, ...s }) => ({ ...s, display_name: s.display_name ?? s.filename, checks: JSON.parse(checks || '[]'), gap: gaps[s.id] || null }));
});
onB('POST', '/documents', async (c) => {
  const filename = text(c.q.get('filename') || 'statement', 200).replace(/[\\/\u0000-\u001f]/g, '_') || 'statement';
  const target = uploadDestination(c);
  const bytes = await c.raw();
  target.check();
  if (!bytes.length) bad('The file is empty.');
  try { return await importStatement(c.bid, filename, bytes, { checkAccess: target.check, folderId: target.id, accountId: Number(c.q.get('account')) || null, flip: c.q.get('flip') === '1', reviewAll: c.q.get('reviewAll') === '1' }); }
  catch (e) { if (e instanceof ImportError) bad(e.message, 422); throw e; }
});
onB('GET', '/documents/:id/file', async (c) => {
  const s = theStatement(c);
  const buf = await readFile(join(UPLOAD_DIR, String(c.bid), s.stored_name)).catch(() => bad('The original file is no longer on this computer.', 404));
  c.authorizeBusiness();
  const ext = extname(s.stored_name);
  return file(buf, MIME[ext] || 'application/octet-stream', s.display_name || s.filename, ext === '.pdf');
});
onB('DELETE', '/documents/:id', (c) => {
  const s = theStatement(c);
  // Its beginning balance may be the account's opening balance, which is part of the closed numbers too.
  assertOpen(c.business, get('SELECT MIN(date) d FROM transactions WHERE statement_id=?', s.id).d, s.beginning_balance != null ? s.period_start : null);
  deleteStatement(c.bid, s.id);
});

// ---------------------------------------------------------------------------
// Journal entries
// ---------------------------------------------------------------------------
onB('GET', '/journal', (c) => {
  const lines = all(`SELECT jl.*, CASE jl.kind WHEN 'category' THEN (SELECT name FROM categories WHERE id=jl.ref_id) ELSE (SELECT name FROM accounts WHERE id=jl.ref_id) END name
    FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.business_id=? ORDER BY jl.id`, c.bid);
  return all('SELECT * FROM journal_entries WHERE business_id=? ORDER BY date DESC, id DESC', c.bid).map((e) => ({ ...e, lines: lines.filter((l) => l.entry_id === e.id) }));
});
onB('POST', '/journal', async (c) => {
  const b = await c.json();
  if (!isDate(b.date)) bad('Choose a date.');
  assertOpen(c.business, b.date);
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 100)
    .map((l) => ({ kind: l.kind === 'account' ? 'account' : 'category', ref_id: Number(l.ref_id) || 0, debit: Math.abs(cents(l.debit || 0)), credit: Math.abs(cents(l.credit || 0)) }))
    .filter((l) => l.ref_id && (l.debit || l.credit));
  if (lines.length < 2) bad('A journal entry needs at least two lines.');
  const d = lines.reduce((s, l) => s + l.debit, 0); const cr = lines.reduce((s, l) => s + l.credit, 0);
  if (d !== cr) bad(`Debits (${money(d)}) must equal credits (${money(cr)}).`);
  for (const l of lines) if (!get(`SELECT id FROM ${l.kind === 'account' ? 'accounts' : 'categories'} WHERE id=? AND business_id=?`, l.ref_id, c.bid)) bad('One of the lines points to an account that no longer exists.');
  const id = tx(() => {
    const eid = Number(run('INSERT INTO journal_entries (business_id, date, memo) VALUES (?,?,?)', c.bid, b.date, text(b.memo, 300)).lastInsertRowid);
    for (const l of lines) run('INSERT INTO journal_lines (entry_id, kind, ref_id, debit, credit) VALUES (?,?,?,?,?)', eid, l.kind, l.ref_id, l.debit, l.credit);
    logActivity(c.bid, 'journal', `Added a journal entry for ${dollars(d)} on ${shortDate(b.date)}${b.memo ? `: ${text(b.memo, 120)}` : ''}`);
    return eid;
  });
  return { id };
});
onB('DELETE', '/journal/:id', (c) => {
  const e = get('SELECT * FROM journal_entries WHERE id=? AND business_id=?', Number(c.params.id) || 0, c.bid) || bad('Journal entry not found', 404);
  assertOpen(c.business, e.date);
  tx(() => { run('DELETE FROM journal_entries WHERE id=?', e.id); logActivity(c.bid, 'journal', `Deleted the journal entry of ${shortDate(e.date)}${e.memo ? `: ${e.memo}` : ''}`); });
});

// ---------------------------------------------------------------------------
// Reports and exports
// ---------------------------------------------------------------------------
function reportRange(q) {
  const to = isDate(q.get('to')) ? q.get('to') : today();
  const from = isDate(q.get('from')) ? q.get('from') : `${to.slice(0, 4)}-01-01`;
  const group = ['month', 'quarter', 'year', 'total'].includes(q.get('group')) ? q.get('group') : 'month';
  if (from > to) bad('The start date is after the end date.');
  if (Number(to.slice(0, 4)) - Number(from.slice(0, 4)) > 30) bad('Choose a shorter period.');
  return { from, to, group };
}
const centsRow = (label, vals, indent = 0) => [csvCell(`${'  '.repeat(indent)}${label}`), ...vals.map(money)].join(',');

const draftCsv = (bid) => { const n = get('SELECT COUNT(*) n FROM transactions WHERE business_id=? AND needs_review=1', bid).n; return n ? csvCell(`Draft: ${n} transactions still need review`) : ''; };
function pnlCsv(b, r) {
  const L = [csvCell(b.name), 'Profit & Loss', `${r.from} to ${r.to} (cash basis)`, draftCsv(b.id), '', ['', ...r.columns.map((c) => csvCell(c.label)), 'Total'].join(',')];
  const sec = (key, label) => {
    L.push(csvCell(label));
    for (const row of r.sections[key].rows) { L.push(centsRow(row.name, row.values, 1)); for (const ch of row.children) L.push(centsRow(ch.name, ch.values, 2)); }
    L.push(centsRow(`Total ${label}`, r.sections[key].total));
  };
  sec('income', 'Income'); sec('cogs', 'Cost of Goods Sold'); L.push(centsRow('Gross Profit', r.grossProfit));
  sec('expense', 'Expenses'); L.push(centsRow('Net Operating Income', r.netOperatingIncome));
  sec('other_income', 'Other Income'); sec('other_expense', 'Other Expenses');
  L.push(centsRow('Net Other Income', r.netOtherIncome), centsRow('Net Income', r.netIncome));
  return L.join('\n');
}
function bsCsv(b, r) {
  const L = [csvCell(b.name), 'Balance Sheet', `As of ${r.asof} (cash basis)`, draftCsv(b.id), ...(r.unresolved?.length ? ['Unresolved transfers or card balances remain'] : []), '', ['', ...r.dates].join(','), 'Assets', '  Bank Accounts'];
  for (const x of r.assets.bank) L.push(centsRow(x.name, x.values, 2));
  L.push(centsRow('Total Bank Accounts', r.assets.totalBank, 1));
  if (r.assets.other.length) { L.push('  Other Assets'); for (const x of r.assets.other) L.push(centsRow(x.name, x.values, 2)); L.push(centsRow('Total Other Assets', r.assets.totalOther, 1)); }
  L.push(centsRow('Total Assets', r.assets.total), 'Liabilities and Equity', '  Liabilities');
  for (const x of r.liabilities.rows) L.push(centsRow(x.name, x.values, 2));
  L.push(centsRow('Total Liabilities', r.liabilities.total, 1), '  Equity');
  for (const x of r.equity.rows) L.push(centsRow(x.name, x.values, 2));
  L.push(centsRow('Total Equity', r.equity.total, 1), centsRow('Total Liabilities and Equity', r.totalLiabilitiesAndEquity));
  return L.join('\n');
}

onB('GET', '/overview', (c) => overview(c.bid, today(), { includeBackup: c.user.role === 'accountant' }));
onB('GET', '/reports/pnl', (c) => {
  const r = profitAndLoss(c.bid, reportRange(c.q));
  return c.q.get('format') === 'csv' ? file(pnlCsv(c.business, r), MIME['.csv'], `${c.business.name} - Profit and Loss ${r.from} to ${r.to}.csv`) : r;
});
onB('GET', '/reports/balance-sheet', (c) => {
  const asof = isDate(c.q.get('asof')) ? c.q.get('asof') : today();
  let columns = [];
  if (c.q.get('group') === 'month' || c.q.get('group') === 'quarter') {
    const from = isDate(c.q.get('from')) && c.q.get('from') <= asof ? c.q.get('from') : `${asof.slice(0, 4)}-01-01`;
    if (Number(asof.slice(0, 4)) - Number(from.slice(0, 4)) > 10) bad('Choose a shorter period.');
    columns = buildColumns(from, asof, c.q.get('group')).map((x) => x.to);
  }
  const r = balanceSheet(c.bid, { asof, columns });
  return c.q.get('format') === 'csv' ? file(bsCsv(c.business, r), MIME['.csv'], `${c.business.name} - Balance Sheet ${asof}.csv`) : r;
});
onB('GET', '/reports/cashflow', (c) => cashFlow(c.bid, reportRange(c.q)));
onB('GET', '/reports/workbook', (c) => {
  const { from, to } = reportRange(c.q);
  return file(xlsx(workbook(c.bid, { from, to })), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${c.business.name} - Books ${from} to ${to}.xlsx`);
});
onB('GET', '/export/transactions.csv', (c) => {
  const { w, p, cat } = txnFilters(c.bid, c.q);
  const rows = all(`SELECT l.date, t.payee, t.description, c.name category_name, pc.name parent_name, c.type category_type, a.name account_name, a.last4 account_last4, l.amount, t.needs_review, t.note, l.split_id
    FROM transactions t JOIN ledger l ON l.txn_id = t.id JOIN accounts a ON a.id=t.account_id LEFT JOIN categories c ON c.id=l.category_id LEFT JOIN categories pc ON pc.id=c.parent_id
    WHERE ${w.join(' AND ')}${cat ? ` AND ${cat.sql}` : ''} ORDER BY l.date, t.statement_id, t.seq, t.id, l.split_id`, ...p, ...(cat ? cat.params : []));
  const body = rows.map((t) => [t.date, csvCell(t.payee), csvCell(t.description), csvCell(t.category_name ? (t.parent_name ? `${t.parent_name}: ${t.category_name}` : t.category_name) : 'Uncategorized'),
    t.category_type ? TYPE_LABELS[t.category_type] : '', csvCell(`${t.account_name}${t.account_last4 ? ` ${t.account_last4}` : ''}`), money(t.amount), t.needs_review ? 'yes' : '', t.split_id ? 'yes' : '', csvCell(t.note)].join(','));
  return file(['Date,Payee,Description,Category,Report section,Account,Amount,Needs review,Split line,Note', ...body].join('\n'), MIME['.csv'], `${c.business.name} - Transactions.csv`);
});
onB('GET', '/activity', (c) => {
  const limit = Math.min(Math.max(Number(c.q.get('limit')) || 200, 1), 1000); const offset = Math.max(Number(c.q.get('offset')) || 0, 0);
  return { rows: all('SELECT id, at, kind, summary, actor FROM activity WHERE business_id=? ORDER BY id DESC LIMIT ? OFFSET ?', c.bid, limit, offset), total: get('SELECT COUNT(*) n FROM activity WHERE business_id=?', c.bid).n };
});

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------
on('GET', '/api/backups', () => ({ dir: BACKUP_DIR, backups: listBackups() }));
on('POST', '/api/backups', () => { const b = createBackup('manual'); dirty = false; return b; }, { quiet: true });
on('POST', '/api/backups/restore', async (c) => {
  const { name } = await c.json();
  // Restoring swaps the whole database: not while the assistant is in the middle of changing it.
  if (assistant?.busy()) bad('The assistant is still working. Wait for it to finish, or stop it, and then restore.', 409);
  let r;
  try { r = restoreBackup(String(name || '')); } catch (e) { bad(e.message); }
  // An older backup may predate the current payee reader and rule links: bring it up to date.
  refreshPayees(); relinkRules();
  // The restored books do not know they were restored: leave a trace in every business.
  const when = new Date(r.restored.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  for (const b of all('SELECT id FROM businesses')) logActivity(b.id, 'settings', `Restored the books from the backup of ${when}`);
  return r;
});
on('GET', '/api/backups/download', () => file(fullBackupZip(), 'application/zip', `Nexgen_accounting backup ${today()}.zip`));
on('POST', '/api/quit', () => { setTimeout(() => shutdown('quit requested from the app'), 150); return { ok: true }; }, { quiet: true });

// ---------------------------------------------------------------------------
// AI assistant
// ---------------------------------------------------------------------------
assistant = registerAssistant({ on, onB, bad, callApi, changes: () => changeCount, STREAMED, SECURITY, today });

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    const publicHost = PUBLIC_ORIGIN && new URL(PUBLIC_ORIGIN).host;
    if (HOST === '127.0.0.1' && !LOCAL_HOSTS.includes(host) && req.headers.host !== publicHost) bad('Forbidden', 403);
    const origin = req.headers.origin;
    // The reverse proxy may preserve the public Host or replace it with localhost.
    const expectedOrigin = PUBLIC_ORIGIN || ('http://' + req.headers.host);
    if (origin && req.method !== 'GET' && origin !== expectedOrigin) bad('Forbidden', 403);

    if (url.pathname.startsWith('/api/')) {
      // Browsers say where a request comes from. Another site must not reach the books, not even to read or to trigger a download.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') bad('Forbidden', 403);
      return await api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') bad('Not found', 404);
    let p = normalize(decodeURIComponent(url.pathname));
    if (p === '/' || !extname(p)) p = '/index.html';
    const full = join(PUBLIC, p);
    if (!full.startsWith(PUBLIC + '/')) bad('Forbidden', 403);
    const ext = extname(full).toLowerCase();
    if (ext === '.mp4') {
      if (!/^\/learn\/[a-z0-9][a-z0-9_-]*\.mp4$/i.test(p) || !await streamLessonVideo(req, res, full, SECURITY)) bad('Not found', 404);
      return;
    }
    const buf = await readFile(full).catch(() => null);
    if (!buf) bad('Not found', 404);
    send(res, 200, buf, { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' });
  } catch (e) {
    if (!e.status || e.status >= 500) console.error(new Date().toISOString(), req.method, req.url, e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong inside the app. Nothing was changed. If it keeps happening, restart Nexgen_accounting.' });
    else res.end();
  }
});

let stopping = false;
async function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  console.log(`Stopping Nexgen_accounting (${reason}).`);
  server.close();
  await Promise.race([agentScheduler.stop(), new Promise(resolve=>setTimeout(resolve,2000))]);
  try { if (dirty) createBackup('auto'); } catch (e) { console.error('Backup on exit failed:', e.message); }
  closeDb();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('interrupted'));
process.on('SIGTERM', () => shutdown('terminated'));
process.on('uncaughtException', (e) => console.error(new Date().toISOString(), 'Unexpected error:', e));
process.on('unhandledRejection', (e) => console.error(new Date().toISOString(), 'Unexpected error:', e));

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Nexgen_accounting is probably running already: open http://localhost:${PORT}`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  agentScheduler.start();
  // Housekeeping that should never block the app from starting.
  try {
    refreshPayees();
    relinkRules();
    run('DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT 20000)');
    const last = lastBackup(); const hasData = get('SELECT COUNT(*) n FROM businesses').n > 0;
    if (hasData && (!last || Date.now() - Date.parse(last.createdAt) > 12 * 3600e3)) createBackup('startup');
  } catch (e) { console.error('Startup housekeeping failed:', e.message); }
  console.log(`Nexgen_accounting ${VERSION} running at http://localhost:${PORT} (data in ${DATA_DIR})`);
});

// A fresh copy every few hours while there are unsaved changes.
setInterval(() => {
  try {
    const last = lastBackup();
    if (dirty && (!last || Date.now() - Date.parse(last.createdAt) > 4 * 3600e3)) { createBackup('auto'); dirty = false; }
  } catch (e) { console.error('Automatic backup failed:', e.message); }
}, 15 * 60e3).unref();
