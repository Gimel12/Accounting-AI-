import { html, useRef, useState, Icon, Field, confirmDialog } from './lib.js';

function Routine({ instructions, retry = false }) {
  const [copyState, setCopyState] = useState('');
  const [show, setShow] = useState(false);
  const text = useRef();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(instructions);
      setCopyState('copied');
    } catch {
      setCopyState('manual');
      setShow(true);
      requestAnimationFrame(() => { text.current?.focus(); text.current?.select(); });
    }
  };
  return html`<section class="ags-card agg-routine">
    <h3>${retry ? 'Check your routine' : '1. Create a webhook routine'}</h3>
    <p>${retry ? 'Compare the instructions below with your routine in Grok Bot.' : 'Paste these instructions into the dedicated Grok Bot. Open the routine settings to get the URL and key.'}</p>
    <div class="ags-row agg-copy">
      <button type="button" class="btn" onClick=${copy}>
        <${Icon} name=${copyState === 'copied' ? 'check' : 'file'} size=${15}/>
        ${copyState === 'copied' ? 'Copied' : 'Copy instructions'}
      </button>
      <button type="button" class="btn ghost" aria-expanded=${show} onClick=${() => setShow(!show)}>${show ? 'Hide' : 'Preview'}</button>
      <a href="https://docs.grok.com/grok-bot/routine-triggers" target="_blank" rel="noopener noreferrer">Setup guide</a>
    </div>
    ${show && html`<div>
      <textarea aria-label="Routine instructions" readonly rows="6" spellcheck="false" ref=${text} value=${instructions}/>
      ${copyState === 'manual' && html`<p role="status">Copy the selected text and paste it into Grok Bot.</p>`}
    </div>`}
  </section>`;
}

function LinkForm({ busy, link, clear, error }) {
  const [confirmed, setConfirmed] = useState(false);
  const submit = e => {
    e.preventDefault();
    if (!confirmed || busy) return;
    const { bot, email, webhook, bearer } = e.currentTarget.elements;
    const url = webhook.value.trim();
    const key = bearer.value.trim().replace(/^(?:Authorization:\s*)?Bearer\s+/i, '');
    const reject = (field, reason) => {
      field.setCustomValidity(reason);
      field.reportValidity();
    };
    if (!bot.value.trim()) return reject(bot, 'Enter the name of your Grok Bot.');
    if (!/^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[a-zA-Z0-9_-]{5,200}$/.test(url)) {
      return reject(webhook, 'Use the HTTPS webhook URL from api2.cursor.sh/automations/webhook/.');
    }
    if (!/^[!-~]{8,2048}$/.test(key)) return reject(bearer, 'Paste the bearer key from the routine settings.');
    bearer.value = '';
    link({ name: bot.value.trim(), email: email.value.trim(), url, key, confirmed });
  };
  return html`<form class="ags-stack agg-link" autocomplete="off" onSubmit=${submit}
    onInput=${e => { e.target.setCustomValidity(''); clear(); }}>
    <h3>2. Link the routine</h3>
    <div class="ags-fields">
      <${Field} label="Bot name"><input name="bot" required maxlength="40" placeholder="Research" disabled=${busy}/><//>
      <${Field} label="Grok login email"><input name="email" type="email" required maxlength="254" spellcheck="false" placeholder="you@business.com" disabled=${busy}/><//>
    </div>
    <${Field} label="Webhook URL"><input type="url" name="webhook" required maxlength="512" spellcheck="false" autocapitalize="none"
      placeholder="https://api2.cursor.sh/automations/webhook/…" disabled=${busy}/><//>
    <${Field} label="Routine bearer key"><input type="password" name="bearer" required autocomplete="off" spellcheck="false"
      placeholder="Paste the key or Bearer header" disabled=${busy}/><//>
    <label class="check agg-confirm">
      <input type="checkbox" required checked=${confirmed} disabled=${busy} onChange=${e => setConfirmed(e.target.checked)}/>
      <span>This Grok account is dedicated to this login and business for internal use only. I’ll keep sensitive data out.</span>
    </label>
    ${error && html`<p role="alert" class="form-error">${error}</p>`}
    <div class="ags-actions">
      <button class="btn primary" type="submit" disabled=${busy || !confirmed}><${Icon} name="plug" size=${15}/>${busy ? 'Linking…' : 'Link and test'}</button>
    </div>
  </form>`;
}

