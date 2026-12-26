'use strict';

const { html } = require('../core/html');
const auth = require('../core/auth');
const { authTitlebar } = require('./auth_titlebar');
const { settingGet, settingSet } = require('../core/db');
const { isServerUrl, tidyUrl } = require('../core/serverurl');
const { startPage } = require('../core/startpage');
const { readOnly } = require('../core/readonly');
const { uiLang } = require('../core/uilang');
const { phpTrim, logWarn } = require('../core/functions');

function render({ error = '', username = '', first = false, serverUrl = '', noServer = false, lang = 'en' } = {}) {
  return html`<!DOCTYPE html>
<html lang="en" data-bs-theme="dark">
<head>
    <meta charset="UTF-8">
    <title>FUME &mdash; Sign In</title>
    <link href="/assets/vendor/bootstrap/css/bootstrap.min.css" rel="stylesheet">
    <link href="/assets/vendor/bootstrap-icons/bootstrap-icons.min.css" rel="stylesheet">
    <link href="/assets/css/style.css" rel="stylesheet">
</head>
<body class="fume-auth-page">
    ${authTitlebar()}
    <form method="POST" action="/?page=login" class="fume-auth-box">
        <h1>FUME</h1>
        <p class="subtitle">${first ? 'Sign in with your server account' : 'Sign In'}</p>

        ${error !== '' ? html`<div class="error">${error}</div>` : ''}

        ${first ? html`<div class="fume-form-row">
            <label class="fume-label" for="server_url">Server address</label>
            <input type="text" id="server_url" name="server_url" class="fume-input" required value="${serverUrl}" placeholder="http://192.168.0.10:8080">
        </div>` : ''}

        <div class="fume-form-row">
            <label class="fume-label" for="username">Username</label>
            <input type="text" id="username" name="username" class="fume-input" required autofocus${username !== '' ? html` value="${username}"` : ''}>
        </div>

        <div class="fume-form-row">
            <label class="fume-label" for="password">Password</label>
            <input type="password" id="password" name="password" class="fume-input" required>
        </div>

        ${noServer ? '' : html`<div class="fume-form-row">
            <label style="color: var(--text-secondary); font-size:12px;">
                <input type="checkbox" name="remember"> Remember me and sign in to the server
            </label>
        </div>`}

        <button type="submit" class="fume-btn primary" style="width:100%; justify-content:center;">Sign In</button>

        <div class="fume-auth-actions">
            <span style="color: var(--text-muted); font-size: 11px;">${first ? 'First time here?' : 'No account?'}</span>
            <a href="/?page=register">${first ? 'Create a new account' : 'Register'}</a>
        </div>
    </form>
${lang === 'hu' ? html`<script src="/assets/js/i18n.js"></script>\n` : ''}</body>
</html>
`;
}

// Signs the server account in with the password just typed. The page does not wait for it.
function serverSignIn(ctx, username, password, remember) {
  const account = ctx.services?.account;
  if (!remember || !account || readOnly(ctx.db) || !settingGet(ctx.db, 'server_url', '') || account.status().signedIn) return;
  account.signIn(username, password, { remember })
    .then((r) => r.ok && ctx.services.profile?.sync({ restore: true }))
    .catch((e) => logWarn('server sign-in: ' + e.message));
}

// First start on a PC, for a player who already has an account on a server.
async function fromServer(ctx, username, password, remember) {
  const serverUrl = tidyUrl(ctx.body.server_url);
  const again = (error) => ({ html: render({ error, username, first: true, serverUrl, lang: uiLang(ctx.db) }) });
  const { account, remote, profile } = ctx.services ?? {};
  if (!serverUrl || !isServerUrl(serverUrl)) return again('Server address must start with http:// or https://');
  settingSet(ctx.db, 'server_url', serverUrl);
  remote.setUrl(serverUrl);
  const checked = await account.signIn(username, password);
  if (!checked.ok) return again(checked.error);
  const made = auth.register(ctx.db, { username, password, email: null });
  if (!made.ok) return again(made.error);
  auth.login(ctx.db, username, password);
  // Signed in again: a session belongs to a local user, who did not exist a moment ago.
  await account.signIn(username, password, { remember });
  await profile?.sync({ restore: true, adopt: true });
  return { status: 302, headers: { Location: '/?page=' + startPage(ctx.db) } };
}

// The username is echoed back (escaped) so a failed attempt does not clear the field.
function handle(ctx) {
  const first = !auth.anyUserExists(ctx.db);
  if (ctx.req.method === 'POST') {
    const username = String(ctx.body.username ?? '');
    const password = String(ctx.body.password ?? '');
    const remember = !!ctx.body.remember;
    if (first) return fromServer(ctx, phpTrim(username), password, remember);
    if (auth.login(ctx.db, username, password)) {
      serverSignIn(ctx, username, password, remember);
      return { status: 302, headers: { Location: '/?page=' + startPage(ctx.db) } };
    }
    return { html: render({ error: 'Invalid username or password.', username, noServer: readOnly(ctx.db), lang: uiLang(ctx.db) }) };
  }
  return { html: render({ username: String(ctx.query.username ?? ''), noServer: readOnly(ctx.db), first, serverUrl: first ? settingGet(ctx.db, 'server_url', '') : '', lang: uiLang(ctx.db) }) };
}

module.exports = { render, handle };
