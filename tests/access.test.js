// All books and logins below are generated inside a private, disposable app.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashSync } from 'bcryptjs';
import test from 'node:test';
import { ROOT, startServer } from './helpers.js';

const owner = await startServer();
test.after(() => owner.stop());
const password = () => randomBytes(24).toString('base64url');
const cashReceipt = 'Date,Description,Amount\n2026-05-14,Sample sale,25.00\n';

async function createBusiness(name) {
  const response = await owner.post('/businesses', { name });
  assert.equal(response.status, 200);
  return response.data.id;
}

async function createClient(username, grants) {
  const initialPassword = password();
  const saved = await owner.post('/access/users', { username, password: initialPassword, grants });
  assert.ok(saved.status >= 200 && saved.status < 300, saved.data.error);
  const users = await owner.call('/access/users');
  const user = users.data.find((row) => row.username === username);
  assert.equal(user.role, 'client');
  const client = owner.session();
  const login = await client.login(username, initialPassword);
  assert.equal(login.status, 200);
  return { client, id: user.id, initialPassword, login };
}

test('sign-in establishes a private session and logout invalidates its cookie', async () => {
  const visitor = owner.session();
  assert.equal((await visitor.call('/auth/session')).data.user, null);
  assert.equal((await visitor.call('/businesses')).status, 401);
  assert.equal((await visitor.call('/backups/download')).status, 401);
  const { client, login } = await createClient('session-client', []);
  assert.equal((await client.call('/auth/session')).data.user.role, 'client');
  assert.deepEqual((await client.call('/businesses')).data, []);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=(Lax|Strict)/i);
  const previousCookie = client.cookie();
  assert.equal((await client.post('/auth/logout')).status, 200);
  const previous = await visitor.call('/businesses', { headers: { Cookie: previousCookie } });
  assert.equal(previous.status, 401);
});

test('business assignment scopes the switcher, reports, statement files and account management', async () => {
  const assigned = await createBusiness('Assigned test business');
  const other = await createBusiness('Separate test business');
  const { client } = await createClient('read-only-client', [{ business_id: assigned, permissions: [] }]);
  const imported = await owner.upload(other, 'other.csv', cashReceipt);
  assert.equal(imported.status, 200);
  const docId = imported.data.statementId;

  assert.deepEqual((await client.call('/businesses')).data.map((b) => b.id), [assigned]);
  const overview = await client.call(`/b/${assigned}/overview`);
  assert.equal(overview.status, 200);
  assert.ok(overview.data.backup == null, 'practice backup details are accountant-only');
  assert.equal((await client.call(`/b/${assigned}/reports/pnl`)).status, 200);
  for (const path of ['overview', 'transactions', 'reports/pnl', 'export/transactions.csv', `documents/${docId}/file`]) {
    assert.equal((await client.call(`/b/${other}/${path}`)).status, 404, path);
  }
  assert.equal((await client.call(`/b/${assigned}/documents/${docId}/file`)).status, 404);
  for (const path of ['/backups', '/backups/download', '/access/users', '/assistant', `/b/${assigned}/assistant/chats`]) {
    assert.equal((await client.call(path)).status, 403, path);
  }
  assert.equal((await client.post('/businesses', { name: 'Unauthorized business' })).status, 403);
  assert.equal((await client.patch(`/businesses/${assigned}`, { name: 'New name' })).status, 403);
  assert.equal((await client.upload(assigned, 'assigned.csv', cashReceipt)).status, 403);

  for (const path of ['accounts', 'categories', 'journal', 'payees/rename', 'rules', 'transactions', 'review/start']) {
    assert.equal((await client.post(`/b/${assigned}/${path}`)).status, 403, path);
  }
  assert.equal((await owner.call('/businesses')).data.find((b) => b.id === assigned).name, 'Assigned test business');
});

