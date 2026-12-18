import { html, Component, useState, useEffect, useRef, useLayoutEffect } from './vendor/htm-preact.js';
export * from './vendor/htm-preact.js';

// ---------- API ----------
export async function api(path, { method = 'GET', body, raw } = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method,
      headers: raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {},
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
  } catch { throw new Error('Nexgen_accounting is not answering. Check that the app is still running, then try again.'); }
  const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('nexgen-session-expired'));
    const e = new Error(data?.error || 'That did not work. Try again.'); e.status = res.status; throw e; }
  return data;
}

/** Load something, reload it on demand, and show a toast if it fails. */
export function useData(loader, deps) {
  const [data, setData] = useState(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    loader().then((d) => live && setData(d)).catch((e) => live && toast(e.message, 'error'));
    return () => { live = false; };
  }, [...deps, tick]);
  return [data, () => setTick((t) => t + 1)];
}

// ---------- Formatting ----------
const nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const money = (c) => (c < 0 ? '- $' : '$') + nf.format(Math.abs(c) / 100);
export const reportMoney = (c) => (c === 0 ? '–' : (c < 0 ? '-$' : '$') + nf.format(Math.abs(c) / 100));
export const whole = (c) => (Math.round(c / 100) === 0 ? '0' : nf0.format(Math.round(c / 100)));
export const compactMoney = (c) => { const d = Math.abs(c) / 100; return (c < 0 ? '-$' : '$') + (d >= 1e6 ? `${+(d / 1e6).toFixed(1)}M` : d >= 1000 ? `${+(d / 1000).toFixed(1)}k` : d.toFixed(0)); };
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const shortDate = (iso, year = true) => { if (!iso) return ''; const [y, m, d] = iso.split('-').map(Number); return `${MON[m - 1]} ${d}${year ? `, ${y}` : ''}`; };
export const longDate = (iso) => { if (!iso) return ''; const [y, m, d] = iso.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };
export const today = () => new Date().toLocaleDateString('en-CA');
/** "2026-11-16 20:15:00" stored in UTC -> local date and time. */
export const dateTime = (utc) => new Date(`${utc.replace(' ', 'T')}${utc.includes('Z') ? '' : 'Z'}`).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
/** A local timestamp without a zone ("2026-11-16T20:15:00") -> readable date and time. */
export const localDateTime = (local) => new Date(local).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
export const timeAgo = (local) => {
  const mins = Math.max(0, Math.round((Date.now() - new Date(local).getTime()) / 60000));
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} minutes ago`;
  if (mins < 60 * 36) return plural(Math.round(mins / 60), 'hour') + ' ago';
  return plural(Math.round(mins / 1440), 'day') + ' ago';
};
export const fileSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const pad = (n) => String(n).padStart(2, '0');
const monthEnd = (y, m) => `${y}-${pad(m)}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;

/** Date-range presets, anchored on where the books actually have data. */
export function presets(biz) {
  const t = today(); const [y, m] = t.split('-').map(Number);
  const q = Math.ceil(m / 3);
  const last = biz?.lastDate || t; const first = biz?.firstDate || `${y}-01-01`;
  const [ly, lm] = last.split('-').map(Number);
  const lq = q === 1 ? { y: y - 1, q: 4 } : { y, q: q - 1 };
  const pm = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  return [
    { key: 'all', label: 'All activity', from: first.slice(0, 8) + '01', to: monthEnd(ly, lm) },
    { key: 'ytd', label: 'This year to date', from: `${y}-01-01`, to: t },
    { key: 'month', label: 'This month', from: `${y}-${pad(m)}-01`, to: t },
    { key: 'lastmonth', label: 'Last month', from: `${pm.y}-${pad(pm.m)}-01`, to: monthEnd(pm.y, pm.m) },
    { key: 'quarter', label: 'This quarter', from: `${y}-${pad(q * 3 - 2)}-01`, to: t },
    { key: 'lastquarter', label: 'Last quarter', from: `${lq.y}-${pad(lq.q * 3 - 2)}-01`, to: monthEnd(lq.y, lq.q * 3) },
    { key: 'lastyear', label: 'Last year', from: `${y - 1}-01-01`, to: `${y - 1}-12-31` },
  ];
}

/**
 * What the person has in front of them beyond the page address: the transaction open in the
 * side panel and the rows they ticked. Pages keep it current; the assistant reads it when a
 * message is sent, so "this one" and "the selected ones" mean something to it.
 */
export const onScreen = { transaction: null, selected: [] };

