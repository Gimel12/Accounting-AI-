import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, extname } from 'node:path';
import { all, get, run, tx, logActivity, getMeta, setMeta, UPLOAD_DIR } from './db.js';
import { extractPdfLines } from './pdftext.js';
import { parseChase, looksLikeChase, cleanDescription } from './parsers/chase.js';
import { parseCsv, parseGenericPdf } from './parsers/generic.js';
import { categorize, loadContext } from './categorize.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };

/** A problem the person uploading the file can understand and fix. */
export class ImportError extends Error {}

const TEXT_EXT = ['.csv', '.txt', '.tsv'];

async function parseFile(filename, bytes, { flip = false } = {}) {
  const ext = extname(filename).toLowerCase();
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    const pages = await extractPdfLines(bytes);
    const chars = pages.reduce((s, p) => s + p.lines.reduce((a, l) => a + l.text.length, 0), 0);
    if (chars < 200) throw new ImportError('This PDF has no readable text (it looks like a scan). Download the statement PDF from the bank website, or export a CSV.');
    return { kind: 'pdf', ext: '.pdf', st: looksLikeChase(pages) ? parseChase(pages) : parseGenericPdf(pages) };
  }
  if (TEXT_EXT.includes(ext) || !ext) return { kind: 'csv', ext: TEXT_EXT.includes(ext) ? ext : '.csv', st: parseCsv(bytes.toString('utf8'), { flip }) };
  throw new ImportError(`Unsupported file type "${ext}". Upload a PDF statement or a CSV export.`);
}

function findOrCreateAccount(businessId, st, accountId, filename) {
  if (accountId) {
    const a = get('SELECT * FROM accounts WHERE id=? AND business_id=?', accountId, businessId);
    if (!a) throw new ImportError('Account not found.');
    return a;
  }
  if (st.last4) {
    const a = get('SELECT * FROM accounts WHERE business_id=? AND last4=?', businessId, st.last4);
    if (a) return a;
  } else {
    const existing = all('SELECT * FROM accounts WHERE business_id=?', businessId);
    if (existing.length === 1) return existing[0];
    if (existing.length > 1) throw new ImportError('This file does not say which account it belongs to. Choose the account and upload it again.');
  }
  const type = /savings/i.test(st.product) ? 'savings' : /card/i.test(st.product) ? 'credit_card' : 'checking';
  const name = st.bank ? st.product.replace(/^Chase /, '') : filename.replace(/\.[^.]+$/, '');
  const id = Number(run('INSERT INTO accounts (business_id, name, institution, type, last4) VALUES (?,?,?,?,?)', businessId, name, st.bank || '', type, st.last4 || '').lastInsertRowid);
  return get('SELECT * FROM accounts WHERE id=?', id);
}

/** Opening balance = beginning balance of the earliest statement, unless the user set one by hand. */
export function refreshOpening(accountId) {
  const a = get('SELECT * FROM accounts WHERE id=?', accountId);
  if (!a || a.opening_manual) return;
  const first = get('SELECT period_start, beginning_balance FROM statements WHERE account_id=? AND beginning_balance IS NOT NULL ORDER BY period_start LIMIT 1', accountId);
  run('UPDATE accounts SET opening_balance=?, opening_date=? WHERE id=?', first ? first.beginning_balance : 0, first ? first.period_start : null, accountId);
}

