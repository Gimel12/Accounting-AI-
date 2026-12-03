import { html, useState, api, useData, reportMoney, whole, longDate, shortDate, go, href, plural, Icon, Empty, RangeMenu, presets } from './lib.js';

const GROUPS = [{ value: 'month', label: 'By month' }, { value: 'quarter', label: 'By quarter' }, { value: 'year', label: 'By year' }, { value: 'total', label: 'Total only' }];
const stamp = () => new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });

function useRange(ctx, page, query, defGroup = 'month') {
  const all = presets(ctx.biz)[0];
  const from = query.get('from') || all.from; const to = query.get('to') || all.to;
  const group = query.get('group') || defGroup;
  return { from, to, group, set: (patch) => go(ctx.bid, page, { from, to, group, ...patch }) };
}
const GroupSelect = ({ r, groups = GROUPS }) => html`<select class="btn" value=${r.group} onChange=${(e) => r.set({ group: e.target.value })} aria-label="Columns">${groups.map((g) => html`<option value=${g.value}>${g.label}</option>`)}</select>`;
const basis = (biz) => `Cash basis · Prepared ${stamp()}${biz.reviewCount ? ` · Draft: ${plural(biz.reviewCount, 'transaction')} still to review` : ''}`;
// On paper the basis line sits under the title, so it can never be stranded alone on a last page.
const ReportHead = ({ biz, title, sub }) => html`<div class="report-head"><h1>${biz.name}</h1><h2>${title}</h2><p>${sub}</p><p class="print-only basis">${basis(biz)}</p></div>`;
const ReportFoot = ({ biz }) => html`<div class="report-foot no-print">${basis(biz)} with Nexgen_accounting</div>`;
const DraftNotice = ({ ctx }) => (ctx.biz.reviewCount > 0 ? html`<div class="notice no-print"><${Icon} name="alert" size=${14} /><span>${plural(ctx.biz.reviewCount, 'transaction')} still need review, so these numbers are a draft.</span><a href=${href(ctx.bid, 'review')}>Review them</a></div>` : null);
const Downloads = ({ ctx, r, csv }) => html`
  <a class="btn" href=${`/api/b/${ctx.bid}/reports/workbook?from=${r.from}&to=${r.to}`} title="Profit & Loss, Balance Sheet, every transaction and payee totals in one workbook"><${Icon} name="table" size=${14} />Excel</a>
  <a class="btn" href=${csv}><${Icon} name="download" size=${14} />CSV</a>
  <button class="btn" onClick=${() => print()}><${Icon} name="printer" size=${14} />Print / PDF</button>`;

