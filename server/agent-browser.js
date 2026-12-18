// The caller checks each action against the current task policy. The agent has
// no click, submit, arbitrary JavaScript, file, cookie or takeover primitive.
import { randomUUID } from 'node:crypto';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { publicUrl, publicAddress, publicRequest } from './agent-network.js';

const sessions = new Map();
const opening = new Map();
const busy = new Set();
const lifetime = 900; // seconds, also enforced by Browserbase if this process exits
const changed = 'This page has changed or expired. Open it again before preparing the form.';
class BrowserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
function check(condition, message = changed, status = 409) {
  if (!condition) throw new BrowserError(message, status);
}
function current(scope) {
  const s = sessions.get(scope);
  return s && s.expires > Date.now() ? s : null;
}

async function exclusive(scope, action) {
  check(typeof scope === 'string' && scope.length, 'Select a conversation.', 400);
  check(!busy.has(scope), 'Another browser action is in progress.');
  busy.add(scope);
  try { return await action(); }
  catch (error) {
    if (error instanceof BrowserError) throw error;
    // Network and Playwright errors may contain a key, session URL or client data.
    throw new BrowserError('Unable to load this page securely. Check the address or try again.', 502);
  } finally { busy.delete(scope); }
}

const clean = (s, n = 120) => (s || '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0,n);
const paragraph = /^(?:p|br|li|div|tr|section|h[1-6])$/;
const paragraphs = pieces => pieces.join(' ').split('\n').map(t=>clean(t,9000)).filter(Boolean).join('\n\n').slice(0,9000);
const sensitive = /ssn|social.?security|tax.?id|\b(?:ein|tin|itin|otp|cvc|cvv|pin|dob)\b|employer.?identification|card.?number|credit.?card|cc-|routing|bank.?account|passw|secret|signature|captcha|birth.?date|date.?of.?birth|one.?time|verification.?code/i;

// Read text, links and a narrow set of fields. Never read form values, hidden
// fields, passwords, attestations, payment inputs, script bodies or file inputs.
async function extract(html, url) {
  const { parse } = await import('parse5');
  const labels = new Map(), candidates = [], links = new Map(), words = [], content = [];
  let title = '', index = 0;
  const visit = (node, depth, hidden, label, link, select, option, rank = 1) => {
    if (depth > 150) throw new Error();
    const tag = node.nodeName;
    const a = Object.fromEntries((node.attrs || []).map(({name, value}) => [name, value]));
    hidden ||= 'hidden' in a || a['aria-hidden'] === 'true' ||
      ['noscript','template','style','script','iframe','svg'].includes(tag) || (tag === 'fieldset' && 'disabled' in a);
    // Put useful destinations ahead of long navigation menus on government sites.
    if (tag === 'main' || tag === 'article' || a.role === 'main') rank = 2;
    if (tag === 'nav' || tag === 'header' || tag === 'footer' || a.role === 'navigation') rank = 0;
    if (tag === 'title' && !title) title = clean(node.childNodes?.[0]?.value);
    if (tag === 'label') {
      label = {text:''};
      if (a.for) labels.set(a.for, label);
    }
    if (tag === 'a' && a.href && !a.href.startsWith('#') && links.size < 500) {
      try {
        const href = publicUrl(new URL(a.href, url)).href;
        if (!hidden && href !== url && (!links.has(href) || links.get(href).rank < rank) && href.length <= 600) {
          link = {label:'', url:href,rank};
          links.set(href, link);
        }
      } catch { /* Ignore private or unsupported links. */ }
    }
    if (['input','select','textarea'].includes(tag)) {
      const type = tag === 'input' ? (a.type || 'text').toLowerCase() : tag;
      index++;
      if (!hidden && !('disabled' in a || 'readonly' in a || 'multiple' in a) &&
          ['text','email','tel','url','search','date','number','textarea','select'].includes(type) &&
          candidates.length < 50) {
        const f = {index:index-1, a, type, label};
        candidates.push(f);
        if (type === 'select') { select = f; f.options = []; }
      }
      if (tag !== 'select') return;
    }
    if (tag === 'option' && select && !('disabled' in a) && select.options.length < 80) {
      option = {text:''};
      select.options.push(option);
    }
    if (tag === '#text' && !hidden) {
      const value = node.value.replace(/\s+/g,' ');
      words.push(value);
      if (rank === 2) content.push(value);
      if (link) link.label += node.value;
      if (label && !select) label.text += node.value;
      if (option) option.text += node.value;
    }
    const block = !hidden && paragraph.test(tag);
    if (block) { words.push('\n'); if (rank===2) content.push('\n'); }
    for (const child of node.childNodes || []) visit(child,depth+1,hidden,label,link,select,option,rank);
    if (block) { words.push('\n'); if (rank===2) content.push('\n'); }
  };
  visit(parse(html), 0, false);
  const fields = [];
  for (const {index, a, type, label:parent, options} of candidates) {
    const label = clean(labels.get(a.id)?.text || parent?.text || a['aria-label'] || a.placeholder || a.name || a.id);
    if (!label || sensitive.test([label, a.name, a.id, a.autocomplete, a.placeholder, a['aria-label']].join(' '))) continue;
    const field = {id:'f'+(fields.length+1), label, type, index, name:a.name || '', domId:a.id || ''};
    if (options) field.options = options.map(o=>clean(o.text)).filter(Boolean);
    if (field.name.length > 150 || field.domId.length > 150) continue;
    fields.push(field);
  }
  const mainText = paragraphs(content);
  return {title:title || new URL(url).hostname, text:mainText.length >= 200 ? mainText : paragraphs(words), fields,
    links:[...links.values()].sort((a,b)=>b.rank-a.rank).slice(0,80)
      .map(l=>({url:l.url,label:clean(l.label) || new URL(l.url).hostname}))};
}

// Untrusted markup can be pathological. Bound parser time and memory off the
// accounting server's event loop, even for smaller than the maximum page size.
if (workerData?.agentReader === true) {
  parentPort.postMessage(await extract(workerData.html, workerData.url));
}
function parsePage(html, url) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData:{agentReader:true,html,url}, execArgv:[],
      resourceLimits:{maxOldGenerationSizeMb:96},
    });
    const timer = setTimeout(() => worker.terminate(), 4000);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('Unable to parse this page.')); });
  });
}