// ---------- Router (hash based) ----------
export function parseHash() {
  const [path, qs = ''] = location.hash.replace(/^#/, '').split('?');
  const p = path.split('/').filter(Boolean);
  return { bid: p[0] === 'b' ? Number(p[1]) : null, page: p.length === 1 && p[0] === 'learn' ? 'learn' : p[2] || '', query: new URLSearchParams(qs) };
}
export function href(bid, page, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) if (v !== '' && v != null) q.set(k, v);
  const s = q.toString();
  return `#/b/${bid}/${page}${s ? '?' + s : ''}`;
}
export const go = (bid, page, params) => { location.hash = href(bid, page, params); };
export function useRoute() {
  const [r, setR] = useState(parseHash());
  useEffect(() => { const f = () => setR(parseHash()); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  return r;
}

// ---------- Icons ----------
const P = {
  exit: 'M10 4H5v16h5M9 12h12M16 7l5 5-5 5',
  plus: 'M12 5v14M5 12h14',
  agents: 'M12 3v3M9 3h6M7 6h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4ZM9 11v3m6-3v3M1 12v2m22-2v2',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3a16 16 0 0 0 0 18 16 16 0 0 0 0-18',
  desktop: 'M3 4h18v13H3zM12 17v3m-4 0h8',
  plug: 'M8 3v5m8-5v5M5 8h14l-1 5a6 6 0 0 1-12 0zM12 18v3',
  home: 'M4 11l8-7 8 7M6 10v9h4v-5h4v5h4v-9',
  wallet: 'M3 7a2 2 0 0 1 2-2h13v4M3 7v10a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1v-3M3 7h16a1 1 0 0 1 1 1v3m0 0h-4a2 2 0 0 0 0 4h4m0-4v4',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  menu: 'M4 7h16M4 12h16M4 17h16',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  report: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h6M9 17h6',
  scale: 'M12 4v16M6 20h12M5 8h14M5 8l-3 6a3 3 0 0 0 6 0zM19 8l-3 6a3 3 0 0 0 6 0z',
  tag: 'M3 12V4h8l10 10-8 8zM7.5 8h.01',
  zap: 'M13 2 4 14h7l-1 8 9-12h-7z',
  learn: 'M2 5c3-1.4 7-1 10 1.5C15 4 19 3.6 22 5v13c-3-1.4-7-1-10 1.5C9 17 5 16.6 2 18zM12 6.5v13',
  book: 'M5 4h13a1 1 0 0 1 1 1v15H6a2 2 0 0 1 0-4h13M9 8h6',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3',
  x: 'M6 6l12 12M18 6 6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  down: 'M6 9l6 6 6-6',
  right: 'M9 6l6 6-6 6',
  upload: 'M12 16V4M7 9l5-5 5 5M4 20h16',
  download: 'M12 4v12M7 11l5 5 5-5M4 20h16',
  alert: 'M12 9v4M12 17h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 7.5h.01',
  file: 'M6 3h9l4 4v14H6zM14 3v5h5',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  printer: 'M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M7 14h10v7H7z',
  inbox: 'M3 13l3-8h12l3 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM3 13h5l1 3h6l1-3h5',
  building: 'M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16M15 9h4a1 1 0 0 1 1 1v11M3 21h18M8 8h3M8 12h3M8 16h3',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12a7 7 0 0 0-.1-1.3l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2.2-1.3L14 3h-4l-.4 2.4a7 7 0 0 0-2.2 1.3l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.6l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2.2 1.3L10 21h4l.4-2.4a7 7 0 0 0 2.2-1.3l2.3.9 2-3.4-2-1.5c.1-.4.1-.9.1-1.3z',
  users: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  split: 'M4 12h5l4-6h7M13 18h7M9 12l4 6M17 3l3 3-3 3M17 15l3 3-3 3',
  table: 'M4 5h16v14H4zM4 10h16M4 15h16M10 5v14',
  shield: 'M12 3l7 3v6c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6z',
  refresh: 'M20 11a8 8 0 0 0-14.6-4M4 5v4h4M4 13a8 8 0 0 0 14.6 4M20 19v-4h-4',
  sparkle: 'M11 3l1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8zM18.5 15l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z',
  send: 'M12 19V5M6 11l6-6 6 6',
  stop: 'M7 7h10v10H7z',
  undo: 'M9 14l-5-5 5-5M4 9h10a6 6 0 0 1 0 12h-3',
};
export const Icon = ({ name, size = 16 }) => html`<svg class="icon" width=${size} height=${size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${P[name]} /></svg>`;

// ---------- Toasts ----------
let pushToast = () => {};
export const toast = (msg, kind = 'ok') => pushToast({ msg, kind, id: Math.random() });
export function Toasts() {
  const [items, setItems] = useState([]);
  useEffect(() => { pushToast = (t) => { setItems((x) => [...x.slice(-2), t]); setTimeout(() => setItems((x) => x.filter((i) => i.id !== t.id)), t.kind === 'error' ? 8000 : 3500); }; }, []);
  return html`<div class="toasts no-print" role="status" aria-live="polite">${items.map((t) => html`<div key=${t.id} class=${'toast ' + t.kind}>${t.msg}</div>`)}</div>`;
}
/** Run an action; if it fails, say why and resolve to undefined. */
export const guard = async (fn) => { try { return await fn(); } catch (e) { toast(e.message, 'error'); return undefined; } };

// ---------- Dialogs ----------
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled])';
export function Modal({ title, onClose, children, wide }) {
  const ref = useRef();
  useEffect(() => {
    const before = document.activeElement;
    const box = ref.current;
    (box.querySelector('[data-autofocus]') || box.querySelector('.modal-body input, .modal-body select, .modal-body textarea') || box.querySelector('.modal-foot .btn.primary') || box).focus();
    const key = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
      if (e.key !== 'Tab') return;
      const items = [...box.querySelectorAll(FOCUSABLE)]; if (!items.length) return;
      const first = items[0]; const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    box.addEventListener('keydown', key);
    return () => { box.removeEventListener('keydown', key); before?.focus?.(); };
  }, []);
  return html`<div class="overlay no-print" onMouseDown=${(e) => e.target === e.currentTarget && onClose()}>
    <div class=${'modal' + (wide ? ' wide' : '')} role="dialog" aria-modal="true" aria-label=${title} tabindex="-1" ref=${ref}>
      <div class="modal-head"><h2>${title}</h2><button class="iconbtn" onClick=${onClose} aria-label="Close"><${Icon} name="x" /></button></div>
      ${children}
    </div>
  </div>`;
}