test('editing and uploading can be allowed independently for each business', async () => {
  const books = await createBusiness('Transaction editor');
  const intake = await createBusiness('Statement uploader');
  const grants = [
    { business_id: books, permissions: ['edit_transactions'] },
    { business_id: intake, permissions: ['upload_documents'] },
  ];
  const { client, initialPassword, id } = await createClient('bookkeeper-client', grants);
  await owner.upload(books, 'transactions.csv', cashReceipt);
  const txn = (await client.call(`/b/${books}/transactions`)).data.rows[0];
  const updated = await client.patch(`/b/${books}/transactions/${txn.id}`, { note: 'Verified by client' });
  assert.equal(updated.data.note, 'Verified by client');
  const categories = (await client.call(`/b/${books}/categories`)).data.categories;
  const category = categories.find((c) => c.key === 'sales').id;
  assert.equal((await client.post(`/b/${books}/transactions/bulk`, {
    ids: [txn.id], category_id: category, remember: true,
  })).status, 403);
  assert.deepEqual((await owner.call(`/b/${books}/rules`)).data, []);
  assert.equal((await client.upload(books, 'extra.csv', cashReceipt)).status, 403);

  const upload = await client.upload(intake, 'intake.csv', cashReceipt);
  assert.equal(upload.status, 200);
  assert.equal((await client.del(`/b/${intake}/documents/${upload.data.statementId}`)).status, 403);
  const otherTxn = (await client.call(`/b/${intake}/transactions`)).data.rows[0];
  assert.equal((await client.patch(`/b/${intake}/transactions/${otherTxn.id}`, { note: 'Wrong business' })).status, 403);
  assert.equal((await client.patch(`/b/${books}/transactions/${otherTxn.id}`, { note: 'Wrong transaction' })).status, 404);
  const changed = await owner.patch(`/access/users/${id}`, { grants: [{ business_id: books, permissions: [] }] });
  assert.equal(changed.status, 200);
  const previousSession = await client.patch(`/b/${books}/transactions/${txn.id}`, { note: 'After revoke' });
  assert.ok([401, 403].includes(previousSession.status));
  assert.equal((await client.login('bookkeeper-client', initialPassword)).status, 200);
  assert.deepEqual((await client.call('/businesses')).data.map((b) => b.id), [books]);
  assert.equal((await client.patch(`/b/${books}/transactions/${txn.id}`, { note: 'After revoke' })).status, 403);
  assert.equal((await client.call(`/b/${intake}/documents`)).status, 404);
  assert.equal((await owner.call(`/b/${books}/transactions/${txn.id}`)).data.note, 'Verified by client');
});

test('password changes, an accountant reset and disabling a user revoke previous sessions', async () => {
  const username = 'password-client';
  const { client, id, initialPassword } = await createClient(username, []);
  const secondSession = owner.session();
  assert.equal((await secondSession.login(username, initialPassword)).status, 200);
  const newPassword = password();
  const changed = await client.post('/auth/password', { currentPassword: initialPassword, password: newPassword });
  assert.equal(changed.status, 200);
  assert.equal((await client.call('/businesses')).status, 200);
  assert.equal((await secondSession.call('/businesses')).status, 401);
  assert.equal((await secondSession.login(username, initialPassword)).status, 401);
  assert.equal((await secondSession.login(username, newPassword)).status, 200);
  const temporaryPassword = password();
  assert.equal((await owner.patch(`/access/users/${id}`, { password: temporaryPassword })).status, 200);
  assert.equal((await secondSession.call('/businesses')).status, 401);
  assert.equal((await client.login(username, temporaryPassword)).status, 200);
  assert.equal((await owner.patch(`/access/users/${id}`, { active: false })).status, 200);
  assert.equal((await client.call('/businesses')).status, 401);
  assert.equal((await client.login(username, temporaryPassword)).status, 401);
  assert.equal((await owner.patch(`/access/users/${id}`, { active: true })).status, 200);
  assert.equal((await client.login(username, temporaryPassword)).status, 200);
});

test('a grant cannot move to another business when a backup rolls its numeric ID back', async () => {
  const snapshot = await owner.post('/backups');
  const first = await createBusiness('Post-snapshot client');
  const { client } = await createClient('restore-client', [{ business_id: first, permissions: [] }]);
  assert.equal((await client.call(`/b/${first}/overview`)).status, 200);
  assert.equal((await owner.post('/backups/restore', { name: snapshot.data.name })).status, 200);
  const second = await createBusiness('New business after restore');
  assert.equal(second, first, 'fixture recreates the previous numeric ID');
  assert.deepEqual((await client.call('/businesses')).data, []);
  assert.equal((await client.call(`/b/${second}/overview`)).status, 404);
});

