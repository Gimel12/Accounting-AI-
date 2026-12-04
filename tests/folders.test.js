// Document organization, client privileges and file recovery through the HTTP API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';

const s = await startServer();
test.after(() => s.stop());

const CSV = 'Date,Description,Amount\n2026-05-04,Sample payment,25.00\n';
const filePermissions = ['organize_documents', 'upload_files', 'upload_documents', 'delete_documents'];

function ok(response) {
  assert.equal(response.status, 200, response.data?.error);
  return response.data;
}

async function business(session, name) {
  const { id } = ok(await session.post('/businesses', { name }));
  return { id, path: '/b/' + id };
}

async function folder(session, book, name, parent = null) {
  return ok(await session.post(book.path + '/folders', { name, parent_id: parent }));
}

function upload(session, book, name, bytes, folderId, route = 'files') {
  const query = new URLSearchParams({ filename: name });
  if (folderId != null) query.set('folder_id', folderId);
  return session.call(book.path + '/' + route + '?' + query, { method: 'POST', body: bytes });
}

async function client(session, username, book, permissions) {
  const password = randomBytes(24).toString('base64url');
  const { id } = ok(await session.post('/access/users', {
    username, password, grants: [{ business_id: book.id, permissions }],
  }));
  const profile = session.session();
  ok(await profile.login(username, password));
  ok(await profile.post('/auth/password', { password: randomBytes(24).toString('base64url') }));
  return {
    profile, id,
    setPermissions: (permissions) => session.patch('/access/users/' + id, { grants: [{ business_id: book.id, permissions }] }),
  };
}

test('folders nest and move, enforce unique sibling names and stay intact on invalid operations', async () => {
  const book = await business(s, 'Folder hierarchy');
  const reports = await folder(s, book, 'Reports');
  const archive = await folder(s, book, 'Archive');
  const year = await folder(s, book, '2026', reports.id);
  const quarter = await folder(s, book, 'Q1', year.id);
  const otherYear = await folder(s, book, '2026', archive.id);
  const path = book.path + '/folders';
  assert.equal((await s.post(path, { name: 'reports' })).status, 409);
  assert.equal((await s.patch(path + '/' + archive.id, { name: 'REPORTS' })).status, 409);
  assert.equal((await s.patch(path + '/' + reports.id, { parent_id: quarter.id })).status, 409);
  assert.equal((await s.patch(path + '/' + year.id, { parent_id: year.id })).status, 409);
  assert.equal((await s.patch(path + '/' + year.id, { parent_id: archive.id })).status, 409);
  assert.equal((await s.del(path + '/' + reports.id)).status, 409);
  let folders = ok(await s.call(path));
  assert.equal(folders.find(f => f.id === reports.id).parent_id, null);
  assert.equal(folders.find(f => f.id === year.id).parent_id, reports.id);
  assert.equal(folders.find(f => f.id === quarter.id).parent_id, year.id);
  assert.equal(folders.find(f => f.id === otherYear.id).parent_id, archive.id);

  ok(await s.patch(path + '/' + year.id, { name: 'Current year', parent_id: archive.id }));
  ok(await s.del(path + '/' + reports.id));
  ok(await s.patch(path + '/' + quarter.id, { parent_id: null }));
  folders = ok(await s.call(path));
  assert.deepEqual(folders.filter(f => f.parent_id === archive.id).map(f => f.name).sort(), ['2026', 'Current year']);
  assert.equal(folders.find(f => f.id === quarter.id).parent_id, null);
  assert.ok(!folders.some(f => f.id === reports.id));
});

