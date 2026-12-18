import { html, href, plural, Icon, useState } from './lib.js';

export const REVIEW_STEPS = [
  { id: 'transfers', title: 'Transfers & owner money', help: 'Decide who owns the other account. Personal withdrawals belong under Owner Distributions; money you put into the business belongs under Owner Contributions. For another business bank account or card, add it and upload its statements.' },
  { id: 'refunds', title: 'Refunds & reversals', help: 'Choose the category of the original purchase so the refund reduces that expense. If it was personal, choose the appropriate owner category. Open the bank description when you are unsure.' },
  { id: 'income', title: 'Money in', help: 'Confirm which deposits are customer payments. Owner funding, loans and transfers are not sales. Generic deposits and payments from people need your explanation.' },
  { id: 'expenses', title: 'Money out', help: 'Confirm the purpose of each payment. A merchant name alone does not establish a business expense. Use Owner Distributions for personal spending and split mixed payments from the transaction detail.' },
];

export function UploadSummary({ ctx }) {
  const results = ctx.uploadResults;
  if (!results?.length) return null;
  const success = results.filter((r) => !r.error);
  const failed = results.length - success.length;
  const added = success.reduce((n, r) => n + r.added, 0);
  const checked = success.filter((r) => r.reconciled === true).length;
  return html`<section class="card upload-summary" aria-label="Upload results" role="status">
    <div class="page-head"><div><h2>${failed ? 'Upload finished — check the results' : 'Statements imported — next, review your books'}</h2>
      <p>${plural(success.length, 'file')} imported · ${plural(added, 'transaction')} added${failed ? ` · ${plural(failed, 'file')} not imported` : ''}.</p></div>
      <button class="btn sm" onClick=${ctx.dismissUpload}>Dismiss upload summary</button></div>
    <p>${checked} of ${success.length} imported statements match the bank checks. These checks verify the bank data; categories and business purpose still need review.</p>
    <div class="upload-results">${results.map((r, i) => html`<div key=${i} class=${'upload-result ' + (r.error ? 'err' : r.reconciled === true && !r.warnings?.length ? 'ok' : 'warn')}>
      <div><b>${r.filename}</b><div>${r.error || `${plural(r.added, 'transaction')} added${r.skipped ? ` · ${plural(r.skipped, 'duplicate')} skipped` : ''} · ${r.reconciled === true ? 'Bank checks passed' : r.reconciled === false ? 'Bank checks failed — investigate before trusting reports' : 'Bank totals could not be verified'}`}</div>
      ${(r.checks || []).filter((c) => c.ok === false).map((c) => html`<div>${c.name}: ${c.detail}</div>`)}
      ${(r.warnings || []).map((w) => html`<div>${w}</div>`)}</div></div>`)}</div>
    ${success.length > 0 && html`<a class="btn primary" href=${href(ctx.bid, 'review')}>Continue to review</a>`}
  </section>`;
}

const number = n => n.toLocaleString('en-US');
const count = (n, noun) => number(n) + ' ' + noun + (n === 1 ? '' : 's');

// Use a date range only when every month in between needs a statement.
function period(account) {
  const labels = account.missing;
  const months = account.months || [];
  const start = months.findIndex(m => m.label === labels[0]);
  const end = months.findIndex(m => m.label === labels.at(-1));
  if (labels.length > 1 && start >= 0 && end - start + 1 === labels.length) {
    const first = months[start], last = months[end];
    return (first.year === last.year ? first.short : first.label) + ' – ' + last.label;
  }
  return labels.length <= 2 ? labels.join(', ') : count(labels.length, 'month');
}