async function readPage(url, signal) {
  const {status, text, headers} = await publicRequest(url, {
    maxBytes:2_000_000, signal, headers:{Accept:'text/html, text/plain', 'User-Agent':'CuadraBooks/1.0 (public page reader)'},
  });
  if (status >= 300 && status < 400 && headers.location) {
    const next = publicUrl(new URL(headers.location,url));
    return {title:'Redirect',text:'This address redirects to the link below. Open that public destination next if relevant.',
      fields:[], links:[{label:next.hostname, url:next.href}]};
  }
  check(status === 200, 'The website did not return a readable page. Try opening the link yourself.', 502);
  const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type === 'text/plain') return {title:url.hostname, text:clean(text,9000), links:[], fields:[]};
  check(['text/html','application/xhtml+xml'].includes(type), 'Only public web pages and plain text are supported.', 415);
  return parsePage(text, url.href);
}

async function browserbase(apiKey, path, payload) {
  const headers = {'X-BB-API-Key':apiKey, 'Content-Type':'application/json'};
  const result = await publicRequest('https://api.browserbase.com/v1/sessions'+path, {
    method:payload ? 'POST' : 'GET', headers, body:payload ? JSON.stringify(payload) : undefined, maxBytes:100_000,
  });
  check(result.status >= 200 && result.status < 300,
    'Browserbase could not complete this request. Check the key, project and session limits.', 502);
  return JSON.parse(result.text);
}
function providerLink(value, protocol) {
  const url = new URL(value);
  check(url.protocol === protocol && /(^|\.)browserbase\.com$/.test(url.hostname) &&
    !url.username && !url.password && !url.port, 'Invalid Browserbase session link.', 502);
  return url.href;
}

async function release(s) {
  if (!s) return;
  clearTimeout(s.timer);
  // No keep-alive. Dropping CDP ends the session even if the API is unavailable.
  await Promise.allSettled([
    s.browser?.close(),
    s.id && browserbase(s.apiKey,'/'+s.id,{status:'REQUEST_RELEASE'}),
  ]);
}