test('supporting uploads retain original bytes and cannot create transactions or statement records', async () => {
  const book = await business(s, 'Client evidence');
  const bills = await folder(s, book, 'Bills');
  const binary = randomBytes(1024 * 1024 + 131); // crosses chunk boundaries
  const stored = ok(await upload(s, book, 'evidence.bin', binary, bills.id));
  const CSVasFile = ok(await upload(s, book, 'bank.csv', CSV, bills.id));
  const empty = ok(await upload(s, book, 'empty.txt', new Uint8Array(0)));
  const duplicate = ok(await upload(s, book, 'evidence.bin', Buffer.from('a different file'), bills.id));
  assert.notEqual(stored.id, duplicate.id);
  assert.equal(stored.folder_id, bills.id);
  assert.equal(stored.size_bytes, binary.length);
  assert.equal(empty.size_bytes, 0);
  assert.deepEqual(ok(await s.call(book.path + '/documents')), []);
  assert.deepEqual(ok(await s.call(book.path + '/accounts')), []);
  assert.equal(ok(await s.call(book.path + '/transactions')).total, 0);
  const downloaded = await s.call(book.path + '/files/' + stored.id + '/file');
  assert.deepEqual(ok(downloaded), binary);
  assert.match(downloaded.headers.get('content-disposition'), /^attachment;/i);
  assert.equal((await s.del(book.path + '/folders/' + bills.id)).status, 409);
  const metadata = ok(await s.patch(book.path + '/files/' + stored.id, { name: 'Vendor invoice.bin', folder_id: null }));
  assert.equal(metadata.filename, 'evidence.bin');
  assert.equal(metadata.display_name, 'Vendor invoice.bin');
  assert.equal(metadata.folder_id, null);
  assert.equal(ok(await s.call(book.path + '/files')).length, 4);
  assert.deepEqual(ok(await s.call(book.path + '/files/' + stored.id + '/file')), binary);
  assert.equal(ok(await s.call(book.path + '/transactions')).total, 0);

  // Importing identical bytes explicitly creates a bank statement, independent of supporting files.
  const imported = ok(await upload(s, book, 'bank.csv', CSV, bills.id, 'documents'));
  assert.equal(imported.added, 1);
  const [statement] = ok(await s.call(book.path + '/documents'));
  assert.equal(statement.folder_id, bills.id);
  assert.equal(statement.filename, 'bank.csv');
  const before = ok(await s.call(book.path + '/transactions')).rows;
  ok(await s.patch(book.path + '/documents/' + statement.id, { name: 'May activity.csv', folder_id: null }));
  assert.equal(ok(await s.call(book.path + '/documents'))[0].display_name, 'May activity.csv');
  assert.deepEqual(ok(await s.call(book.path + '/transactions')).rows, before);
  assert.deepEqual(Buffer.from(ok(await s.call(book.path + '/documents/' + statement.id + '/file'))), Buffer.from(CSV));
  ok(await s.del(book.path + '/files/' + CSVasFile.id));
  assert.deepEqual(ok(await s.call(book.path + '/transactions')).rows, before);
});

test('file upload, bank import, organization and deletion are independently assignable', async () => {
  const book = await business(s, 'Independent privileges');
  const { profile, setPermissions } = await client(s, 'document-client', book, []);
  const home = await folder(s, book, 'Home');
  const f = ok(await upload(s, book, 'README.txt', 'example', home.id));
  const files = book.path + '/files';
  const folders = book.path + '/folders';
  assert.equal(ok(await profile.call(files))[0].id, f.id);
  assert.equal(ok(await profile.call(folders))[0].id, home.id);
  assert.equal((await profile.call(files + '/' + f.id + '/file')).status, 200);
  assert.equal((await profile.post(folders, { name: 'Draft' })).status, 403);
  assert.equal((await upload(profile, book, 'one.csv', CSV, home.id)).status, 403);
  assert.equal((await upload(profile, book, 'one.csv', CSV, home.id, 'documents')).status, 403);
  ok(await setPermissions(['upload_files']));
  const uploaded = ok(await upload(profile, book, 'one.csv', CSV, home.id));
  assert.equal((await upload(profile, book, 'one.csv', CSV, home.id, 'documents')).status, 403);
  assert.equal((await profile.patch(files + '/' + uploaded.id, { name: 'changed.csv' })).status, 403);
  assert.equal((await profile.del(files + '/' + uploaded.id)).status, 403);
  ok(await setPermissions(['upload_documents']));
  const imported = ok(await upload(profile, book, 'one.csv', CSV, home.id, 'documents'));
  assert.equal((await upload(profile, book, 'two.csv', CSV, home.id)).status, 403);
  ok(await setPermissions(['organize_documents']));
  const target = await folder(profile, book, 'Destination');
  ok(await profile.patch(files + '/' + uploaded.id, { name: 'Moved.csv', folder_id: target.id }));
  ok(await profile.patch(book.path + '/documents/' + imported.statementId, { folder_id: target.id }));
  const temporary = await folder(profile, book, 'Empty');
  ok(await profile.del(folders + '/' + temporary.id));
  assert.equal((await profile.del(files + '/' + uploaded.id)).status, 403);
  assert.equal((await upload(profile, book, 'two.csv', CSV, home.id)).status, 403);
  ok(await setPermissions(['delete_documents']));
  assert.equal((await profile.patch(files + '/' + f.id, { name: 'new.txt' })).status, 403);
  assert.equal((await profile.del(folders + '/' + home.id)).status, 403);
  ok(await profile.del(files + '/' + uploaded.id));
  ok(await profile.del(book.path + '/documents/' + imported.statementId));
  assert.equal(ok(await s.call(book.path + '/transactions')).total, 0);
});