let ask = null;
/** In-app replacement for window.confirm. Resolves to true or false. */
export const confirmDialog = (opts) => new Promise((resolve) => (ask ? ask({ ...opts, resolve }) : resolve(false)));
function ConfirmBody({ d, done }) {
  const [typed, setTyped] = useState('');
  const ok = !d.typeToConfirm || typed.trim().toLowerCase() === d.typeToConfirm.toLowerCase();
  return html`<${Modal} title=${d.title} onClose=${() => done(false)}>
    <div class="modal-body">
      ${d.body && html`<p class="confirm-text">${d.body}</p>`}
      ${d.typeToConfirm && html`<${Field} label=${`Type “${d.typeToConfirm}” to confirm`}><input data-autofocus value=${typed} onInput=${(e) => setTyped(e.target.value)} onKeyDown=${(e) => e.key === 'Enter' && ok && done(true)} /><//>`}
    </div>
    <div class="modal-foot"><span class="spacer" />
      <button class="btn" data-autofocus=${d.danger && !d.typeToConfirm ? true : undefined} onClick=${() => done(false)}>${d.cancelLabel || 'Cancel'}</button>
      <button class=${'btn ' + (d.danger ? 'danger' : 'primary')} disabled=${!ok} onClick=${() => done(true)}>${d.confirmLabel || 'Confirm'}</button>
    </div>
  <//>`;
}
export function Dialogs() {
  const [d, setD] = useState(null);
  useEffect(() => { ask = setD; return () => { ask = null; }; }, []);
  return d ? html`<${ConfirmBody} d=${d} done=${(v) => { setD(null); d.resolve(v); }} />` : null;
}

export class ErrorBoundary extends Component {
  constructor() { super(); this.state = { error: null }; }
  componentDidCatch(error) { console.error(error); this.setState({ error }); }
  render() {
    if (!this.state.error) return this.props.children;
    return html`<div class="empty"><div class="empty-icon"><${Icon} name="alert" size=${22} /></div><h3>This page ran into a problem</h3>
      <p>Your books are safe: nothing was changed. Reload the page to continue.</p><p><button class="btn primary" onClick=${() => location.reload()}>Reload</button></p></div>`;
  }
}

// ---------- Small UI pieces ----------
export function Field({ label, children, hint }) {
  return html`<label class="field"><span class="field-label">${label}</span>${children}${hint && html`<span class="field-hint">${hint}</span>`}</label>`;
}