// =====================================================================
// Profit & Loss
// =====================================================================
export function ProfitLoss({ ctx, query }) {
  const { bid, biz } = ctx;
  const r = useRange(ctx, 'pnl', query);
  const [data] = useData(() => api(`/b/${bid}/reports/pnl?from=${r.from}&to=${r.to}&group=${r.group}`), [bid, r.from, r.to, r.group, ctx.version]);
  const [closed, setClosed] = useState(new Set());
  const [openRows, setOpenRows] = useState(new Set());
  if (!data) return html`<div class="loading">Loading…</div>`;
  const cols = data.columns; const n = cols.length;
  const income = data.sections.income.total[n];
  const flip = (set, fn, k) => { const s = new Set(set); if (s.has(k)) s.delete(k); else s.add(k); fn(s); };
  const link = (row, i, child) => {
    const range = i < n ? { from: cols[i].from, to: cols[i].to } : { from: data.from, to: data.to };
    const key = typeof row.id === 'string' ? { category: row.id } : child || row.exact ? { exact_category: row.id } : { category: row.id };
    return href(bid, 'transactions', { ...key, ...range });
  };
  const pct = (v) => (income > 0 && v !== 0 ? `${((v / income) * 100).toFixed(1)}%` : '');
  const cells = (vals, row, child) => html`${vals.map((v, i) => html`<td key=${i} class=${'num' + (i === n ? ' total' : '')}>${row && v !== 0 ? html`<a href=${link(row, i, child)}>${reportMoney(v)}</a>` : reportMoney(v)}</td>`)}<td class="num pct">${pct(vals[n])}</td>`;
  const blank = () => html`${new Array(n + 2).fill(0).map((_, i) => html`<td key=${i} />`)}`;
  const section = (key, label) => {
    const s = data.sections[key]; const isClosed = closed.has(key);
    if (!s.rows.length && (key === 'other_income' || key === 'other_expense' || key === 'cogs')) return null;
    return html`
      <tr class="sec-head click" onClick=${() => flip(closed, setClosed, key)}>
        <td><button class="chevbtn" aria-expanded=${!isClosed} aria-label=${`${isClosed ? 'Show' : 'Hide'} ${label}`}><span class=${'chev' + (isClosed ? '' : ' open')}><${Icon} name="right" size=${13} /></span></button>${label}</td>
        ${isClosed ? cells(s.total) : blank()}
      </tr>
      ${!isClosed && s.rows.map((row) => html`
        <tr key=${row.id} class=${'row' + (row.uncategorized ? ' uncat' : '')}>
          <td class="l1">${row.children.length ? html`<button class="chevbtn" onClick=${() => flip(openRows, setOpenRows, row.id)} aria-expanded=${openRows.has(row.id)} aria-label=${`Show what is inside ${row.name}`}><span class=${'chev' + (openRows.has(row.id) ? ' open' : '')}><${Icon} name="right" size=${12} /></span></button>` : html`<span class="chev-space" />`}${row.name}</td>
          ${cells(row.values, row)}
        </tr>
        ${openRows.has(row.id) && row.children.map((ch) => html`<tr key=${row.id + '-' + ch.id} class="row sub"><td class="l2">${ch.name}</td>${cells(ch.values, ch, true)}</tr>`)}`)}
      ${!isClosed && html`<tr class="sec-total"><td class="l1"><span class="chev-space" />Total ${label}</td>${cells(s.total)}</tr>`}`;
  };
  const line = (label, vals, cls = '') => html`<tr class=${'calc ' + cls}><td>${label}</td>${cells(vals)}</tr>`;
  const allKids = Object.values(data.sections).flatMap((s) => s.rows.filter((x) => x.children.length).map((x) => x.id));
  const empty = Object.values(data.sections).every((s) => s.rows.length === 0);
  const hasOther = data.sections.other_income.rows.length || data.sections.other_expense.rows.length;
  return html`
    <div class="toolbar no-print">
      <${RangeMenu} biz=${biz} from=${r.from} to=${r.to} onChange=${(x) => r.set(x)} />
      <${GroupSelect} r=${r} />
      ${allKids.length > 0 && html`<button class="btn" onClick=${() => setOpenRows(openRows.size ? new Set() : new Set(allKids))}>${openRows.size ? 'Collapse all' : 'Expand all'}</button>`}
      <span class="spacer" />
      <${Downloads} ctx=${ctx} r=${r} csv=${`/api/b/${bid}/reports/pnl?from=${r.from}&to=${r.to}&group=${r.group}&format=csv`} />
    </div>
    <div class=${'report' + (n > 5 ? ' landscape' : '')}>
      <${ReportHead} biz=${biz} title="Profit & Loss" sub=${`${longDate(data.from)} – ${longDate(data.to)}`} />
      <${DraftNotice} ctx=${ctx} />
      ${empty ? html`<${Empty} icon="report" title="No activity in this period">Pick a different date range, or upload statements under Documents.<//>` : html`
      <div class="table-wrap"><table class=${'rtable' + (n === 0 ? ' single' : '')}>
        <thead><tr><th />${cols.map((c) => html`<th key=${c.key} class="num">${c.label}</th>`)}<th class="num total">Total</th><th class="num pct">% of income</th></tr></thead>
        <tbody>
          ${section('income', 'Income')}
          ${section('cogs', 'Cost of Goods Sold')}
          ${line('Gross Profit', data.grossProfit)}
          ${section('expense', 'Expenses')}
          ${line('Net Operating Income', data.netOperatingIncome)}
          ${section('other_income', 'Other Income')}
          ${section('other_expense', 'Other Expenses')}
          ${hasOther ? line('Net Other Income', data.netOtherIncome) : null}
          ${line('Net Income', data.netIncome, 'grand')}
        </tbody>
      </table></div>`}
      <${ReportFoot} biz=${biz} />
    </div>`;
}

