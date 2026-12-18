import { html, useState, Icon, Field, confirmDialog } from './lib.js';

function hostAddress(input) {
  if (!/^https:\/\/[^@/\\?#\s]+(?:\/v1)?\/?$/i.test(input)) return null;
  try {
    const address = new URL(input);
    if (address.port || !address.hostname.includes('.') || /^\d+(\.\d+){3}$/.test(address.hostname) ||
        !/^\/(?:v1\/?)?$/.test(address.pathname)) return null;
    return address.origin + (address.pathname === '/' ? '' : '/v1');
  } catch { return null; }
}

export function HermesPanel({ data: { hermes, hermesAllowed }, save, busy, clear, managed }) {
  const [confirmed, setConfirmed] = useState(false);
  const submit = e => {
    e.preventDefault();
    if (busy || !confirmed || !hermesAllowed || hermes) return;
    const { computer, host, serverKey } = e.currentTarget.elements;
    const name = computer.value.trim();
    const url = hostAddress(host.value.trim());
    const key = serverKey.value.trim();
    const reject = (field, reason) => {
      field.setCustomValidity(reason);
      field.reportValidity();
    };
    if (!name) return reject(computer, 'Give this computer a name.');
    if (!url) return reject(host, 'Enter a public HTTPS domain with no path except an optional /v1.');
    if (!/^[!-~]{16,2048}$/.test(key)) return reject(serverKey, 'Paste the API_SERVER_KEY value with 16 to 2,048 characters and no spaces.');
    serverKey.value = '';
    save('/hermes/link', { name, url, key, confirmed }, 'Hermes connected.');
  };
  const unlink = async () => {
    if (await confirmDialog({ title: 'Unlink Hermes?', danger: true, confirmLabel: 'Unlink computer',
      body: 'This removes the saved connection for this login and business. Tasks already sent may continue. Stop those tasks in Hermes.' })) {
      save('/hermes/remove', {}, 'Hermes unlinked.');
    }
  };
  return html`<div class="ags-stack agg-panel">
    ${!hermesAllowed && html`<div class="ags-card ags-row"><span class="ags-icon"><${Icon} name="lock" size=${18}/></span>
      <div><h3>Hermes is off</h3><p>${managed ? 'Use Edit access to enable Hermes computer for this login and business.' : 'Ask your accountant to enable Hermes for your login and this business.'}</p></div></div>`}
    ${hermes ? html`
      <div class="ags-card ags-row" role="status">
        <span class="ags-icon"><${Icon} name=${hermesAllowed ? 'desktop' : 'lock'} size=${19}/></span>
        <div class="grow"><bdi><b>${hermes.name}</b></bdi><p>${hermes.hostname.endsWith('.hermes.private')?'Private network · Owner only':hermes.hostname}</p>
          ${hermes.model && html`<p>Agent · <bdi>${hermes.model}</bdi></p>`}</div>
        <span class=${'ags-state' + (hermesAllowed ? '' : ' agg-off')}>${hermesAllowed ? 'Connected' : 'Off'}</span>
      </div>
      ${hermesAllowed && (hermes.hostname.endsWith('.hermes.private')
        ? html`<p>This profile runs on your Mac. Keep it awake and connected to Tailscale during scheduled work. Only tasks you send to Hermes go to this profile.</p>`
        : html`<p>This computer receives tasks sent to Hermes from this login. Review critical actions directly in Hermes using the controls set up by its owner.</p>`)}
      <div class="ags-actions"><button type="button" class="btn danger-text" disabled=${busy} onClick=${unlink}>${busy ? 'Unlinking…' : 'Unlink'}</button></div>`
    : hermesAllowed && html`
      <div><h3>Connect a dedicated Hermes computer</h3>
        <p>Use a standalone host for this client. Avoid shared or personal gateways. The owner can configure a cloud model in Hermes.</p>
      </div>
      <form class="ags-stack agg-link" autocomplete="off" onSubmit=${submit} onInput=${e => { e.target.setCustomValidity(''); clear(); }}>
        <${Field} label="Computer name"><input name="computer" required maxlength="40" placeholder="Research" disabled=${busy}/><//>
        <${Field} label="Hermes server URL" hint="Use a trusted public HTTPS domain. You can include /v1.">
          <input name="host" type="url" required maxlength="512" placeholder="https://hermes.example.com" spellcheck="false" autocapitalize="none" disabled=${busy}/>
        <//>
        <${Field} label="API_SERVER_KEY" hint="Use the server key from Hermes. Never paste a model provider key.">
          <input name="serverKey" type="password" required minlength="16" placeholder="At least 16 characters" autocomplete="off" spellcheck="false" disabled=${busy}/>
        <//>
        <label class="check agg-confirm">
          <input type="checkbox" required checked=${confirmed} disabled=${busy} onChange=${e => setConfirmed(e.target.checked)}/>
          <span>This client has an isolated host, private browser and separate credentials. The owner has set up human review in Hermes for critical actions.</span>
        </label>
        <div class="ags-row ags-check-host">
          <p class="grow">We check the server’s capabilities without sending a task.</p>
          <button class="btn primary" type="submit" disabled=${busy || !confirmed}><${Icon} name="plug" size=${15}/>${busy ? 'Checking…' : 'Verify and link'}</button>
        </div>
      </form>`}
  </div>`;
}