test('the accountant can delegate specific bookkeeping changes without granting practice settings', async () => {
  const bid = await createBusiness('Delegated book maintenance');
  const permissions = ['manage_categories', 'manage_accounts', 'manage_rules', 'manage_payees', 'manage_journal', 'delete_documents'];
  const { client } = await createClient('maintenance-client', [{ business_id: bid, permissions }]);
  const root = `/b/${bid}`;
  const account = await client.post(root + '/accounts', { name: 'Test checking', type: 'checking' });
  assert.equal(account.status, 200);
  const category = await client.post(root + '/categories', { name: 'Test income', type: 'income' });
  assert.equal(category.status, 200);
  const rule = await client.post(root + '/rules', { field: 'payee', op: 'contains', pattern: 'Deposit', category_id: category.data.id });
  assert.equal(rule.status, 200);
  const doc = await owner.upload(bid, 'example.csv', cashReceipt, account.data.id);
  assert.equal(doc.status, 200);
  const [txn] = (await client.call(root + '/transactions')).data.rows;
  // Deleting a populated account or reapplying rules also changes existing transactions.
  assert.equal((await client.del(root + '/accounts/' + account.data.id)).status, 403);
  const savedRule = await client.post(root + '/rules', {
    field: 'payee', op: 'equals', pattern: txn.payee, category_id: category.data.id,
  });
  assert.equal(savedRule.status, 200);
  assert.equal(savedRule.data.changed, 0);
  assert.equal((await client.post(root + '/rules/apply')).status, 403);
  assert.equal((await client.call(root + '/transactions/' + txn.id)).data.category_id, txn.category_id);
  assert.equal((await client.post(root + '/payees/rename', { from: txn.payee, to: 'A customer' })).status, 200);
  const journal = await client.post(root + '/journal', {
    date: '2026-05-15', memo: 'Test entry', lines: [
      { kind: 'account', ref_id: account.data.id, debit: 10 }, { kind: 'category', ref_id: category.data.id, credit: 10 },
    ],
  });
  assert.equal(journal.status, 200);
  assert.equal((await client.del(root + '/documents/' + doc.data.statementId)).status, 200);
  assert.equal((await client.post(root + '/review/start')).status, 403);
  assert.equal((await client.call('/access/users')).status, 403);
});

test('invalid permission updates cannot partially change a client account', async () => {
  const bid = await createBusiness('Grant validation');
  const { id, client } = await createClient('validation-client', [{ business_id: bid, permissions: ['upload_documents'] }]);
  const response = await owner.patch(`/access/users/${id}`, {
    username: 'partial-rename',
    grants: [{ business_id: bid, permissions: ['unknown_permission'] }],
  });
  assert.ok(response.status >= 400 && response.status < 500);
  const users = (await owner.call('/access/users')).data;
  const user = users.find((u) => u.id === id);
  assert.equal(user.username, 'validation-client');
  assert.deepEqual(user.grants.map(({ business_id, permissions }) => ({ business_id, permissions })), [
    { business_id: bid, permissions: ['upload_documents'] },
  ]);
  assert.equal((await client.upload(bid, 'verified.csv', cashReceipt)).status, 200);
});

test('legacy logins keep their roles and their original books after the HTTPS cutover', async (t) => {
  const origin = 'https://accounting.example.test';
  const productionLike = await startServer({ env: { NEXGEN_PUBLIC_ORIGIN: origin } });
  t.after(() => productionLike.stop());
  const books = (await productionLike.post('/businesses', { name: 'Existing files' })).data;
  const ownerPassword = password();
  const clientPassword = password();
  const file = join(productionLike.data, 'synthetic-htpasswd');
  writeFileSync(file, [
    'legacy-owner:' + hashSync(ownerPassword, 4),
    'legacy-client:' + hashSync(clientPassword, 4),
  ].join('\n'), { mode: 0o600 });
  const migrate = () => execFileSync(process.execPath, [
    'server/provision.js', '--data', productionLike.data, 'import-htpasswd', file, 'legacy-owner', 'legacy-client',
  ], { cwd: ROOT, stdio: 'pipe' });
  migrate();
  const legacyOwner = productionLike.session();
  const signedIn = await legacyOwner.call('/auth/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'legacy-owner', password: ownerPassword }),
  });
  assert.equal(signedIn.status, 200);
  const wrongOrigin = await legacyOwner.call('/businesses', {
    method: 'POST', headers: { Origin: 'https://elsewhere.example.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Untrusted origin' }),
  });
  assert.equal(wrongOrigin.status, 403);
  const cookie = signedIn.headers.get('set-cookie');
  assert.match(cookie, /^__Host-nexgen_session=/);
  assert.match(cookie, /; Secure(?:;|$)/i);
  assert.match(cookie, /; Path=\/(?:;|$)/i);
  assert.equal((await legacyOwner.call('/auth/session')).data.user.role, 'accountant');
  const next = (await legacyOwner.post('/businesses', { name: 'New client books' })).data;
  migrate();
  const legacyClient = productionLike.session();
  assert.equal((await legacyClient.login('legacy-client', clientPassword)).status, 200);
  assert.deepEqual((await legacyClient.call('/businesses')).data.map(b => b.id), [books.id]);
  assert.equal((await legacyClient.call('/auth/session')).data.user.role, 'client');
  assert.equal((await legacyClient.call(`/b/${next.id}/overview`)).status, 404);
});