/** Popover anchored to a button; closes on outside click or Escape. */
export function Popover({ button, children, align = 'left', width, onOpen }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(); const pop = useRef();
  const [pos, setPos] = useState(null);
  const set = (v) => { setOpen(v); if (!v) setPos(null); onOpen?.(v); };
  useLayoutEffect(() => {
    if (!open) return;
    const r = ref.current.getBoundingClientRect();
    const ph = pop.current?.offsetHeight || 320; const pw = width || pop.current?.offsetWidth || 260;
    let top = r.bottom + 4; if (top + ph > innerHeight - 8) top = Math.max(8, r.top - ph - 4);
    let left = align === 'right' ? r.right - pw : r.left; left = Math.max(8, Math.min(left, innerWidth - pw - 8));
    setPos({ top, left });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const out = (e) => { if (!ref.current?.contains(e.target) && !pop.current?.contains(e.target)) set(false); };
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); set(false); ref.current?.querySelector('button')?.focus(); } };
    // The popover is pinned to the screen, so it must not linger when the page under it moves.
    const away = (e) => { if (e.type === 'scroll' && pop.current?.contains(e.target)) return; set(false); };
    document.addEventListener('mousedown', out); document.addEventListener('keydown', esc, true); addEventListener('resize', away); addEventListener('scroll', away, true);
    return () => { document.removeEventListener('mousedown', out); document.removeEventListener('keydown', esc, true); removeEventListener('resize', away); removeEventListener('scroll', away, true); };
  }, [open]);
  return html`<span class="pop-anchor" ref=${ref}>
    <span class="pop-trigger" onClick=${(e) => { e.stopPropagation(); set(!open); }}>${button}</span>
    ${open && html`<div class="popover" ref=${pop} style=${{ top: (pos?.top ?? -9999) + 'px', left: (pos?.left ?? -9999) + 'px', width: width ? width + 'px' : undefined, visibility: pos ? 'visible' : 'hidden' }} onClick=${(e) => e.stopPropagation()}>
      ${typeof children === 'function' ? children(() => set(false)) : children}
    </div>`}
  </span>`;
}

export const TYPE_ORDER = ['income', 'cogs', 'expense', 'other_income', 'other_expense', 'equity', 'liability', 'asset', 'transfer'];
export const TYPE_DOT = { income: '#4aa3df', cogs: '#e9a23b', expense: '#52b788', other_income: '#3aafa9', other_expense: '#9aa5b1', asset: '#8b7fe8', liability: '#e56b6f', equity: '#d77fd0', transfer: '#9aa5b1' };
export const catLabel = (c, byId) => (c ? (c.parent_id && byId.get(c.parent_id) ? `${byId.get(c.parent_id).name} › ${c.name}` : c.name) : 'Uncategorized');

function CatList({ cats, types, value, allowNone, onPick }) {
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const input = useRef(); const list = useRef();
  useEffect(() => { input.current?.focus(); }, []);
  const needle = q.trim().toLowerCase();
  const byId = new Map(cats.map((c) => [c.id, c]));
  const groups = TYPE_ORDER.map((type) => ({ type, items: cats.filter((c) => c.type === type && !c.system && (!needle || catLabel(c, byId).toLowerCase().includes(needle))) })).filter((g) => g.items.length);
  const flat = [...(allowNone && !needle ? [null] : []), ...groups.flatMap((g) => g.items)];
  const at = Math.min(hi, flat.length - 1);
  useEffect(() => { list.current?.querySelector('.hi')?.scrollIntoView({ block: 'nearest' }); }, [at, needle]);
  const key = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi(Math.min(at + 1, flat.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(Math.max(at - 1, 0)); }
    else if (e.key === 'Enter' && flat.length) { e.preventDefault(); onPick(flat[at] ? flat[at].id : null); }
  };
  const item = (c) => { const i = flat.indexOf(c); return html`<button key=${c ? c.id : 'none'} class=${'catpick-item' + (c && c.id === value ? ' on' : '') + (c && c.parent_id && !needle ? ' sub' : '') + (i === at ? ' hi' : '')} onMouseEnter=${() => setHi(i)} onClick=${() => onPick(c ? c.id : null)}>
    <span class="dot" style=${{ background: c ? TYPE_DOT[c.type] : '#cbd2d9' }}></span><span class="grow">${c ? (needle ? catLabel(c, byId) : c.name) : 'Uncategorized'}</span>${c && c.id === value ? html`<${Icon} name="check" size=${14} />` : ''}
  </button>`; };
  return html`<div class="catpick">
    <div class="catpick-search"><${Icon} name="search" size=${14} /><input ref=${input} placeholder="Search categories…" aria-label="Search categories" value=${q} onInput=${(e) => { setQ(e.target.value); setHi(0); }} onKeyDown=${key} /></div>
    <div class="catpick-list" ref=${list}>
      ${allowNone && !needle && item(null)}
      ${groups.map((g) => html`<div key=${g.type}><div class="catpick-group">${types[g.type]}</div>${g.items.map(item)}</div>`)}
      ${!flat.length && html`<div class="empty-small">No category matches “${q}”. Add one under Categories.</div>`}
    </div>
  </div>`;
}

