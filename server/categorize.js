// Automatic categorization: the business's own rules first (highest priority
// wins), then conservative built-in matches. Anything uncertain is flagged
// "needs review" instead of being guessed silently. Categories set by hand,
// split transactions and closed periods are never touched.
import { all, get, run } from './db.js';
import { isRefund } from './transaction-kind.js';

// [pattern, direction, category key, needsReview]
const BUILTIN = [
  [/monthly service fee|overdraft fee|wire (transfer )?fee|service charge|counter check|insufficient funds|stop payment|returned item fee|account analysis/i, 'out', 'bank_fees', 0],
  [/interest payment|interest paid|interest earned/i, 'in', 'interest_income', 0],
  [/\b(at&t|att|verizon|t-mobile|tmobile|comcast|xfinity|spectrum|metro ?pcs|cricket wireless|google fi|ringcentral)\b/i, 'out', 'communications', 0],
  [/sunbiz|dept of state|division of corporations|business tax receipt|local business tax/i, 'out', 'licenses', 0],
  [/\b(irs|usataxpymt|eftps|dept of revenue|fl dept rev)\b/i, 'out', 'taxes', 1],
  [/\b(gusto|adp|paychex|intuit payroll|quickbooks payroll)\b/i, 'out', 'payroll', 1],
  [/\b(geico|progressive|state farm|allstate|next insur|hiscox|the hartford|liberty mutual)\b/i, 'out', 'insurance', 0],
  [/\b(fpl|florida power|duke energy|teco|water (and|&) sewer|waste management)\b/i, 'out', 'utilities', 0],
  [/\b(shell|chevron|exxon|mobil|marathon|sunoco|wawa|racetrac|speedway|7-eleven|circle k|valero|citgo)\b/i, 'out', 'fuel', 1],
  [/sunpass|e-?pass|parking|park ?mobile|paybyphone/i, 'out', 'parking', 0],
  [/towing|auto repair|tire|jiffy lube|pep boys|autozone|advance auto|o'?reilly auto/i, 'out', 'auto_repair', 1],
  [/^(?!.*\beats\b).*\b(uber|lyft)\b/i, 'out', 'travel', 1],
  [/airlines?|airways|jetblue|spirit air|delta air|expedia|airbnb|marriott|hilton|hyatt|hotel/i, 'out', 'travel', 1],
  [/uber ?\*? ?eats|doordash|grubhub|restaurant|cafe|coffee|starbucks|mcdonald|chick-fil-a|burger|pizza|subway|taco|wendy|dunkin|panera|chipotle|\btst\b/i, 'out', 'meals', 1],
  [/\b(google|gsuite|microsoft|adobe|dropbox|zoom|canva|openai|chatgpt|anthropic|claude|apple\.com\/bill|icloud|godaddy|namecheap|squarespace|wix|shopify|intuit|quickbooks|slack|notion|github)\b/i, 'out', 'software', 1],
  [/\b(facebk|facebook|meta ads|google ads|tiktok ads|yelp|vistaprint)\b/i, 'out', 'advertising', 1],
  [/office depot|officemax|staples|\bups store\b|usps|fedex|home depot|lowe'?s|amazon|amzn|walmart|target|costco|best buy/i, 'out', 'supplies', 1],
  [/payment to chase card|chase credit crd|credit card payment|capital one.*(pymt|payment)|amex epayment|american express.*pmt|discover e-payment|citi card|card autopay/i, 'out', 'cc_payment', 1],
  [/\b(stripe|square inc|shopify|paypal|clover|toast)\b/i, 'in', 'sales', 1],
];

function matchText(rule, text) {
  const hay = String(text || '').toLowerCase(); const pat = rule.pattern.toLowerCase();
  switch (rule.op) {
    case 'equals': return hay === pat;
    case 'starts': return hay.startsWith(pat);
    case 'regex': try { return new RegExp(rule.pattern, 'i').test(String(text || '')); } catch { return false; }
    default: return hay.includes(pat);
  }
}

export function matchRule(rule, t) {
  if (rule.direction === 'in' && t.amount <= 0) return false;
  if (rule.direction === 'out' && t.amount >= 0) return false;
  if (rule.field === 'description') return matchText(rule, t.description);
  if (rule.field === 'method') return matchText(rule, t.method);
  // A payee rule holds for the name in the books and for the name the bank printed,
  // so renaming a payee never silently switches off the rules written for it.
  return matchText(rule, t.payee) || (!!t.bank_payee && t.bank_payee !== t.payee && matchText(rule, t.bank_payee));
}

export function loadContext(businessId) {
  const rules = all('SELECT * FROM rules WHERE business_id=? ORDER BY priority DESC, length(pattern) DESC, id DESC', businessId);
  const keys = new Map(all('SELECT id, key FROM categories WHERE business_id=? AND key IS NOT NULL', businessId).map((c) => [c.key, c.id]));
  const ownLast4 = new Set(all("SELECT last4 FROM accounts WHERE business_id=? AND last4 != ''", businessId).map((a) => a.last4));
  return { rules, keys, ownLast4 };
}

/** @returns {{category_id:number|null, needs_review:0|1, cat_source:string, rule_id:number|null}} */
export function categorize(t, ctx) {
  for (const r of ctx.rules) {
    if (matchRule(r, t)) return { category_id: r.category_id, needs_review: r.needs_review ? 1 : 0, cat_source: 'rule', rule_id: r.id };
  }
  if (t.method === 'Transfer' || t.method === 'Card payment') {
    const own = !!t.counter_account && ctx.ownLast4.has(t.counter_account);
    // A transfer to an account that is not in these books is not an expense, but
    // someone has to say what it is (owner draw, affiliate, savings...).
    return { category_id: ctx.keys.get(t.method === 'Card payment' && !own ? 'cc_payment' : 'transfer') ?? null, needs_review: own ? 0 : 1, cat_source: 'builtin', rule_id: null };
  }
  const text = `${t.payee} ${t.description}`;
  for (const [re, dir, key, review] of BUILTIN) {
    // Refunds may suggest an expense category, but always need confirmation.
    const refund = isRefund(t);
    if (refund ? dir !== 'out' || key === 'cc_payment' : (dir === 'in') !== (t.amount > 0)) continue;
    if (re.test(text) && ctx.keys.has(key)) return { category_id: ctx.keys.get(key), needs_review: isRefund(t) ? 1 : review, cat_source: 'builtin', rule_id: null };
  }
  return { category_id: null, needs_review: 1, cat_source: 'none', rule_id: null };
}

/** Re-run categorization on every transaction that is still automatic. */
export function recategorize(businessId) {
  const ctx = loadContext(businessId);
  const closed = get('SELECT closed_through c FROM businesses WHERE id=?', businessId)?.c || '';
  const rows = all("SELECT * FROM transactions WHERE business_id=? AND cat_source != 'manual' AND is_split = 0 AND date > ?", businessId, closed);
  let changed = 0;
  for (const t of rows) {
    const c = categorize(t, ctx);
    if (t.review_required) c.needs_review = 1;
    if (c.category_id !== t.category_id || c.needs_review !== t.needs_review || c.cat_source !== t.cat_source || c.rule_id !== t.rule_id) {
      run('UPDATE transactions SET category_id=?, needs_review=?, cat_source=?, rule_id=? WHERE id=?', c.category_id, c.needs_review, c.cat_source, c.rule_id, t.id);
      if (c.category_id !== t.category_id || c.needs_review !== t.needs_review) changed++;
    }
  }
  return changed;
}

/** After an upgrade: remember which rule produced each automatic category, without changing any category. */
export function relinkRules() {
  for (const { business_id } of all("SELECT DISTINCT business_id FROM transactions WHERE cat_source='rule' AND rule_id IS NULL")) {
    const ctx = loadContext(business_id);
    for (const t of all("SELECT * FROM transactions WHERE business_id=? AND cat_source='rule' AND rule_id IS NULL", business_id)) {
      const r = ctx.rules.find((x) => matchRule(x, t));
      if (r && r.category_id === t.category_id) run('UPDATE transactions SET rule_id=? WHERE id=?', r.id, t.id);
    }
  }
}

/**
 * "Remember this": a payee rule that outranks the broad ones, so the next
 * statement categorizes this payee the same way without asking again.
 */
export function rememberPayee(businessId, txnId, categoryId) {
  const t = get('SELECT * FROM transactions WHERE id=? AND business_id=?', txnId, businessId);
  if (!t || !t.payee || !categoryId) return null;
  const direction = t.amount > 0 ? 'in' : 'out';
  const existing = get("SELECT id FROM rules WHERE business_id=? AND field='payee' AND op='equals' AND lower(pattern)=lower(?) AND direction=?", businessId, t.payee, direction);
  if (existing) { run('UPDATE rules SET category_id=?, needs_review=0, priority=MAX(priority, 100) WHERE id=?', categoryId, existing.id); return existing.id; }
  return Number(run("INSERT INTO rules (business_id, field, op, pattern, direction, category_id, priority, note) VALUES (?,?,?,?,?,?,100,'Remembered from a review')", businessId, 'payee', 'equals', t.payee, direction, categoryId).lastInsertRowid);
}
