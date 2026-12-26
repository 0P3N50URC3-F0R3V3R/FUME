'use strict';

const { html } = require('../core/html');
const auth = require('../core/auth');
const { authTitlebar } = require('./auth_titlebar');
const { settingGet, settingSet } = require('../core/db');
const { isServerUrl, tidyUrl } = require('../core/serverurl');
const { startPage } = require('../core/startpage');
const { readOnly } = require('../core/readonly');
const { uiLang } = require('../core/uilang');

function render({ error = '', first = false, values = {}, lang = 'en' } = {}) {
  return html`<!DOCTYPE html>
<html lang="en" data-bs-theme="dark">
<head>
    <meta charset="UTF-8">
    <title>FUME &mdash; Register</title>
    <link href="/assets/vendor/bootstrap/css/bootstrap.min.css" rel="stylesheet">
    <link href="/assets/vendor/bootstrap-icons/bootstrap-icons.min.css" rel="stylesheet">
    <link href="/assets/css/style.css" rel="stylesheet">
</head>
<body class="fume-auth-page">
    ${authTitlebar()}
    <form method="POST" action="/?page=register" class="fume-auth-box">
        <h1>FUME</h1>
        <p class="subtitle">${first ? 'Welcome - first start setup' : 'Create Account'}</p>

        ${error !== '' ? html`<div class="error">${error}</div>` : ''}

        <div class="fume-form-row">
            <label class="fume-label" for="username">Username</label>
            <input type="text" id="username" name="username" class="fume-input" required autofocus minlength="3">
        </div>

        <div class="fume-form-row">
            <label class="fume-label" for="password">Password</label>
            <input type="password" id="password" name="password" class="fume-input" required minlength="4">
        </div>

        <div class="fume-form-row">
            <label class="fume-label" for="confirm">Confirm Password</label>
            <input type="password" id="confirm" name="confirm" class="fume-input" required minlength="4">
        </div>

        <div class="fume-form-row">
            <label class="fume-label" for="email">Email (optional)</label>
            <input type="email" id="email" name="email" class="fume-input">
        </div>

        ${first ? html`<!-- fume-readonly:start -->
        <div class="fume-form-row">
            <label class="fume-label" for="mode">How do you want to use FUME?</label>
            <select id="mode" name="mode" class="fume-select">
                <option value="full"${values.mode !== 'read_only' ? ' selected' : ''}>Full: friends, chat and cloud saves</option>
                <option value="read_only"${values.mode === 'read_only' ? ' selected' : ''}>Read-only: download games without a server account</option>
            </select>
        </div>
        <!-- fume-readonly:end --><div class="fume-form-row">
            <label class="fume-label" for="persona">Display name (shown to other players)</label>
            <input type="text" id="persona" name="persona" class="fume-input" value="${values.persona ?? ''}" maxlength="32" placeholder="Same as username">
        </div>
        <div class="fume-form-row">
            <label class="fume-label" for="server_url">Server address</label>
            <input type="text" id="server_url" name="server_url" class="fume-input" value="${values.server_url ?? ''}" placeholder="http://192.168.0.10:8080">
            <small class="text-muted-2">Leave empty to set it later in Settings.</small>
        </div>
        <div class="fume-form-row">
            <label class="fume-label" for="language">Language</label>
            <select id="language" name="language" class="fume-select">
                <option value="english"${values.language !== 'hungarian' ? ' selected' : ''}>English</option>
                <option value="hungarian"${values.language === 'hungarian' ? ' selected' : ''}>Magyar</option>
            </select>
        </div>
        <div class="fume-form-row">
            <label class="fume-label" for="download_path">Games are installed in</label>
            <input type="text" id="download_path" name="download_path" class="fume-input" value="${values.download_path ?? ''}" placeholder="C:\\Games">
        </div>` : ''}

        <button type="submit" class="fume-btn primary" style="width:100%; justify-content:center;">${first ? 'Finish setup' : 'Create Account'}</button>

        <div class="fume-auth-actions">
            <span style="color: var(--text-muted); font-size: 11px;">${first ? 'Already have an account on a server?' : 'Already registered?'}</span>
            <a href="/?page=login">Sign In</a>
        </div>
    </form>
${lang === 'hu' ? html`<script src="/assets/js/i18n.js"></script>\n` : ''}</body>
</html>
`;
}

