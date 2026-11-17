import { html, href, plural } from './lib.js';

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

export function ReviewProgress({ ctx, overview, onStartAll }) {
  const pending = overview?.review ?? ctx.biz.reviewCount;
  const total = overview?.transactions ?? ctx.biz.txnCount;
  if (!total) return null;
  const done = Math.max(0, total - pending);
  return html`<section class="card review-progress" aria-label="Bookkeeping progress">
    <div class="page-head"><div><h2>${pending ? 'Next: review your transactions' : 'Transaction review complete'}</h2>
      <p>${plural(pending, 'transaction')} still to review · ${done} of ${total} accepted.</p></div>
      <a class="btn primary" href=${href(ctx.bid, pending ? 'review' : 'balance')}>${pending ? 'Continue review' : 'Check the balance sheet'}</a></div>
    <progress value=${done} max=${total} aria-label="Accepted transactions" />
    <p class="muted">${pending ? 'Reports are drafts. Uncategorized deposits and payments can change income and profit when you classify them. Review transfers, refunds, money in, then money out.' : 'Next, check statement coverage and unresolved accounts before using your reports. Accepted transactions may include saved rules or automatic matches.'}</p>
    <div class="review-actions"><a class="btn" href=${href(ctx.bid, 'documents')}>1. Check statements</a><a class="btn" href=${href(ctx.bid, 'review')}>2. Review transactions</a><a class="btn" href=${href(ctx.bid, 'balance')}>3. Check reports</a>
    ${onStartAll && html`<button class="btn" onClick=${onStartAll}>Include automatic matches in review</button>`}</div>
    ${overview && (overview.statements.failed || overview.statements.unverified || overview.gaps || overview.coverage.some((a) => a.missing.length)) ? html`<p class="warn-text">Statement coverage or bank checks still need attention. <a href=${href(ctx.bid, 'documents')}>Check Documents</a> before relying on the reports.</p>` : ''}
    ${overview?.unresolved?.length > 0 && html`<p class="warn-text">Unresolved transfers or card balances remain. A balanced equation does not mean these accounts are complete.</p>`}
  </section>`;
}
