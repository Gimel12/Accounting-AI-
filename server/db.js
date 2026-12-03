import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, UPLOAD_DIR, BACKUP_DIR, DB_PATH } from './config.js';
import { DEFAULT_CATEGORIES } from './categories.js';

export { DATA_DIR, UPLOAD_DIR, BACKUP_DIR, DB_PATH };

// ---------------------------------------------------------------------------
// Schema. Never edit a migration that has shipped: add a new one at the end.
// The database remembers how many have run in PRAGMA user_version.
// ---------------------------------------------------------------------------
const MIGRATIONS = [
  // 1 — first release. IF NOT EXISTS lets databases created before versioning upgrade cleanly.
  (d) => d.exec(`
    CREATE TABLE IF NOT EXISTS businesses (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      entity_type TEXT DEFAULT '',
      color TEXT DEFAULT '',
      fiscal_year_start INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      institution TEXT DEFAULT '',
      type TEXT NOT NULL DEFAULT 'checking',      -- checking | savings | credit_card | cash | loan
      last4 TEXT DEFAULT '',
      opening_balance INTEGER NOT NULL DEFAULT 0, -- cents
      opening_date TEXT,
      opening_manual INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      key TEXT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,   -- income | cogs | expense | other_income | other_expense | asset | liability | equity | transfer
      description TEXT DEFAULT '',
      system INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cat_business ON categories(business_id);
    CREATE TABLE IF NOT EXISTS statements (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      stored_name TEXT,
      sha256 TEXT,
      kind TEXT,            -- pdf | csv
      bank TEXT DEFAULT '',
      period_start TEXT,
      period_end TEXT,
      beginning_balance INTEGER,
      ending_balance INTEGER,
      txn_count INTEGER DEFAULT 0,
      duplicates_skipped INTEGER DEFAULT 0,
      reconciled INTEGER,   -- 1 ok, 0 failed, NULL not verifiable
      checks_json TEXT DEFAULT '[]',
      imported_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      statement_id INTEGER REFERENCES statements(id) ON DELETE CASCADE,
      seq INTEGER DEFAULT 0,
      date TEXT NOT NULL,
      description TEXT NOT NULL,
      payee TEXT DEFAULT '',
      method TEXT DEFAULT '',
      counter_account TEXT,
      amount INTEGER NOT NULL,          -- cents; positive = money in
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      needs_review INTEGER NOT NULL DEFAULT 0,
      cat_source TEXT DEFAULT 'none',   -- none | builtin | rule | manual
      note TEXT DEFAULT '',
      fingerprint TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_txn_business_date ON transactions(business_id, date);
    CREATE INDEX IF NOT EXISTS idx_txn_fp ON transactions(account_id, fingerprint);
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      field TEXT NOT NULL DEFAULT 'payee',        -- payee | description | method
      op TEXT NOT NULL DEFAULT 'contains',        -- contains | equals | starts | regex
      pattern TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'any',      -- in | out | any
      category_id INTEGER REFERENCES categories(id) ON DELETE CASCADE,
      needs_review INTEGER NOT NULL DEFAULT 0,
      note TEXT DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      memo TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS journal_lines (
      id INTEGER PRIMARY KEY,
      entry_id INTEGER NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,          -- category | account
      ref_id INTEGER NOT NULL,
      debit INTEGER NOT NULL DEFAULT 0,
      credit INTEGER NOT NULL DEFAULT 0
    );
  `),

  // 2 — splits, manual transactions, payee names, closing the books, activity log.
  (d) => d.exec(`
    ALTER TABLE transactions ADD COLUMN rule_id INTEGER REFERENCES rules(id) ON DELETE SET NULL;
    ALTER TABLE transactions ADD COLUMN is_split INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE transactions ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE transactions ADD COLUMN bank_payee TEXT;
    UPDATE transactions SET bank_payee = payee;
    ALTER TABLE businesses ADD COLUMN closed_through TEXT;

    CREATE TABLE splits (
      id INTEGER PRIMARY KEY,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      amount INTEGER NOT NULL,     -- cents, same sign convention as transactions.amount
      note TEXT DEFAULT ''
    );
    CREATE INDEX idx_splits_txn ON splits(transaction_id);

    -- One row per categorized piece of money: whole transactions, or their split lines.
    CREATE VIEW ledger AS
      SELECT t.id AS txn_id, t.business_id, t.account_id, t.date, t.category_id, t.amount, 0 AS split_id
        FROM transactions t WHERE t.is_split = 0
      UNION ALL
      SELECT t.id, t.business_id, t.account_id, t.date, s.category_id, s.amount, s.id
        FROM splits s JOIN transactions t ON t.id = s.transaction_id WHERE t.is_split = 1;

    -- "Mena Global Service Corp" on the statement -> "Mena Global Services" in the books.
    CREATE TABLE payee_aliases (
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      bank_payee TEXT NOT NULL COLLATE NOCASE,
      payee TEXT NOT NULL,
      PRIMARY KEY (business_id, bank_payee)
    );

    CREATE TABLE activity (
      id INTEGER PRIMARY KEY,
      business_id INTEGER REFERENCES businesses(id) ON DELETE CASCADE,
      at TEXT NOT NULL DEFAULT (datetime('now')),
      kind TEXT NOT NULL,
      summary TEXT NOT NULL
    );
    CREATE INDEX idx_activity_business ON activity(business_id, id);

    CREATE INDEX idx_txn_review ON transactions(business_id, needs_review);
    CREATE INDEX idx_txn_payee ON transactions(business_id, payee COLLATE NOCASE);
    CREATE INDEX idx_txn_statement ON transactions(statement_id);
    CREATE INDEX idx_statement_account ON statements(account_id, period_start);
  `),

  // 3 — small key/value store for housekeeping markers.
  (d) => d.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);'),

  // 4 — AI assistant: saved conversations, and who made each change in the activity log.
  (d) => d.exec(`
    CREATE TABLE assistant_chats (
      id INTEGER PRIMARY KEY,
      business_id INTEGER NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      messages TEXT NOT NULL DEFAULT '[]',  -- the conversation exactly as it is sent back to the model
      items TEXT NOT NULL DEFAULT '[]',     -- what the chat window shows
      state TEXT NOT NULL DEFAULT '{}'      -- questions waiting for a yes or no, undo information, token counts
    );
    CREATE INDEX idx_chats_business ON assistant_chats(business_id, id);
    ALTER TABLE activity ADD COLUMN actor TEXT;  -- 'assistant' when the AI made the change, empty for the person
  `),
  // 5 — keep an explicit full-review request until a person confirms it.
  (d) => d.exec(`ALTER TABLE transactions ADD COLUMN review_required INTEGER NOT NULL DEFAULT 0;`),
  // 6 — client grants bind to a persistent business identity, even if SQLite reuses a row ID.
  (d) => d.exec(`
    ALTER TABLE businesses ADD COLUMN tenant_key TEXT;
    UPDATE businesses SET tenant_key=lower(hex(randomblob(16)));
    CREATE UNIQUE INDEX businesses_tenant_key ON businesses(tenant_key);
    CREATE TRIGGER assign_tenant_key AFTER INSERT ON businesses WHEN NEW.tenant_key IS NULL
      BEGIN UPDATE businesses SET tenant_key=lower(hex(randomblob(16))) WHERE id=NEW.id; END;
  `),
  // 7 — per-business folders, statement aliases, and supporting files inside snapshots.
  (d) => d.exec(readFileSync(new URL('./documents.sql', import.meta.url), 'utf8')),
];
export const SCHEMA_VERSION = MIGRATIONS.length;

