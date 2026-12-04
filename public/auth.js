import { html, useState, useEffect, useRef, api, Field, Modal, toast } from './lib.js';

function Brand() {
  return html`<div class="auth-brand"><img src="/icon.svg" alt="" width="39" height="39" /><span>Nexgen<span class="brand-light">_accounting</span></span></div>`;
}

function LoginFrame({ children }) {
  return html`<main class="login-page">
    <section class="login-art" aria-label="Nexgen_accounting">
      <${Brand} />
      <div class="ledger-art" aria-hidden="true">
        <div class="ledger-shadow"></div>
        <div class="ledger-back"></div><div class="ledger-mid"></div>
        <div class="ledger-cover"><span class="ledger-spine"></span><div class="ledger-panel"><i></i><i></i><i></i></div></div>
      </div>
      <div class="art-caption"><span class="caption-rule"></span>MrFinanceBizz</div>
    </section>
    <section class="login-pane" aria-labelledby="login-title"><div class="login-inner">
      ${children}
    </div></section>
  </main>`;
}

function PasswordSetup({ user, onLogin, logout }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async e => {
    e.preventDefault();
    if (busy) return;
    if (password !== confirm) { setError('The passwords must match.'); return; }
    setBusy(true); setError('');
    try {
      const result = await api('/auth/password', {method:'POST',body:{password}});
      setPassword(''); setConfirm(''); onLogin(result.user);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return html`<${LoginFrame}>
    <h1 class="setup-title" id="login-title">Set your password</h1>
    <p class="login-intro">Choose a password for <b>${user.username}</b> to open your workspace.</p>
    <form onSubmit=${submit}>
      <label class="login-field" for="setup-password">New password</label>
      <input id="setup-password" type="password" required minlength="12" maxlength="256" aria-describedby="password-length" autocomplete="new-password" value=${password} onInput=${e => setPassword(e.target.value)} />
      <small class="password-length" id="password-length">Use at least 12 characters.</small>
      <label class="login-field" for="setup-confirm">Confirm new password</label>
      <input id="setup-confirm" type="password" required minlength="12" maxlength="256" autocomplete="new-password" value=${confirm} onInput=${e => setConfirm(e.target.value)} />
      ${error && html`<p class="form-error" role="alert">${error}</p>`}
      <button class="login-submit" type="submit" disabled=${busy}>${busy ? 'Saving…' : 'Set password and continue'}<span aria-hidden="true">→</span></button>
    </form><button class="setup-signout" onClick=${logout}>Sign out</button>
  <//>`;
}

function Login({ onLogin }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api('/auth/login', { method: 'POST', body: { username: username.trim(), password } });
      setPassword('');
      onLogin(result.user);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  return html`<${LoginFrame}>
      <h1 id="login-title">Sign in</h1>
      <p class="login-intro">Access your accounting workspace.</p>
      <form onSubmit=${submit}>
        <label class="login-field" for="username">Username</label>
        <input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="100" required value=${username} onInput=${(e) => setUsername(e.target.value)} />
        <label class="login-field" for="password">Password</label>
        <div class="password-wrap"><input id="password" name="password" type=${visible ? 'text' : 'password'} autocomplete="current-password" required value=${password} onInput=${(e) => setPassword(e.target.value)} />
          <button class="password-toggle" type="button" aria-label=${visible ? 'Hide password' : 'Show password'} aria-pressed=${visible} onClick=${() => setVisible(!visible)}>${visible ? 'Hide' : 'Show'}</button>
        </div>
        ${error && html`<p class="form-error" role="alert">${error}</p>`}
        <button class="login-submit" type="submit" disabled=${busy}>${busy ? 'Signing in…' : 'Sign in'}<span aria-hidden="true">→</span></button>
      </form>
      <p class="signin-help">Need access or a password reset? Contact your accountant.</p>
  <//>`;
}

export function PasswordModal({ onClose, onChanged }) {
  const [currentPassword, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async (event) => {
    event.preventDefault();
    if (password !== confirmation) { setError('The new passwords must match.'); return; }
    setBusy(true); setError('');
    try {
      await api('/auth/password', { method: 'POST', body: { currentPassword, password } });
      onChanged?.(); onClose(); toast('Password changed');
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title="Change password" onClose=${onClose}><form onSubmit=${save}>
    <div class="modal-body"><${Field} label="Current password"><input type="password" autocomplete="current-password" required value=${currentPassword} onInput=${e => setCurrent(e.target.value)} /><//>
    <${Field} label="New password" hint="Use at least 12 characters."><input type="password" autocomplete="new-password" minlength="12" maxlength="256" required value=${password} onInput=${e => setPassword(e.target.value)} /><//>
    <${Field} label="Confirm new password"><input type="password" autocomplete="new-password" required value=${confirmation} onInput=${e => setConfirmation(e.target.value)} /><//>
    ${error && html`<p class="form-error" role="alert">${error}</p>`}</div>
    <div class="modal-foot"><button class="btn" type="button" onClick=${onClose}>Cancel</button><button class="btn primary" disabled=${busy}>Change password</button></div>
  </form><//>`;
}

export function AuthGate({ workspace: Workspace }) {
  const [user, setUser] = useState(undefined);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const sync = async () => {
    const id = ++generation.current;
    try {
      const result = await api('/auth/session');
      if (id === generation.current) { setUser(result.user); setError(''); }
    } catch (e) {
      if (id === generation.current) { setUser(undefined); setError(e.message); }
    }
  };
  const changed = () => localStorage.setItem('nexgen.session-change', String(Date.now()));
  const clearUser = () => {
    ++generation.current;
    for (const key of Object.keys(sessionStorage)) {
      if (/^nexgen\.\d+\.uploads$/.test(key)) sessionStorage.removeItem(key);
    }
    setUser(null); setError(''); document.title = 'Nexgen_accounting';
  };
  useEffect(() => {
    // Upload summaries contain statement names. Older versions shared one cache between logins.
    sessionStorage.removeItem('cuadra.uploads');
    sync();
    const storage = (e) => { if (e.key === 'nexgen.session-change') { setUser(undefined); sync(); } };
    const focus = () => { if (!document.hidden) sync(); };
    const restored = (e) => { if (e.persisted) { setUser(undefined); sync(); } };
    addEventListener('nexgen-session-expired', clearUser);
    addEventListener('storage', storage); addEventListener('pageshow', restored);
    addEventListener('focus', focus); document.addEventListener('visibilitychange', focus);
    return () => {
      removeEventListener('nexgen-session-expired', clearUser);
      removeEventListener('storage', storage); removeEventListener('pageshow', restored);
      removeEventListener('focus', focus); document.removeEventListener('visibilitychange', focus);
    };
  }, []);
  const logout = async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
      history.replaceState(null, '', location.pathname);
      clearUser(); changed();
    } catch (e) { toast(e.message, 'error'); }
  };
  const login = (account) => { ++generation.current; setUser(account); setError(''); changed(); };
  if (error) return html`<div class="welcome"><h1>Unable to open your workspace</h1><p>${error}</p><button class="btn primary" onClick=${sync}>Try again</button></div>`;
  if (user === undefined) return html`<div class="loading full" role="status">Opening workspace…</div>`;
  if (!user) return html`<${Login} onLogin=${login} />`;
  if (user.mustChangePassword) return html`<${PasswordSetup} key=${user.id} user=${user} onLogin=${login} logout=${logout} />`;
  return html`<${Workspace} key=${user.id + '/' + JSON.stringify(user.grants)} user=${user} logout=${logout} />`;
}