test('folders, supporting bytes and statement organization stay within the assigned business', async () => {
  const first = await business(s, 'First isolated cabinet');
  const second = await business(s, 'Second isolated cabinet');
  const ownFolder = await folder(s, first, 'Receipts');
  const otherFolder = await folder(s, second, 'Other receipts');
  const mine = ok(await upload(s, first, 'mine.bin', Buffer.from([1, 2, 3]), ownFolder.id));
  const theirs = ok(await upload(s, second, 'private.bin', Buffer.from([4, 5, 6]), otherFolder.id));
  const statement = ok(await upload(s, first, 'activity.csv', CSV, ownFolder.id, 'documents'));
  const otherStatement = ok(await upload(s, second, 'activity.csv', CSV, otherFolder.id, 'documents'));
  const { profile } = await client(s, 'cabinet-client', first, filePermissions);
  assert.deepEqual(ok(await profile.call(first.path + '/folders')).map(f => f.id), [ownFolder.id]);
  assert.deepEqual(ok(await profile.call(first.path + '/files')).map(f => f.id), [mine.id]);
  for (const path of ['/folders', '/files', '/files/' + theirs.id + '/file', '/documents/' + otherStatement.statementId + '/file']) {
    assert.equal((await profile.call(second.path + path)).status, 404);
  }
  assert.equal((await profile.call(first.path + '/files/' + theirs.id + '/file')).status, 404);
  assert.equal((await profile.patch(first.path + '/files/' + theirs.id, { name: 'changed' })).status, 404);
  assert.equal((await profile.del(first.path + '/files/' + theirs.id)).status, 404);
  const conflictingDestination = { name: 'changed', folder_id: otherFolder.id };
  assert.equal((await profile.patch(first.path + '/files/' + mine.id, conflictingDestination)).status, 404);
  assert.equal((await profile.patch(first.path + '/documents/' + statement.statementId, conflictingDestination)).status, 404);
  assert.equal((await profile.patch(first.path + '/folders/' + ownFolder.id, { name: 'changed', parent_id: otherFolder.id })).status, 404);
  assert.equal((await upload(profile, first, 'orphan.bin', Buffer.from([0]), otherFolder.id)).status, 404);
  assert.equal((await upload(profile, first, 'orphan.csv', CSV, otherFolder.id, 'documents')).status, 404);
  const [unchangedFile] = ok(await profile.call(first.path + '/files'));
  const [unchangedStatement] = ok(await profile.call(first.path + '/documents'));
  assert.equal(unchangedFile.display_name, 'mine.bin');
  assert.equal(unchangedFile.folder_id, ownFolder.id);
  assert.equal(unchangedStatement.display_name, 'activity.csv');
  assert.equal(unchangedStatement.folder_id, ownFolder.id);
  assert.equal(ok(await profile.call(first.path + '/folders'))[0].name, 'Receipts');
  assert.equal(ok(await profile.call(first.path + '/transactions')).total, 1);
  assert.deepEqual(ok(await s.call(second.path + '/files/' + theirs.id + '/file')), Buffer.from([4, 5, 6]));
});

test('restoring a snapshot recovers deleted supporting bytes and their original folder', async () => {
  const book = await business(s, 'Snapshot recovery');
  const receipts = await folder(s, book, 'Receipts');
  const binary = randomBytes(300_000);
  const saved = ok(await upload(s, book, 'receipt.bin', binary, receipts.id));
  ok(await s.patch(book.path + '/files/' + saved.id, { name: 'Fuel receipt.bin' }));
  const snapshot = ok(await s.post('/backups'));
  ok(await s.del(book.path + '/files/' + saved.id));
  ok(await s.del(book.path + '/folders/' + receipts.id));
  assert.equal((await s.call(book.path + '/files/' + saved.id + '/file')).status, 404);
  ok(await s.post('/backups/restore', { name: snapshot.name }));
  const [file] = ok(await s.call(book.path + '/files'));
  assert.equal(file.filename, 'receipt.bin');
  assert.equal(file.display_name, 'Fuel receipt.bin');
  assert.equal(file.folder_id, receipts.id);
  assert.equal(ok(await s.call(book.path + '/folders'))[0].name, 'Receipts');
  assert.deepEqual(ok(await s.call(book.path + '/files/' + file.id + '/file')), binary);
});