export function GrokPanel({ data, post, refresh, onBusy, managed }) {
  const [action, setAction] = useState('');
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState(false);
  const pending = useRef(false);
  const busy = !!action;
  const run = async (kind, fn) => {
    if (pending.current) return;
    pending.current = true; onBusy?.(true); setAction(kind); setError(''); setRemoved(false);
    try { await fn(); setRemoved(kind === 'remove'); }
    catch (e) { setError(e.message || 'Please try again.'); }
    finally { pending.current = false; onBusy?.(false); setAction(''); }
  };
  const link = body => run('link', () => post('/grok/link', body));
  const unlink = async () => {
    if (await confirmDialog({ title: 'Unlink Grok Bot?', danger: true, confirmLabel: 'Unlink bot',
      body: 'This removes the saved connection. Tasks already sent may continue. Stop those tasks and disable the routine in Grok Bot.' })) {
      run('remove', () => post('/grok/remove', {}));
    }
  };
  const { grokSetup: setup, grokInstructions: instructions, grokAllowed: allowed } = data;
  const verified = allowed && setup?.status === 'verified' && !!data.grok?.id;
  const testing = setup?.status === 'testing';
  const failed = setup?.status === 'failed';
  const ready = instructions && instructions !== 'Configure the public HTTPS origin first.';
  return html`<div class="ags-stack agg-panel">
    ${removed && html`<p role="status" class="ok-text">Grok Bot unlinked.</p>`}
    ${!allowed ? html`<div class="ags-card ags-row"><span class="ags-icon"><${Icon} name="lock" size=${18}/></span>
      <div><h3>Grok computer is off</h3><p>${managed ? 'Use Edit access to enable Grok computer for this login and business.' : 'Ask your accountant to enable Grok computer for your login and this business.'}</p></div></div>`
      : !ready ? html`<p role="alert">Ask the administrator to configure the public HTTPS address for receiving replies.</p>`
      : !setup && html`
        <div><h3>${managed ? 'Connect the client’s dedicated Grok Bot' : 'Connect your Grok Bot'}</h3><p>Bots on one Grok login share files and browser sessions. Controls and approvals stay in Grok. No model key needed.</p></div>
        <${Routine} instructions=${instructions}/>
        <${LinkForm} busy=${busy} link=${link} error=${error} clear=${() => setError('')}/>`}
    ${setup && html`
      <div class="ags-card ags-row" role="status">
        <span class="ags-icon"><${Icon} name=${!allowed ? 'lock' : verified ? 'check' : failed ? 'alert' : 'clock'} size=${19}/></span>
        <div class="grow"><b>${setup.name}</b><p>${setup.hostname}</p></div>
        <span class=${'ags-state' + (!allowed || failed ? ' agg-off' : '')}>${!allowed ? 'Off' : verified ? 'Verified' : failed ? 'Test failed' : 'Waiting'}</span>
      </div>
      ${allowed && (verified ? html`<p>Test reply received. This bot is ready for internal tasks. Review actions and control its computer in Grok. Keep sensitive data out.</p>`
        : failed ? html`<p class="form-error" role="alert">${setup.error || 'No test reply received. Check the routine in Grok Bot.'}</p>`
        : html`<p>Waiting up to 5 minutes for a test reply. Check Grok Bot for approval requests. This status updates automatically.</p>`)}
      ${error && html`<p role="alert" class="form-error">${error}</p>`}
      <div class="ags-actions">
        <button type="button" class="btn danger-text" disabled=${busy} onClick=${unlink}>${action === 'remove' ? 'Unlinking…' : 'Unlink'}</button>
        ${allowed && ready && (testing ? html`<button type="button" class="btn" disabled=${busy} onClick=${() => run('refresh', refresh)}>
          <${Icon} name="refresh" size=${15}/>${action === 'refresh' ? 'Checking…' : 'Check status'}</button>`
          : html`<button type="button" class="btn" disabled=${busy} onClick=${() => run('test', () => post('/grok/test', {}))}>
            <${Icon} name="refresh" size=${15}/>${action === 'test' ? 'Starting…' : 'Test again'}</button>`)}
      </div>
      ${allowed && failed && ready && html`<${Routine} retry instructions=${instructions}/><p>To replace the URL or key, unlink this bot and connect again.</p>`}
    `}
  </div>`;
}