async function handle(ctx) {
  const first = !auth.anyUserExists(ctx.db);
  if (ctx.req.method !== 'POST') return { html: render({ first, values: { language: osLanguage() }, lang: uiLang(ctx.db) }) };
  const username = String(ctx.body.username ?? '');
  const password = String(ctx.body.password ?? '');
  const confirm = String(ctx.body.confirm ?? '');
  const email = String(ctx.body.email ?? '');
  const values = { persona: String(ctx.body.persona ?? ''), server_url: tidyUrl(ctx.body.server_url), language: String(ctx.body.language ?? ''), download_path: String(ctx.body.download_path ?? ''), mode: String(ctx.body.mode ?? '') };
  const again = (error) => ({ html: render({ error, first, values, lang: uiLang(ctx.db) }) });
  if (password !== confirm) return again('Passwords do not match.');
  const url = values.server_url;
  if (first && url !== '' && !isServerUrl(url)) return again('Server address must start with http:// or https://');
  // A server that wants a sign-in is no use without an account on it, so that one is made first: its rules apply.
  const { account, remote } = ctx.services ?? {};
  let onServer = null;
  const server = first ? (values.mode === 'read_only' ? '' : url) : (readOnly(ctx.db) ? '' : settingGet(ctx.db, 'server_url', ''));
  let existing = false;
  if (server !== '' && account && remote) {
    if (first) {
      settingSet(ctx.db, 'server_url', url);
      remote.setUrl(url);
    }
    // The name is taken on the server: its password makes this the same player, anything else needs another name.
    if (await account.nameTaken(username)) {
      const signed = await account.signIn(username, password);
      if (!signed.ok) {
        return again(signed.error === 'Invalid credentials'
          ? 'This name is taken on the server. Enter its password to use that account, or choose another name.'
          : signed.error);
      }
      existing = true;
    } else if (first && await remote.demandsSignIn()) {
      onServer = await account.register(username, password);
      if (!onServer.ok) return again(onServer.error);
    }
  }
  const res = auth.register(ctx.db, { username, password, email: email !== '' ? email : null });
  if (res.ok) {
    auth.login(ctx.db, username, password);
    if (first) {
      applySetup(ctx.db, res.user_id, values);
      if (url !== '') remote?.setUrl?.(url);
    }
    // Signed in again for the same reason as below: the local user is new.
    if (existing) {
      await account.signIn(username, password);
      await ctx.services.profile?.sync({ restore: true, adopt: true });
    }
    if (onServer?.pending) return { status: 302, headers: { Location: '/?page=admin&pending=1' } };
    // The sign-in belongs to a local user, who did not exist a moment ago.
    if (onServer) await account.signIn(username, password);
    return { status: 302, headers: { Location: '/?page=' + startPage(ctx.db) } };
  }
  return again(res.error || 'Registration failed.');
}

function osLanguage() {
  const locale = String(process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || '');
  return /^hu/i.test(locale) ? 'hungarian' : 'english';
}

function applySetup(db, userId, values) {
  const persona = values.persona.trim();
  if (values.mode === 'read_only') settingSet(db, 'read_only', '1');
  if (persona !== '') db.prepare('UPDATE users SET persona_name = ? WHERE id = ?').run(persona.slice(0, 32), userId);
  if (values.server_url !== '') settingSet(db, 'server_url', values.server_url);
  settingSet(db, 'language', values.language === 'hungarian' ? 'hungarian' : 'english');
  settingSet(db, 'ui_language', values.language === 'hungarian' ? 'hu' : 'en');
  if (values.download_path.trim() !== '') settingSet(db, 'download_path', values.download_path.trim());
}

module.exports = { render, handle };