export async function importStatement(businessId, filename, bytes, { accountId = null, folderId = null, flip = false, reviewAll = false, checkAccess = () => {} } = {}) {
  let parsed;
  try { parsed = await parseFile(filename, bytes, { flip }); }
  catch (e) { throw e instanceof ImportError ? e : new ImportError(e.message || 'This file could not be read.'); }
  checkAccess();
  const business = get('SELECT * FROM businesses WHERE id=?', businessId);
  if (!business) throw new ImportError('Business not found.');
  if (folderId !== null && !get('SELECT id FROM document_folders WHERE id=? AND business_id=?', folderId, businessId)) throw new ImportError('Destination folder not found.');
  const sha = createHash('sha256').update(bytes).digest('hex');
  const dup = get('SELECT filename FROM statements WHERE business_id=? AND sha256=?', businessId, sha);
  if (dup) throw new ImportError(`This file was already imported (as "${dup.filename}").`);

  const { kind, ext, st } = parsed;
  // A statement that starts inside the closed period could also move the account's opening balance.
  if (business.closed_through && (st.transactions.some((t) => t.date <= business.closed_through) || (st.beginningBalance != null && st.periodStart <= business.closed_through))) {
    throw new ImportError(`This statement has transactions on or before ${longDate(business.closed_through)}, and the books are closed through that date. Reopen them in Settings to import it.`);
  }

  const result = tx(() => {
    const account = findOrCreateAccount(businessId, st, accountId, filename);
    const stored = `${sha.slice(0, 16)}${ext}`;
    const rec = st.reconciliation;
    const sid = Number(run(
      `INSERT INTO statements (business_id, account_id, filename, stored_name, sha256, kind, bank, period_start, period_end, beginning_balance, ending_balance, reconciled, checks_json, folder_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      businessId, account.id, filename, stored, sha, kind, st.bank || '', st.periodStart, st.periodEnd, st.beginningBalance, st.endingBalance,
      rec.ok == null ? null : rec.ok ? 1 : 0, JSON.stringify(rec.checks), folderId,
    ).lastInsertRowid);

    const ctx = loadContext(businessId);
    const alias = new Map(all('SELECT bank_payee, payee FROM payee_aliases WHERE business_id=?', businessId).map((a) => [a.bank_payee.toLowerCase(), a.payee]));
    const catByName = new Map();
    for (const c of all('SELECT id, name FROM categories WHERE business_id=? AND system=0 ORDER BY parent_id IS NOT NULL, sort', businessId)) if (!catByName.has(c.name.toLowerCase())) catByName.set(c.name.toLowerCase(), c.id);

    const seen = new Map();
    let added = 0; let skipped = 0; let kept = 0;
    const ins = `INSERT INTO transactions (business_id, account_id, statement_id, seq, date, description, payee, bank_payee, method, counter_account, amount, category_id, needs_review, cat_source, rule_id, fingerprint)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
    for (const t of st.transactions) {
      const base = `${t.date}|${t.amount}|${t.description.toLowerCase()}`;
      const n = (seen.get(base) || 0) + 1; seen.set(base, n);
      const fp = `${base}|${n}`;
      if (get('SELECT id FROM transactions WHERE account_id=? AND fingerprint=?', account.id, fp)) { skipped++; continue; }
      const payee = alias.get((t.payee || '').toLowerCase()) ?? t.payee;
      const named = t.categoryName ? catByName.get(t.categoryName.split(/[:›>]/).pop().trim().toLowerCase()) : null;
      // A category that came with the file is kept (rules will not replace it) but still waits for a person to confirm it.
      const c = named
        ? { category_id: named, needs_review: 1, cat_source: 'manual', rule_id: null }
        : categorize({ ...t, payee, bank_payee: t.payee, counter_account: t.counterAccount }, ctx);
      if (named) kept++;
      run(ins, businessId, account.id, sid, t.seq, t.date, t.description, payee, t.payee, t.method, t.counterAccount, t.amount, c.category_id, reviewAll ? 1 : c.needs_review, c.cat_source, c.rule_id, fp);
      added++;
    }
    run('UPDATE statements SET txn_count=?, duplicates_skipped=? WHERE id=?', added, skipped, sid);
    if (reviewAll) run('UPDATE transactions SET review_required=1 WHERE statement_id=?', sid);
    refreshOpening(account.id);

    const warnings = [];
    // Same days already covered by another statement of this account: likely the same activity twice.
    const overlap = get(
      `SELECT COUNT(*) n, MIN(s.filename) other FROM transactions t JOIN statements s ON s.account_id = t.account_id AND s.id != t.statement_id AND t.date BETWEEN s.period_start AND s.period_end
       WHERE t.statement_id = ?`, sid);
    if (overlap.n > 0) warnings.push(`${overlap.n} transaction${overlap.n === 1 ? '' : 's'} fall on days already covered by "${overlap.other}". Check that nothing is counted twice.`);
    if (kept) warnings.push(`${kept} transaction${kept === 1 ? '' : 's'} kept the category from the file. Confirm them in Review.`);
    if (kind === 'csv' && (account.type === 'credit_card' || account.type === 'loan') && st.beginningBalance == null) {
      const charges = st.transactions.filter((t) => t.amount > 0).length;
      if (charges > st.transactions.length / 2) warnings.push('Most amounts in this file are positive. On a card, purchases should be money out: if this export lists purchases as positive, delete this document and upload it again with "Reverse the signs" ticked.');
    }
    logActivity(businessId, 'import', `Imported ${filename}: ${added} transaction${added === 1 ? '' : 's'} into ${account.name}${account.last4 ? ` ••${account.last4}` : ''}${rec.ok === true ? ', reconciled' : rec.ok === false ? ', does NOT match bank totals' : ', not verified'}`);
    return { statementId: sid, account, added, skipped, stored, warnings };
  });

  const dir = join(UPLOAD_DIR, String(businessId));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, result.stored), bytes);

  return {
    statementId: result.statementId,
    filename,
    account: { id: result.account.id, name: result.account.name, last4: result.account.last4 },
    periodStart: st.periodStart, periodEnd: st.periodEnd,
    beginningBalance: st.beginningBalance, endingBalance: st.endingBalance,
    added: result.added, skipped: result.skipped,
    reconciled: st.reconciliation.ok, checks: st.reconciliation.checks, warnings: result.warnings,
  };
}