test('a fresh installation can recover a ZIP with folders, supporting files and original statements', async () => {
  const book = await business(s, 'Portable backup');
  const parent = await folder(s, book, 'Archive');
  const target = await folder(s, book, 'Current', parent.id);
  const payload = randomBytes(600_013);
  const file = ok(await upload(s, book, 'backup.bin', payload, target.id));
  const statement = ok(await upload(s, book, 'main.csv', CSV, target.id, 'documents'));
  const zip = ok(await s.call('/backups/download'));
  const path = join(s.data, 'file-recovery-check.zip');
  writeFileSync(path, zip);
  let fresh = await startServer();
  const freshDir = fresh.data;
  try {
    await fresh.stop({ keep: true });
    fresh = null;
    // Keep the fresh installation's own login database and restore only exported content.
    execFileSync('unzip', ['-oq', path, '-d', freshDir]);
    fresh = await startServer({ data: freshDir });
    const [recovered] = ok(await fresh.call(book.path + '/files'));
    assert.equal(recovered.id, file.id);
    assert.equal(recovered.folder_id, target.id);
    assert.equal(ok(await fresh.call(book.path + '/folders')).find(f => f.id === target.id).parent_id, parent.id);
    assert.deepEqual(ok(await fresh.call(book.path + '/files/' + file.id + '/file')), payload);
    assert.deepEqual(Buffer.from(ok(await fresh.call(book.path + '/documents/' + statement.statementId + '/file'))), Buffer.from(CSV));
    assert.equal(ok(await fresh.call(book.path + '/transactions')).total, 1);
  } finally {
    if (fresh) await fresh.stop();
    else rmSync(freshDir, { recursive: true, force: true });
  }
});

test('legacy statements stay in the root and only formerly full client grants expand during upgrade', async () => {
  const oldPermissions = ['upload_documents', 'delete_documents', 'edit_transactions', 'manage_categories',
    'manage_rules', 'manage_payees', 'manage_accounts', 'manage_journal'];
  let legacy = await startServer();
  const dir = legacy.data;
  try {
    const book = await business(legacy, 'Legacy business');
    const statement = ok(await legacy.upload(book.id, 'legacy.csv', CSV));
    const expected = ok(await legacy.call(book.path + '/transactions')).rows;
    const full = await client(legacy, 'old-full-client', book, oldPermissions);
    const restricted = await client(legacy, 'old-upload-client', book, ['upload_documents']);
    await legacy.stop({ keep: true });
    legacy = null;
    // Rebuild the v6 schema around real preexisting bank rows. No legacy database file is shipped.
    const books = new DatabaseSync(join(dir, 'cuadra.db'));
    try {
      books.exec(`DROP TABLE supporting_file_chunks; DROP TABLE supporting_files;
        DROP INDEX statements_folder; ALTER TABLE statements DROP COLUMN folder_id;
        ALTER TABLE statements DROP COLUMN display_name; DROP TABLE document_folders;
        PRAGMA user_version=6;`);
    } finally { books.close(); }
    const access = new DatabaseSync(join(dir, 'access.sqlite'));
    try { access.exec('DROP TABLE access_migrations'); } finally { access.close(); }

    legacy = await startServer({ data: dir });
    const [doc] = ok(await legacy.call(book.path + '/documents'));
    assert.equal(doc.folder_id, null);
    assert.equal(doc.display_name, 'legacy.csv');
    assert.equal(doc.id, statement.statementId);
    assert.deepEqual(Buffer.from(ok(await legacy.call(book.path + '/documents/' + doc.id + '/file'))), Buffer.from(CSV));
    assert.deepEqual(ok(await legacy.call(book.path + '/transactions')).rows, expected);
    const users = ok(await legacy.call('/access/users'));
    assert.deepEqual(users.find(u => u.id === full.id).grants[0].permissions.toSorted(), [...oldPermissions, 'organize_documents', 'upload_files'].sort());
    assert.deepEqual(users.find(u => u.id === restricted.id).grants[0].permissions, ['upload_documents']);
    const next = ok(await legacy.upload(book.id, 'next.csv', 'Date,Description,Amount\n2026-06-01,Fresh receipt,12.00\n'));
    assert.equal(next.added, 1);
    assert.equal(ok(await legacy.call(book.path + '/transactions')).total, 2);
    ok(await legacy.patch('/access/users/' + full.id, { grants: [{ business_id: book.id, permissions: oldPermissions }] }));
    await legacy.stop({ keep: true });
    legacy = null;
    legacy = await startServer({ data: dir });
    assert.deepEqual(ok(await legacy.call('/access/users')).find(u => u.id === full.id).grants[0].permissions.toSorted(), oldPermissions.toSorted());
  } finally {
    if (legacy) await legacy.stop();
    else rmSync(dir, { recursive: true, force: true });
  }
});