export function reviewStatus(ctx, o, page = 'home') {
  const total = o?.transactions ?? ctx.biz.txnCount;
  if (!total) return null;
  const pending = o?.review ?? ctx.biz.reviewCount;
  const accepted = Math.max(0, total - pending);
  const uncategorized = o?.uncategorized ?? ctx.biz.uncategorizedCount;
  const { failed, unverified } = o?.statements || {};
  const missing = o?.coverage?.filter(a => a.missing.length) || [];
  const issues = [];
  const link = (dest, params) => href(ctx.bid, dest, params);
  const documents = link('documents'), balance = link('balance');
  const check = { action:'Check statements', url:documents };
  const importFiles = ctx.can('upload_documents') && { action:'Import statements', url:link('documents', { action:'import' }) };
  if (failed) issues.push({ ...check, title:'Bank totals differ', error:true,
    detail:count(failed, 'statement') + (failed === 1 ? ' doesn’t' : ' don’t') + ' match the bank' });
  if (missing.length) {
    const account = missing[0];
    const partial = missing.some(a => a.months?.some(m => m.state === 'partial'));
    const detail = missing.length > 1 ? count(missing.length, 'account') + ' with gaps in coverage'
      : [period(account), account.name + (account.last4 ? '\u00a0••' + account.last4 : '')].join(' · ');
    issues.push({ title:partial ? 'Incomplete statements' : 'Missing statements', detail,
      ...(importFiles || { action:'View documents', url:documents }) });
  }
  if (o?.gaps) issues.push({ ...check, title:'Possible missing statement', detail:'Balances don’t match between statements' });
  if (unverified) issues.push({ ...check, title:'Bank totals unverified', detail:count(unverified, 'statement') + ' without confirmed totals' });
  if (o?.balanced === false) issues.push({ title:'Balance sheet mismatch', detail:'Assets differ from liabilities and equity',
    action:'Check balance sheet', url:balance, error:true });
  if (o?.unresolved?.length) issues.push({ title:'Unmatched transfers or card payments',
    detail:'Check the other side of each payment', action:'Check balance sheet', url:balance });
  if (uncategorized) issues.push({ title:'Missing categories', detail:count(uncategorized, 'transaction') + ' without a category',
    action:'View transactions', url:link('transactions', { category:'none' }) });

  // The review screen already contains the queue. Never send a user back
  // to the same screen, or to an import dialog they cannot open.
  const review = page !== 'review' && pending ? {
    action:ctx.can('edit_transactions') ? 'Review transactions' : 'View transactions', url:link('review')
  } : null;
  const next = review || issues[0] || (pending ? null : { action:'View balance sheet', url:balance });
  return { total, pending, accepted, issues, next, draft:!!(pending || issues.length) };
}

function ReviewMeter({ accepted, total, pending }) {
  const percent = Math.min(99, Math.round(100 * accepted / total));
  return html`<div class="review-meter" role="progressbar" aria-label="Accepted transactions"
      aria-valuemin="0" aria-valuemax=${total} aria-valuenow=${accepted}>
    <svg viewBox="0 0 52 52" aria-hidden="true">
      <circle cx="26" cy="26" r="23" class="review-track" />
      <circle cx="26" cy="26" r="23" pathLength="100" stroke-dasharray=${pending ? (100 * accepted / total)+' 100' : undefined}
        transform="rotate(-90 26 26)" class="review-fill" />
      ${!pending && html`<path d="m16.5 26 6.3 6.3 12.7-13" />`}
    </svg>
    ${!!pending && html`<span>${percent}%</span>`}
  </div>`;
}

export function ReviewProgress({ ctx, overview, onStartAll, page = 'home', status = reviewStatus(ctx, overview, page) }) {
  const [expanded, setExpanded] = useState(false);
  if (!status) return null;
  const { total, accepted, pending, issues, next } = status;
  const notice = next?.title ? next : null;
  const more = issues.length - (notice ? 1 : 0);
  const links = [['documents', 'Statements', 'folder'], ['review', 'Review', 'list'], ['balance', 'Balance sheet', 'scale']];
  return html`<section class="review-progress" aria-label="Bookkeeping progress">
    <div class=${'review-main' + (notice ? ' has-notice' : '')}>
      <div class="review-summary">
        <${ReviewMeter} accepted=${accepted} total=${total} pending=${pending} />
        <div>
          <h2>${pending ? count(pending, 'transaction') + ' to review' : 'Review complete'}</h2>
          <div class="review-caption">
            <span>${pending ? number(accepted) + ' of ' + number(total) + ' accepted' : count(accepted, 'transaction') + ' accepted'}</span>
            <button type="button" class=${'review-toggle' + (more ? ' attention' : '')} aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>
              ${expanded ? 'Hide details' : more ? count(more, notice ? 'more alert' : 'alert') : 'Details'} <${Icon} name="down" size=${13} />
            </button>
          </div>
        </div>
      </div>
      ${notice && html`<div class=${'review-notice' + (notice.error ? ' error' : '')}>
        <span class="review-flag"><${Icon} name="alert" size=${19} /></span>
        <div><h3>${notice.title}</h3><p>${notice.detail}</p></div>
      </div>`}
      ${next && html`<a class="review-next" href=${next.url}>${next.action}
        <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10h14m-6-6 6 6-6 6"/></svg>
      </a>`}
    </div>
    ${expanded && html`<div class="review-details">
      ${issues.filter(item => item !== notice).map(item => html`<a key=${item.title} class="review-issue" href=${item.url}>
        <${Icon} name="alert" size=${16}/><span><b>${item.title}</b> · ${item.detail}</span><${Icon} name="right" size=${15} /></a>`)}
      <p>${status.draft && 'Reports are drafts until the remaining checks are complete. '}Some transactions may have been accepted automatically.</p>
      <div class="review-links">
        ${links.filter(([dest]) => dest !== page && href(ctx.bid, dest) !== next?.url).map(([dest, label, icon]) => html`<a href=${href(ctx.bid, dest)}><${Icon} name=${icon} size=${15}/>${label}</a>`)}
        ${onStartAll && html`<button type="button" onClick=${onStartAll}><${Icon} name="refresh" size=${15}/>Review automatic matches</button>`}
      </div>
    </div>`}
  </section>`;
}
