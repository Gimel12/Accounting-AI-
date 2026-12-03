import { Readable } from 'node:stream';
import { createBackup } from './backup.js';
import { all, get, run, tx, logActivity } from './db.js';

const CHUNK_BYTES = 256 * 1024;
const FILE_METADATA = 'id,filename,display_name,folder_id,size_bytes,created_at';
const FOLDER_METADATA = 'id,name,parent_id,created_at';

function problem(status, message) { throw Object.assign(new Error(message), { status }); }
function itemName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 200 || !name.isWellFormed() || name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name)) {
    problem(400, 'Enter a name of up to 200 characters without slashes or control characters.');
  }
  return name;
}
function checkFields(body, fields) {
  const keys = Object.keys(body);
  if (!keys.length || keys.some(key => !fields.includes(key))) problem(400, 'Choose a name or destination folder.');
}
function folder(bid, id) {
  if (!Number.isSafeInteger(id) || id < 1) problem(400, 'Choose a valid folder.');
  return get('SELECT * FROM document_folders WHERE business_id=? AND id=?', bid, id) || problem(404, 'Folder not found.');
}
function destination(bid, id) {
  return id === null ? null : folder(bid, id);
}
function folderInfo(bid, id) {
  return get('SELECT ' + FOLDER_METADATA + ' FROM document_folders WHERE business_id=? AND id=?', bid, id);
}
function fileInfo(bid, id) {
  return get('SELECT ' + FILE_METADATA + ' FROM supporting_files WHERE business_id=? AND id=?', bid, id) || problem(404, 'File not found.');
}
function statementInfo(bid, id) {
  return get('SELECT id,filename,coalesce(display_name,filename) AS display_name,folder_id FROM statements WHERE business_id=? AND id=?', bid, id) || problem(404, 'Statement not found.');
}
function checkSiblingName(bid, parentId, name, exceptId) {
  if (get('SELECT id FROM document_folders WHERE business_id=? AND parent_id IS ? AND name=? COLLATE NOCASE AND id!=?', bid, parentId, name, exceptId)) {
    problem(409, 'A folder with that name already exists here.');
  }
}

// Keep the destination identity that was selected before a slow upload or PDF parse.
// A restore can replace the contents of a numeric ID while that work is underway.
export function uploadDestination(c) {
  const value = c.q.get('folder_id');
  if (value !== null && !/^[1-9][0-9]*$/.test(value)) problem(400, 'Choose a valid destination folder.');
  const target = destination(c.bid, value === null ? null : Number(value));
  return {
    id: target?.id ?? null,
    check() {
      c.authorizeBusiness();
      if (target && !get('SELECT id FROM document_folders WHERE business_id=? AND id=? AND folder_key=?', c.bid, target.id, target.folder_key)) {
        problem(409, 'The destination folder changed. Choose a folder and upload again.');
      }
    },
  };
}

