// Paths and runtime settings. Flags win over environment variables:
//   node server/index.js --port 4781 --data /path/to/another/data-folder
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

export const DATA_DIR = resolve(flag('data') || process.env.CUADRA_DATA || join(ROOT, 'data'));
export const UPLOAD_DIR = join(DATA_DIR, 'uploads');
export const BACKUP_DIR = join(DATA_DIR, 'backups');
export const DB_PATH = join(DATA_DIR, 'cuadra.db');
export const PORT = Number(flag('port') || process.env.PORT || 4780);
export const HOST = flag('host') || process.env.HOST || '127.0.0.1';
export const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
