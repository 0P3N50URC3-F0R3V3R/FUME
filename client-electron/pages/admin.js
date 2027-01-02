'use strict';

const { html } = require('../core/html');

const TABS = [
  ['overview', 'Overview', 'bi-speedometer2'],
  ['games', 'Games', 'bi-archive'],
  ['collections', 'Collections', 'bi-collection'],
  ['uploads', 'Uploads', 'bi-cloud-upload'],
  ['news', 'News', 'bi-newspaper'],
  ['players', 'Players', 'bi-people'],
  ['chat', 'Chat', 'bi-chat-dots'],
  ['rules', 'Upload rules', 'bi-shield-x'],
  ['storage', 'Storage', 'bi-hdd'],
];

const header = (title, extra = '') => html`<div class="fume-page-header">
    <h2>${title}</h2>
    <div class="fume-page-tools">${extra}</div>
</div>
`;

const signedInAs = (s) => html`<span class="text-muted-2" data-no-i18n>${s.username} – ${s.url}</span>
        <button class="fume-btn" id="srv-signout"><i class="bi bi-box-arrow-right"></i> Sign out of server</button>`;

function signInForm(url, username, pending) {
  return html`${header('Server account')}
${pending ? html`<div class="fume-card" style="max-width:460px"><p>Account created. An admin has to approve it before you can sign in.</p></div>` : ''}
<div class="fume-card" style="max-width:460px">
    <div class="fume-card-title">Sign in to ${url}</div>
    <p class="text-muted-2">This account lives on the server, separate from your FUME sign-in on this PC. On a new server, the first account created is its admin. New accounts need a password of at least 8 characters.</p>
    <form id="srv-signin">
        <div class="fume-form-row">
            <label class="fume-label" for="srv-user">Server username</label>
            <input type="text" class="fume-input" id="srv-user" value="${username}" autocomplete="off" required minlength="3" maxlength="32">
        </div>
        <div class="fume-form-row">
            <label class="fume-label" for="srv-pass">Server password</label>
            <input type="password" class="fume-input" id="srv-pass" required maxlength="128">
        </div>
        <!-- fume-remember:start --><div class="fume-form-row"><label class="text-muted-2"><input type="checkbox" id="srv-remember"> Stay signed in</label></div><!-- fume-remember:end -->
        <button type="submit" class="fume-btn primary" data-action="login">Sign in</button>
        <button type="submit" class="fume-btn" data-action="register">Create account</button>
    </form>
</div>
`;
}

async function render(ctx) {
  const account = ctx.services?.account;
  await account?.refresh();
  const s = account?.status();

  if (!s || !s.url) {
    return { body: html`${header('Server account')}
<div class="fume-card"><p>No server is set. Enter its address on the <a href="/?page=settings&tab=general">Settings</a> page.</p></div>
` };
  }
  if (!s.signedIn) return { body: signInForm(s.url, ctx.user?.username ?? '', ctx.query?.pending === '1') };
  if (s.role !== 'admin') {
    return { body: html`${header('Server account', signedInAs(s))}
<div class="fume-card"><p>You are signed in as a player. Ask a server admin for admin rights to manage games, news and players.</p></div>
` };
  }
  return { body: html`${header('Server admin', signedInAs(s))}
<div class="fume-filter-tabs" id="admin-tabs">
    ${TABS.map(([id, label, icon]) => html`<button class="fume-btn" data-tab="${id}"><i class="bi ${icon}"></i> ${label}</button>`)}
</div>
<div id="admin-view" data-server="${s.url}"></div>
` };
}

module.exports = { render };