export function registerDocumentLibrary(onB, file) {
  onB('GET', '/folders', c => all('SELECT ' + FOLDER_METADATA + ' FROM document_folders WHERE business_id=? ORDER BY name COLLATE NOCASE,id', c.bid));
  onB('POST', '/folders', async c => {
    const b = await c.json();
    checkFields(b, ['name', 'parent_id']);
    const name = itemName(b.name);
    return tx(() => {
      const parent = destination(c.bid, b.parent_id ?? null);
      const parentId = parent?.id ?? null;
      checkSiblingName(c.bid, parentId, name, 0);
      const id = Number(run('INSERT INTO document_folders(business_id,parent_id,name) VALUES(?,?,?)', c.bid, parentId, name).lastInsertRowid);
      logActivity(c.bid, 'document', 'Created folder ' + name);
      return folderInfo(c.bid, id);
    });
  });
  onB('PATCH', '/folders/:id', async c => {
    const b = await c.json();
    checkFields(b, ['name', 'parent_id']);
    return tx(() => {
      const current = folder(c.bid, Number(c.params.id));
      const name = 'name' in b ? itemName(b.name) : current.name;
      const parentId = 'parent_id' in b ? destination(c.bid, b.parent_id)?.id ?? null : current.parent_id;
      if (parentId !== null && parentId !== current.parent_id) {
        const cycle = get('WITH RECURSIVE ancestors(id,parent_id) AS (' +
          'SELECT id,parent_id FROM document_folders WHERE business_id=? AND id=? UNION ' +
          'SELECT f.id,f.parent_id FROM document_folders f JOIN ancestors a ON f.id=a.parent_id WHERE f.business_id=?' +
          ') SELECT id FROM ancestors WHERE id=?', c.bid, parentId, c.bid, current.id);
        if (cycle) problem(409, 'A folder cannot be moved into itself or one of its subfolders.');
      }
      checkSiblingName(c.bid, parentId, name, current.id);
      run('UPDATE document_folders SET name=?,parent_id=? WHERE business_id=? AND id=?', name, parentId, c.bid, current.id);
      logActivity(c.bid, 'document', 'Updated folder ' + name);
      return folderInfo(c.bid, current.id);
    });
  });
  onB('DELETE', '/folders/:id', c => {
    const current = folder(c.bid, Number(c.params.id));
    const hasContents = get('SELECT 1 WHERE EXISTS(SELECT 1 FROM document_folders WHERE business_id=? AND parent_id=?)' +
      ' OR EXISTS(SELECT 1 FROM supporting_files WHERE business_id=? AND folder_id=?)' +
      ' OR EXISTS(SELECT 1 FROM statements WHERE business_id=? AND folder_id=?)', c.bid, current.id, c.bid, current.id, c.bid, current.id);
    if (hasContents) problem(409, 'Move or remove the contents before deleting this folder.');
    createBackup('before-delete');
    return tx(() => {
      run('DELETE FROM document_folders WHERE business_id=? AND id=?', c.bid, current.id);
      logActivity(c.bid, 'document', 'Deleted folder ' + current.name);
      return {ok:true};
    });
  });

  onB('GET', '/files', c => all('SELECT ' + FILE_METADATA + ' FROM supporting_files WHERE business_id=? ORDER BY display_name COLLATE NOCASE,id', c.bid));
  onB('POST', '/files', async c => {
    const name = itemName(c.q.get('filename'));
    const target = uploadDestination(c);
    const bytes = await c.raw();
    return tx(() => {
      target.check();
      const id = Number(run('INSERT INTO supporting_files(business_id,folder_id,filename,display_name,size_bytes) VALUES(?,?,?,?,?)',
        c.bid, target.id, name, name, bytes.length).lastInsertRowid);
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        run('INSERT INTO supporting_file_chunks(file_id,sequence,data) VALUES(?,?,?)', id, offset / CHUNK_BYTES, bytes.subarray(offset, offset + CHUNK_BYTES));
      }
      logActivity(c.bid, 'document', 'Uploaded supporting file ' + name);
      return fileInfo(c.bid, id);
    });
  });
  onB('GET', '/files/:id/file', c => {
    const row = get('SELECT id,content_key,display_name,size_bytes FROM supporting_files WHERE business_id=? AND id=?', c.bid, Number(c.params.id)) || problem(404, 'File not found.');
    // Back-pressure bounds memory to a few chunks per active download. A deleted or
    // replaced file terminates the response rather than returning another file's bytes.
    async function* chunks() {
      for (let offset = 0; offset < row.size_bytes; offset += CHUNK_BYTES) {
        c.authorizeBusiness();
        const chunk = get('SELECT c.data FROM supporting_file_chunks c JOIN supporting_files f ON f.id=c.file_id' +
          ' WHERE f.business_id=? AND f.id=? AND f.content_key=? AND c.sequence=?', c.bid, row.id, row.content_key, offset / CHUNK_BYTES);
        if (!chunk || chunk.data.length !== Math.min(CHUNK_BYTES, row.size_bytes - offset)) problem(409, 'The file changed during this download.');
        yield Buffer.from(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
      }
    }
    return { ...file(Readable.from(chunks(), {objectMode:false}), 'application/octet-stream', row.display_name), size: row.size_bytes };
  });
  for (const [path, table, metadata] of [['/files/:id','supporting_files',fileInfo], ['/documents/:id','statements',statementInfo]]) {
    onB('PATCH', path, async c => {
      const b = await c.json();
      checkFields(b, ['name', 'folder_id']);
      return tx(() => {
        const current = metadata(c.bid, Number(c.params.id));
        const name = 'name' in b ? itemName(b.name) : current.display_name;
        const folderId = 'folder_id' in b ? destination(c.bid, b.folder_id)?.id ?? null : current.folder_id;
        run('UPDATE ' + table + ' SET display_name=?,folder_id=? WHERE business_id=? AND id=?', name, folderId, c.bid, current.id);
        logActivity(c.bid, 'document', 'Updated document ' + name);
        return metadata(c.bid, current.id);
      });
    });
  }
  onB('DELETE', '/files/:id', c => {
    const current = fileInfo(c.bid, Number(c.params.id));
    createBackup('before-delete');
    return tx(() => {
      run('DELETE FROM supporting_files WHERE business_id=? AND id=?', c.bid, current.id);
      logActivity(c.bid, 'document', 'Deleted supporting file ' + current.display_name);
      return {ok:true};
    });
  });
}