// =====================================================================
// Balance Sheet
// =====================================================================
export function BalanceSheet({ ctx, query }) {
  const { bid, biz } = ctx;
  const r = useRange(ctx, 'balance', query, 'total');
  const [data] = useData(() => api(`/b/${bid}/reports/balance-sheet?asof=${r.to}&from=${r.from}&group=${r.group}`), [bid, r.from, r.to, r.group, ctx.version]);
  if (!data) return html`<div class="loading">Loading…</div>`;
  const cells = (vals) => vals.map((v, i) => html`<td key=${i} class="num">${reportMoney(v)}</td>`);
  const rows = (list) => list.map((x) => html`<tr key=${x.id} class="row"><td class="l2">${x.accountId ? html`<a href=${href(bid, 'transactions', { account: x.accountId, to: data.asof })}>${x.name}</a>` : x.categoryId ? html`<a href=${href(bid, 'transactions', { exact_category: x.categoryId, to: data.asof })}>${x.name}</a>` : x.name}${x.hint ? html`<span class="hint-dot no-print" title=${x.hint} tabindex="0" role="note" aria-label=${x.hint}>?</span>` : ''}</td>${cells(x.values)}</tr>`);
  const head = (label, lvl = 0) => html`<tr class="sec-head"><td class=${'l' + lvl}>${label}</td>${data.dates.map((_, i) => html`<td key=${i} />`)}</tr>`;
  const total = (label, vals, cls = 'sec-total', lvl = 1) => html`<tr class=${cls}><td class=${'l' + lvl}>${label}</td>${cells(vals)}</tr>`;
  const single = data.dates.length === 1;
  return html`
    <div class="toolbar no-print">
      <${RangeMenu} biz=${biz} from=${r.from} to=${r.to} asof onChange=${(x) => r.set({ to: x.to, from: x.from || r.from })} />
      <${GroupSelect} r=${r} groups=${[{ value: 'total', label: 'Total only' }, { value: 'month', label: 'By month' }, { value: 'quarter', label: 'By quarter' }]} />
      <span class=${'badge ' + (data.balanced ? 'ok' : 'err')}><${Icon} name=${data.balanced ? 'check' : 'alert'} size=${12} />${data.balanced ? 'Assets = Liabilities + Equity' : 'Out of balance'}</span>
      <span class="spacer" />
      <${Downloads} ctx=${ctx} r=${r} csv=${`/api/b/${bid}/reports/balance-sheet?asof=${r.to}&from=${r.from}&group=${r.group}&format=csv`} />
    </div>
    <div class=${'report' + (single ? ' narrow' : data.dates.length > 5 ? ' landscape' : '')}>
      <${ReportHead} biz=${biz} title="Balance Sheet" sub=${`As of ${longDate(data.asof)}`} />
      ${data.unresolved?.length > 0 && html`<div class="notice"><${Icon} name="alert" size=${14} /><div><b>Accounts still need attention.</b> Unmatched transfers or card payments remain. The equation can balance while these accounts are incomplete. Import the other business accounts, or review the purpose of these payments. <a href=${href(bid, 'review')}>Review transactions</a></div></div>`}
      <${DraftNotice} ctx=${ctx} />
      <div class="table-wrap"><table class=${'rtable' + (single ? ' single' : '')}>
        <thead><tr><th />${data.dates.map((d) => html`<th key=${d} class="num">${single ? 'Total' : shortDate(d)}</th>`)}</tr></thead>
        <tbody>
          ${head('Assets')}
          ${head('Bank Accounts', 1)}
          ${data.assets.bank.length ? rows(data.assets.bank) : null}
          ${total('Total Bank Accounts', data.assets.totalBank)}
          ${data.assets.other.length > 0 && html`${head('Other Assets', 1)}${rows(data.assets.other)}${total('Total Other Assets', data.assets.totalOther)}`}
          ${total('Total Assets', data.assets.total, 'calc', 0)}
          ${head('Liabilities and Equity')}
          ${head('Liabilities', 1)}
          ${rows(data.liabilities.rows)}
          ${total('Total Liabilities', data.liabilities.total)}
          ${head('Equity', 1)}
          ${rows(data.equity.rows)}
          ${total('Total Equity', data.equity.total)}
          ${total('Total Liabilities and Equity', data.totalLiabilitiesAndEquity, 'calc grand', 0)}
        </tbody>
      </table></div>
      <${ReportFoot} biz=${biz} />
    </div>`;
}