// All site execution happens in an ephemeral cloud browser. No local Chrome,
// persistent context, account cookies, credential reuse or automatic CAPTCHA.
async function cloudPage(s, url, projectId, signal) {
  await publicAddress(url, signal);
  const { chromium } = await import('playwright-core');
  signal.throwIfAborted();
  const session = await browserbase(s.apiKey, '', {
    projectId:projectId || undefined, timeout:lifetime, keepAlive:false,
    browserSettings:{recordSession:false, logSession:false, solveCaptchas:false,
      ignoreCertificateErrors:false, allowedDomains:[url.hostname]},
  });
  check(/^[a-zA-Z0-9-]{1,100}$/.test(session.id || ''), 'Invalid Browserbase session.', 502);
  s.id = session.id;
  signal.throwIfAborted();
  s.browser = await chromium.connectOverCDP(providerLink(session.connectUrl,'wss:'), {timeout:12_000});
  signal.throwIfAborted();
  // Aborting a stalled navigation or page evaluation closes its transport.
  s.abort = () => s.browser.close().catch(()=>{});
  signal.addEventListener('abort',s.abort,{once:true});
  const context = s.browser.contexts()[0];
  const page = context.pages()[0] || await context.newPage();
  const cdp = await context.newCDPSession(page);
  const exact = url.href.split('#')[0];
  let mainRequest = true, offline = false;
  const blockPopup = other => { if (other !== page) other.close().catch(()=>{}); };
  context.on('page', blockPopup);
  // CDP pauses each redirect hop, unlike Playwright route.continue(). Only
  // allow the approved document and same-origin GET resources while rendering.
  cdp.on('Fetch.requestPaused', ({requestId, request, resourceType, redirectedRequestId}) => {
    let allow = false;
    try {
      allow = !offline && !redirectedRequestId && request.method === 'GET' && publicUrl(request.url).origin === url.origin;
      if (resourceType === 'Document') {
        allow &&= mainRequest && request.url === exact;
        mainRequest = false;
      }
    } catch { /* Fail closed. */ }
    const action = allow ? cdp.send('Fetch.continueRequest',{requestId})
      : cdp.send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
    action.catch(()=>{});
  });
  await cdp.send('Network.setBypassServiceWorker',{bypass:true});
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  const response = await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:15_000});
  check(response?.ok() && page.url() === url.href, 'This page redirected or could not be opened. Try its final address.', 502);
  // Take the page offline before presenting fields. Only explicit human
  // takeover reconnects the site. Never send its data back after takeover.
  offline = true;
  await context.setOffline(true);
  // Do not detach CDP while offline. Chromium can reset the network override
  // on session detachment. Keep request interception in place as a second gate.
  s.resume = async () => {
    await cdp.send('Fetch.disable');
    await cdp.detach();
    context.off('page',blockPopup);
    await context.setOffline(false);
    s.resume = null;
  };
  const html = await page.evaluate(() => document.documentElement.outerHTML.slice(0,2_000_001));
  check(typeof html === 'string' && html.length <= 2_000_000, 'This page is too large to inspect.', 413);
  s.page = page;
  return parsePage(html,url.href);
}

// No selectors, scripts or event names supplied by the model. Check that the
// entire batch still matches before writing. Never press a key or submit a form.
async function writeDraft(s, entries) {
  check(s.page.url() === s.url);
  const ok = await s.page.evaluate(({url, entries}) => {
    if (location.href !== url || navigator.onLine) return false;
    const controls = document.querySelectorAll('input,select,textarea');
    const edits = [];
    for (const {field, value} of entries) {
      const el = controls[field.index];
      if (!el || !el.getClientRects().length || el.matches(':disabled,[readonly],[hidden],[multiple]') ||
          el.name !== field.name || el.id !== field.domId ||
          (el.tagName === 'INPUT' ? el.type : el.localName) !== field.type) return false;
      const option = field.type === 'select' ? [...el.options].find(o=>!o.disabled && o.label.trim() === value) : null;
      if (field.type === 'select' && !option) return false;
      edits.push([el, option ? option.value : value]);
    }
    for (const [el, value] of edits) el.value = value;
    return edits.every(([el,value])=>el.value === value);
  }, {url:s.url, entries});
  check(ok && s.page.url() === s.url);
}

export function browserStatus(scope) {
  const s = current(scope);
  if (!s) return null;
  const {mode, title, url, pageId, takenOver, expires} = s;
  return {mode,title,url,pageId,takenOver,expiresAt:new Date(expires).toISOString(), draft:[...s.draft].map(([id,entry])=>({id,...entry}))};
}

// Keep the whole model/UI payload bounded, including escaped strings, large
// option lists and URLs. Only exposed field IDs are accepted for later fills.
function snapshotFor(s, {text, links, fields}) {
  const out = {url:s.url,mode:s.mode,pageId:s.pageId,title:s.title,fields:[],links:[],text:''};
  let left = 25_000 - JSON.stringify(out).length;
  for (const {id,label,type,options} of fields) {
    const field = {id,label,type,...(options && {options})};
    const size = JSON.stringify(field).length + 1;
    if (size > left - 10_000) continue;
    out.fields.push(field);
    left -= size;
  }
  for (const link of links) {
    const size = JSON.stringify(link).length + 1;
    if (size > left - 6000) continue;
    out.links.push(link);
    left -= size;
  }
  out.text = text;
  while (out.text && JSON.stringify(out.text).length > left) out.text = out.text.slice(0, Math.floor(out.text.length * .9));
  return out;
}