/** Searchable category picker (type to filter, arrows + Enter to choose). `cats` is the flat list from the API. */
export function CategoryPicker({ cats, types, value, onChange, children, allowNone = true, align }) {
  return html`<${Popover} button=${children} width=${300} align=${align}>${(close) => html`<${CatList} cats=${cats} types=${types} value=${value} allowNone=${allowNone} onPick=${(id) => { close(); onChange(id); }} />`}<//>`;
}

export function CatChip({ cat, split }) {
  if (split) return html`<span class="catchip"><${Icon} name="split" size=${13} /><span class="chip-text">Split in ${split}</span></span>`;
  if (!cat) return html`<span class="catchip none"><span class="dot" style="background:#cbd2d9"></span><span class="chip-text">Uncategorized</span></span>`;
  return html`<span class="catchip"><span class="dot" style=${{ background: TYPE_DOT[cat.type] }}></span><span class="chip-text">${cat.name}</span></span>`;
}

/** Plain <select> of categories, optionally preceded by the bank accounts (journal entries). */
export function CategorySelect({ cats, types, value, onChange, accounts, placeholder = 'Choose…' }) {
  const byId = new Map(cats.map((c) => [c.id, c]));
  return html`<select value=${value ?? ''} onChange=${(e) => onChange(e.target.value)}>
    <option value="">${placeholder}</option>
    ${accounts && html`<optgroup label="Bank accounts">${accounts.map((a) => html`<option key=${'a' + a.id} value=${'account:' + a.id}>${a.name}${a.last4 ? ' ••' + a.last4 : ''}</option>`)}</optgroup>`}
    ${TYPE_ORDER.map((t) => { const items = cats.filter((c) => c.type === t && (accounts || !c.system)); return items.length ? html`<optgroup key=${t} label=${types[t]}>${items.map((c) => html`<option key=${c.id} value=${accounts ? 'category:' + c.id : c.id}>${catLabel(c, byId)}</option>`)}</optgroup>` : null; })}
  </select>`;
}

export function Empty({ icon = 'inbox', title, children }) {
  return html`<div class="empty"><div class="empty-icon"><${Icon} name=${icon} size=${22} /></div><h3>${title}</h3><p>${children}</p></div>`;
}

export function Segmented({ value, options, onChange, label }) {
  return html`<div class="seg" role="group" aria-label=${label}>${options.map((o) => html`<button key=${o.value} class=${value === o.value ? 'on' : ''} aria-pressed=${value === o.value} onClick=${() => onChange(o.value)}>${o.label}</button>`)}</div>`;
}

/** Date range menu used by lists and reports. */
export function RangeMenu({ biz, from, to, onChange, asof, allowAll }) {
  const ps = presets(biz);
  const preset = ps.find((p) => p.from === from && p.to === to);
  const label = asof ? `As of ${shortDate(to)}` : preset ? preset.label : from || to ? `${from ? shortDate(from) : '…'} – ${to ? shortDate(to) : '…'}` : 'All dates';
  return html`<${Popover} width=${250} button=${html`<button class=${'btn' + (allowAll && (from || to) ? ' active' : '')}>${label}<${Icon} name="down" size=${14} /></button>`}>
    ${(close) => html`<div class="menu">
      ${allowAll && html`<button class=${'menu-item' + (!from && !to ? ' on' : '')} onClick=${() => { close(); onChange({ from: '', to: '' }); }}>All dates</button>`}
      ${ps.slice(allowAll ? 1 : 0).map((p) => html`<button key=${p.key} class=${'menu-item' + (preset?.key === p.key ? ' on' : '')} onClick=${() => { close(); onChange({ from: p.from, to: p.to }); }}>${asof ? `End of ${p.label.toLowerCase()}` : p.label}</button>`)}
      <div class="menu-sep" />
      <div class="menu-form">
        ${!asof && html`<label>From<input type="date" value=${from || ''} onChange=${(e) => (e.target.value || allowAll) && onChange({ from: e.target.value, to })} /></label>`}
        <label>${asof ? 'As of' : 'To'}<input type="date" value=${to || ''} onChange=${(e) => (e.target.value || allowAll) && onChange({ from, to: e.target.value })} /></label>
      </div>
    </div>`}
  <//>`;
}