export function removeStoredFile(businessId, storedName) {
  if (storedName && /^[a-f0-9]{16}\.[a-z]{3,4}$/.test(storedName)) rmSync(join(UPLOAD_DIR, String(businessId), storedName), { force: true });
}

export function deleteStatement(businessId, id) {
  const s = get('SELECT * FROM statements WHERE id=? AND business_id=?', id, businessId);
  if (!s) return false;
  tx(() => {
    run('DELETE FROM statements WHERE id=?', id);
    refreshOpening(s.account_id);
    logActivity(businessId, 'import', `Deleted ${s.filename} and its ${s.txn_count} transaction${s.txn_count === 1 ? '' : 's'}`);
  });
  removeStoredFile(businessId, s.stored_name);
  return true;
}

// Bump when cleanDescription learns new formats, so books imported earlier get the better names too.
const CLEANER_VERSION = '2';

/** Re-read payee, method and counter-account from each bank description. Names the user chose are kept. */
export function refreshPayees() {
  if (getMeta('cleaner') === CLEANER_VERSION) return 0;
  let changed = 0;
  tx(() => {
    for (const t of all('SELECT id, business_id, description, payee, bank_payee, method, counter_account FROM transactions WHERE manual = 0')) {
      const c = cleanDescription(t.description);
      const counter = c.counterAccount || null;
      const renamed = !!t.bank_payee && t.payee !== t.bank_payee;
      const payee = renamed ? t.payee : c.payee;
      if (c.payee === t.bank_payee && payee === t.payee && c.method === t.method && counter === t.counter_account) continue;
      run('UPDATE transactions SET bank_payee=?, payee=?, method=?, counter_account=? WHERE id=?', c.payee, payee, c.method, counter, t.id);
      if (renamed) run('INSERT INTO payee_aliases (business_id, bank_payee, payee) VALUES (?,?,?) ON CONFLICT(business_id, bank_payee) DO NOTHING', t.business_id, c.payee, payee);
      else if (payee !== t.payee) run("UPDATE rules SET pattern=? WHERE business_id=? AND field='payee' AND op='equals' AND pattern = ? COLLATE NOCASE", payee, t.business_id, t.payee);
      changed++;
    }
    setMeta('cleaner', CLEANER_VERSION);
  });
  return changed;
}

/** Breaks in the chain of statements of each account (a missing month, or balances that do not continue). */
export function continuity(businessId) {
  const out = {};
  const rows = all('SELECT id, account_id, period_start, period_end, beginning_balance, ending_balance FROM statements WHERE business_id=? AND beginning_balance IS NOT NULL ORDER BY account_id, period_start', businessId);
  let prev = null;
  for (const s of rows) {
    if (prev && prev.account_id === s.account_id && prev.ending_balance !== s.beginning_balance) {
      out[s.id] = `Beginning balance does not continue from the previous statement (ended ${prev.period_end}). A statement may be missing.`;
    }
    prev = s;
  }
  return out;
}
