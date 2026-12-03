// Snapshots of the whole database, kept next to the data, plus a tiny ZIP writer
// used for "download everything" and for Excel workbooks.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, statSync, rmSync, copyFileSync, mkdirSync, mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { db, openDb, closeDb, get, BACKUP_DIR, DB_PATH, UPLOAD_DIR, SCHEMA_VERSION } from './db.js';

const KEEP_ROUTINE = 30; // "auto" and "startup" copies
const KEEP_SAFETY = 30;  // copies taken right before a delete, a restore or an upgrade
const KEEP_ASSISTANT = 20; // copies taken right before the AI assistant changes the books
const ROUTINE = ['auto', 'startup'];
const ASSISTANT = 'before-assistant';
const NAME = /^cuadra-(\d{8})-(\d{6})-([a-z-]+)(?:-\d+)?\.db$/;
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

export function listBackups() {
  if (!existsSync(BACKUP_DIR)) return [];
  return readdirSync(BACKUP_DIR).filter((f) => NAME.test(f)).map((name) => {
    const m = name.match(NAME); const st = statSync(join(BACKUP_DIR, name));
    const [, d, t] = m;
    return { name, reason: m[3], size: st.size, createdAt: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` };
  }).sort((a, b) => (a.name < b.name ? 1 : -1));
}

/** Consistent copy of the live database (safe while the app is running). */
export function createBackup(reason = 'auto') {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const base = `cuadra-${stamp()}-${reason.replace(/[^a-z-]/g, '') || 'auto'}`;
  let file = join(BACKUP_DIR, `${base}.db`);
  for (let i = 2; existsSync(file); i++) file = join(BACKUP_DIR, `${base}-${i}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  // Old copies make room, each kind within its own allowance, so routine backups can never push out
  // the copy taken before a delete. Copies you asked for are never removed automatically.
  const mine = listBackups();
  for (const old of mine.filter((b) => ROUTINE.includes(b.reason)).slice(KEEP_ROUTINE)) rmSync(join(BACKUP_DIR, old.name), { force: true });
  for (const old of mine.filter((b) => b.reason === ASSISTANT).slice(KEEP_ASSISTANT)) rmSync(join(BACKUP_DIR, old.name), { force: true });
  for (const old of mine.filter((b) => b.reason !== 'manual' && b.reason !== ASSISTANT && !ROUTINE.includes(b.reason)).slice(KEEP_SAFETY)) rmSync(join(BACKUP_DIR, old.name), { force: true });
  return listBackups().find((b) => join(BACKUP_DIR, b.name) === file);
}

export const lastBackup = () => listBackups()[0] || null;

/** Replace the live database with a snapshot. The current state is backed up first. */
export function restoreBackup(name) {
  const found = listBackups().find((b) => b.name === name);
  if (!found) throw new Error('That backup no longer exists.');
  const file = join(BACKUP_DIR, found.name);
  const probe = new DatabaseSync(file, { readOnly: true });
  try {
    if (probe.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('That backup file is damaged and cannot be restored.');
    if (!probe.prepare("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='businesses'").get()) throw new Error('That file is not a Nexgen_accounting backup.');
    if (probe.prepare('PRAGMA user_version').get().user_version > SCHEMA_VERSION) throw new Error('That backup was made by a newer version of Nexgen_accounting.');
  } finally { probe.close(); }
  const safety = createBackup('before-restore');
  closeDb();
  try {
    copyFileSync(file, DB_PATH);
    for (const ext of ['-wal', '-shm']) rmSync(DB_PATH + ext, { force: true });
  } finally { openDb(); }
  return { restored: found, safety, businesses: get('SELECT COUNT(*) n FROM businesses').n };
}

// ---------------------------------------------------------------------------
// ZIP (deflate, UTF-8 names). Enough for backups and .xlsx files; no ZIP64.
// ---------------------------------------------------------------------------
export function zip(files) {
  const parts = []; const central = []; let offset = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const name = Buffer.from(f.name, 'utf8');
    const packed = deflateRawSync(data);
    const deflated = packed.length < data.length;
    const body = deflated ? packed : data;
    const sum = crc32(data) >>> 0;
    const d = f.date || new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(deflated ? 8 : 0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(deflated ? 8 : 0, 10);
    cen.writeUInt16LE(time, 12); cen.writeUInt16LE(date, 14); cen.writeUInt32LE(sum, 16);
    cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + body.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

/** Everything needed to rebuild the books elsewhere: database snapshot + original statements. */
export function fullBackupZip() {
  // A throwaway snapshot: downloading must not add to, or rotate, the backups on disk.
  const tmp = mkdtempSync(join(tmpdir(), 'cuadra-download-'));
  let snapshot;
  try { db.exec(`VACUUM INTO '${join(tmp, 'cuadra.db').replace(/'/g, "''")}'`); snapshot = readFileSync(join(tmp, 'cuadra.db')); }
  finally { rmSync(tmp, { recursive: true, force: true }); }
  const files = [
    { name: 'cuadra.db', data: snapshot },
    { name: 'README.txt', data: 'Nexgen_accounting backup.\n\nTo restore: quit the app, put cuadra.db inside its "data" folder (replacing the one there),\nput the "uploads" folder next to it, and start the app again.\n' },
  ];
  if (existsSync(UPLOAD_DIR)) {
    for (const dir of readdirSync(UPLOAD_DIR)) {
      const full = join(UPLOAD_DIR, dir);
      if (!statSync(full).isDirectory()) continue;
      for (const f of readdirSync(full)) files.push({ name: `uploads/${dir}/${f}`, data: readFileSync(join(full, f)) });
    }
  }
  return zip(files);
}