export function browserSnapshot(scope) {
  const s = current(scope);
  return !s || s.takenOver ? null : structuredClone(s.snapshot);
}

export async function browserOpen(scope, input, {apiKey,projectId,version,signal} = {}) {
  const url = publicUrl(input);
  return exclusive(scope, async () => {
    const old = sessions.get(scope);
    check(!current(scope)?.takenOver, 'You control this browser. Close it to open another page.');
    check(!current(scope)?.draft.size, 'Close this form draft before opening another page.');
    check((old || sessions.size < 100) && opening.size < 8,
      'There are too many open pages. Please try again later.', 429);
    sessions.delete(scope);
    const controller = new AbortController();
    const stop = AbortSignal.any([signal,controller.signal,AbortSignal.timeout(45_000)].filter(Boolean));
    const s = {url:url.href, pageId:randomUUID(), mode:apiKey ? 'cloud' : 'reader',
      expires:Date.now()+lifetime*1000, apiKey, version, takenOver:false, draft:new Map()};
    opening.set(scope, {controller,version});
    try {
      await release(old);
      stop.throwIfAborted();
      const {text, links, title, fields} = apiKey
        ? await cloudPage(s,url,projectId,stop) : await readPage(url,stop);
      stop.throwIfAborted();
      s.title = title;
      s.snapshot = snapshotFor(s,{text,links,fields});
      s.fields = fields.filter(f => s.snapshot.fields.some(x=>x.id === f.id));
      s.timer = setTimeout(() => {
        if (sessions.get(scope) === s) {
          sessions.delete(scope);
          release(s).catch(()=>{});
        }
      }, s.expires-Date.now()).unref();
      sessions.set(scope,s);
      return browserSnapshot(scope);
    } catch (e) { await release(s); throw e; }
    finally {
      if (s.abort) stop.removeEventListener('abort',s.abort);
      opening.delete(scope);
    }
  });
}

// Removing or replacing a key invalidates all tabs under that configuration,
// including sessions that are still connecting. Never look up tabs by raw key.
export async function browserRevoke(version) {
  if (!version) return;
  for (const item of opening.values()) if (item.version === version) item.controller.abort();
  const releases = [];
  for (const [scope,s] of sessions) if (s.version === version) {
    sessions.delete(scope);
    releases.push(release(s));
  }
  await Promise.all(releases);
}

export async function browserFill(scope, {pageId,fields}) {
  return exclusive(scope, async () => {
    const s = current(scope);
    check(s && !s.takenOver && s.pageId === pageId);
    check(Array.isArray(fields) && fields.length && fields.length <= 30, 'Choose 1 to 30 fields.', 400);
    const ids = new Set();
    const entries = fields.map(item => {
      const field = s.fields.find(f=>f.id === item?.id);
      check(field && !ids.has(field.id));
      ids.add(field.id);
      const value = item.value;
      check(typeof value === 'string' && value.length <= 1000 && !/[\p{C}]/u.test(value) &&
        !/\b(?:\d{3}-?\d{2}-?\d{4}|\d\d-\d{7}|(?:\d[ -]?){13,19})\b/.test(value) &&
        (!field.options || field.options.includes(value)), 'Enter valid, non-sensitive form values.', 400);
      return {field,value};
    });
    if (s.page) await writeDraft(s, entries);
    check(current(scope) === s);
    // A model call may see only its approved fields, never manual edits.
    const filled = entries.map(({field,value}) => {
      const draft = {label:field.label,value};
      s.draft.set(field.id,draft);
      return draft;
    });
    return {mode:s.mode,url:s.url,filled,submitted:false};
  });
}

// Live links are bearer credentials. Only the authorized UI route may call
// this function. Do not store, log, put in transcripts or send to a provider.
export async function browserTakeover(scope) {
  return exclusive(scope, async () => {
    const s = current(scope);
    check(s?.mode === 'cloud' && s.browser.isConnected(), 'Open a cloud browser first.');
    const info = await browserbase(s.apiKey, '/'+s.id+'/debug?expiresIn=120');
    const url = providerLink(info.debuggerFullscreenUrl,'https:');
    check(!url.includes(s.apiKey) && !url.includes(encodeURIComponent(s.apiKey)), 'Invalid Browserbase Live View link.', 502);
    check(current(scope) === s);
    s.takenOver = true;
    await s.resume?.();
    check(current(scope) === s);
    return {url};
  });
}

export async function browserClose(scope) {
  return exclusive(scope, async () => {
    const s = sessions.get(scope);
    sessions.delete(scope);
    await release(s);
  });
}