// =====================================================================
// Insights (cash flow)
// =====================================================================
const PALETTE = ['#9ccff2', '#a8e0c0', '#d5a9ea', '#f5b5a0', '#f3d98b', '#b3b2ee', '#98dcd6', '#f1b3cc', '#bcd98f'];
const REST = '#d3d8df';

function niceStep(range) {
  const rough = range / 5; const pow = 10 ** Math.floor(Math.log10(rough || 1)); const k = rough / pow;
  return (k <= 1 ? 1 : k <= 2 ? 2 : k <= 5 ? 5 : 10) * pow;
}
const axisLabel = (c) => { const d = c / 100; const a = Math.abs(d); return (d < 0 ? '-' : '') + '$' + (a >= 1000 ? `${+(a / 1000).toFixed(1)}k` : a.toFixed(0)); };

function CashChart({ data, series }) {
  const cols = data.columns; if (!cols.length) return null;
  const W = 1000; const H = 300; const L = 56; const R = 12; const T = 14; const B = 30;
  const stacks = cols.map((_, i) => { let up = 0; let down = 0; const segs = []; for (const s of series) { const v = s.values[i]; if (!v) continue; if (v > 0) { segs.push({ s, y0: up, y1: up + v }); up += v; } else { segs.push({ s, y0: down + v, y1: down }); down += v; } } return { segs, up, down }; });
  const max = Math.max(1, ...stacks.map((s) => s.up)); const min = Math.min(0, ...stacks.map((s) => s.down));
  const step = niceStep(max - min); const top = Math.ceil(max / step) * step; const bot = Math.floor(min / step) * step;
  const y = (v) => T + ((top - v) / (top - bot)) * (H - T - B);
  const band = (W - L - R) / cols.length; const bw = Math.min(54, band * 0.5);
  const ticks = []; for (let v = bot; v <= top + 1; v += step) ticks.push(v);
  return html`<svg class="chart" viewBox=${`0 0 ${W} ${H}`} role="img" aria-label="Cash in and cash out by period. The table below has the same numbers.">
    ${ticks.map((v) => html`<g key=${v}><line x1=${L} x2=${W - R} y1=${y(v)} y2=${y(v)} class=${v === 0 ? 'axis0' : 'grid'} /><text x=${L - 8} y=${y(v) + 4} text-anchor="end" class="tick">${axisLabel(v)}</text></g>`)}
    ${stacks.map((st, i) => { const x = L + band * i + (band - bw) / 2; return html`<g key=${i}>
      ${st.segs.map((g) => html`<rect x=${x} y=${y(g.y1)} width=${bw} height=${Math.max(0.5, y(g.y0) - y(g.y1))} fill=${g.s.color}><title>${cols[i].label} · ${g.s.name}: ${reportMoney(g.s.values[i])}</title></rect>`)}
      <text x=${x + bw / 2} y=${H - 9} text-anchor="middle" class="tick">${cols.length > 14 ? cols[i].label.slice(0, 1) : cols[i].label.replace(/ \d{4}$/, '')}</text>
    </g>`; })}
  </svg>`;
}