export let db = null;
let statements = new Map();

const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

function migrate() {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  if (current > MIGRATIONS.length) throw new Error(`This data was saved by a newer version of Nexgen_accounting (schema ${current}, this version understands ${MIGRATIONS.length}). Update the app before opening it.`);
  if (current === MIGRATIONS.length) return;
  const existing = db.prepare("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='businesses'").get();
  if (existing) {
    // Keep a copy of the books exactly as they were before the upgrade touches them.
    mkdirSync(BACKUP_DIR, { recursive: true });
    const base = join(BACKUP_DIR, `cuadra-${stamp()}-before-upgrade`);
    let path = base + '.db';
    for (let i = 2; existsSync(path); i++) path = base + '-' + i + '.db';
    db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try { MIGRATIONS[v](db); db.exec(`PRAGMA user_version = ${v + 1}`); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw new Error(`Could not upgrade the database to schema ${v + 1}: ${e.message}`); }
  }
}

export function openDb() {
  mkdirSync(UPLOAD_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  statements = new Map();
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate();
  return db;
}
export function closeDb() {
  if (!db) return;
  statements = new Map();
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* best effort */ }
  db.close();
  db = null;
}
openDb();

function stmt(sql) {
  let s = statements.get(sql);
  if (!s) { if (statements.size > 400) statements.clear(); s = db.prepare(sql); statements.set(sql, s); }
  return s;
}
export const all = (sql, ...p) => stmt(sql).all(...p);
export const get = (sql, ...p) => stmt(sql).get(...p);
export const run = (sql, ...p) => stmt(sql).run(...p);

let depth = 0;
/** Run fn inside one transaction. Nested calls join the outer transaction. */
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE'); depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth--; }
}

export const getMeta = (key) => get('SELECT value FROM meta WHERE key=?', key)?.value ?? null;
export const setMeta = (key, value) => run('INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value));

/** Who is making changes right now: nobody set means the person at the screen, 'assistant' means the AI. */
export const actor = new AsyncLocalStorage();

export function logActivity(businessId, kind, summary) {
  run('INSERT INTO activity (business_id, kind, summary, actor) VALUES (?,?,?,?)', businessId, kind, String(summary).slice(0, 400), actor.getStore() ?? null);
}

const COLORS = ['#f4a261', '#8b7fe8', '#4aa3df', '#52b788', '#e56b6f', '#e9c46a', '#6d6875', '#3aafa9'];

export function createBusiness(name, entityType = '') {
  return tx(() => {
    const n = get('SELECT COUNT(*) c FROM businesses').c;
    const id = Number(run('INSERT INTO businesses (name, entity_type, color) VALUES (?,?,?)', name.trim(), entityType, COLORS[n % COLORS.length]).lastInsertRowid);
    seedCategories(id);
    logActivity(id, 'business', `Created ${name.trim()}`);
    return id;
  });
}

export function seedCategories(businessId) {
  let sort = 0;
  const ins = 'INSERT INTO categories (business_id, parent_id, key, name, type, description, system, sort) VALUES (?,?,?,?,?,?,?,?)';
  for (const c of DEFAULT_CATEGORIES) {
    const pid = Number(run(ins, businessId, null, c.key ?? null, c.name, c.type, c.desc ?? '', c.system ? 1 : 0, sort++).lastInsertRowid);
    for (const ch of c.children ?? []) run(ins, businessId, pid, ch.key ?? null, ch.name, c.type, ch.desc ?? '', ch.system ? 1 : 0, sort++);
  }
}

export const catByKey = (businessId, key) => get('SELECT * FROM categories WHERE business_id=? AND key=?', businessId, key);