export function Insights({ ctx, query }) {
  const { bid, biz } = ctx;
  const r = useRange(ctx, 'insights', query);
  const group = r.group === 'total' ? 'month' : r.group;
  const [data] = useData(() => api(`/b/${bid}/reports/cashflow?from=${r.from}&to=${r.to}&group=${group}`), [bid, r.from, r.to, group, ctx.version]);
  if (!data) return html`<div class="loading">Loading…</div>`;
  const n = data.columns.length;
  const lines = [...data.cashIn, ...data.cashOut, ...data.capital];
  const size = (s) => s.values.slice(0, n).reduce((a, v) => a + Math.abs(v), 0);
  const top = [...lines].sort((a, b) => size(b) - size(a)).slice(0, PALETTE.length - 1);
  const colorOf = new Map(top.map((s, i) => [s.id, PALETTE[i]]));
  const rest = lines.filter((s) => !colorOf.has(s.id));
  const series = [...lines.filter((s) => colorOf.has(s.id)).map((s) => ({ ...s, color: colorOf.get(s.id) })),
    ...(rest.length ? [{ id: 'rest', name: `${rest.length} smaller lines`, color: REST, values: data.net.map((_, i) => rest.reduce((a, s) => a + s.values[i], 0)) }] : [])];
  const oneYear = new Set(data.columns.map((c) => c.key.slice(0, 4))).size <= 1;
  const colLabel = (c) => (oneYear ? c.label.replace(/ \d{4}$/, '') : c.label.replace(/ \d\d(\d\d)$/, " '$1"));
  const cells = (vals) => vals.map((v, i) => html`<td key=${i} class=${'num' + (i === n ? ' total' : '')}>${whole(v)}</td>`);
  const pct = (v, tot) => (tot ? `${((v / tot) * 100).toFixed(1)}%` : '—');
  const block = (label, rows, totals, totalLabel) => html`
    <tr class="sec-head"><td>${label}</td>${totals.map((_, i) => html`<td key=${i} />`)}<td /></tr>
    ${rows.map((row) => html`<tr key=${row.id} class="row"><td class="l1"><span class="dot" style=${{ background: colorOf.get(row.id) || REST }}></span><a href=${href(bid, 'transactions', { category: row.id, from: data.from, to: data.to })}>${row.name}</a></td>${cells(row.values)}<td class="num pct">${pct(row.values[n], totals[n])}</td></tr>`)}
    <tr class="sec-total"><td class="l1">${totalLabel}</td>${cells(totals)}<td class="num pct">${rows.length ? '100%' : ''}</td></tr>`;
  const line = (label, vals, cls = '') => html`<tr class=${'calc ' + cls}><td>${label}</td>${cells(vals)}<td /></tr>`;
  const controls = html`<div class="toolbar no-print"><${RangeMenu} biz=${biz} from=${r.from} to=${r.to} onChange=${(x) => r.set(x)} /><${GroupSelect} r=${{ ...r, group }} groups=${GROUPS.slice(0, 3)} /><span class="spacer" /><button class="btn" onClick=${() => print()}><${Icon} name="printer" size=${14} />Print / PDF</button></div>`;
  if (!lines.length) return html`${controls}<${Empty} icon="chart" title="No activity in this period">Pick a different date range, or upload statements under Documents.<//>`;
  return html`
    ${controls}
    <div class=${'report wide' + (n > 5 ? ' landscape' : '')}>
      <div class="report-head print-only"><h1>${biz.name}</h1><h2>Cash flow</h2><p>${longDate(data.from)} – ${longDate(data.to)}</p><p class="basis">${basis(biz)} · Whole dollars</p></div>
      <div class="chart-wrap"><${CashChart} data=${data} series=${series} />
        <div class="legend">${series.map((s) => html`<span key=${s.id}><span class="dot" style=${{ background: s.color }}></span>${s.name}</span>`)}</div>
      </div>
      <div class="table-wrap"><table class="rtable">
        <thead><tr><th />${data.columns.map((c) => html`<th key=${c.key} class="num">${colLabel(c)}</th>`)}<th class="num total">Total</th><th class="num pct">%</th></tr></thead>
        <tbody>
          ${block('Cash In', data.cashIn, data.totalIn, 'Total Cash In')}
          ${block('Cash Out', data.cashOut, data.totalOut, 'Total Cash Out')}
          ${line('Operating Cash Flow', data.operating)}
          ${block('Owner, Loans & Transfers', data.capital, data.totalCapital, 'Total Owner, Loans & Transfers')}
          ${line('Net Cash Flow', data.net, 'grand')}
        </tbody>
      </table></div>
      <div class="report-foot no-print">Whole dollars · Net cash flow equals the change in bank balances for the period</div>
    </div>`;
}
