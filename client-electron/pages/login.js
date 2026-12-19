'use strict';

const { html } = require('../core/html');
const auth = require('../core/auth');
const { authTitlebar } = require('./auth_titlebar');

function render({ error = '', username = '' } = {}) {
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
        <p class="subtitle">Sign In</p>

        ${error !== '' ? html`<div class="error">${error}</div>` : ''}

        <div class="fume-form-row">
            <label class="fume-label" for="username">Username</label>
            <input type="text" id="username" name="username" class="fume-input" required autofocus${username !== '' ? html` value="${username}"` : ''}>
        </div>

        <div class="fume-form-row">
            <label class="fume-label" for="password">Password</label>
            <input type="password" id="password" name="password" class="fume-input" required>
        </div>

        <div class="fume-form-row">
            <label style="color: var(--text-secondary); font-size:12px;">
                <input type="checkbox" name="remember"> Remember me
            </label>
        </div>

        <button type="submit" class="fume-btn primary" style="width:100%; justify-content:center;">Sign In</button>

        <div class="fume-auth-actions">
            <span style="color: var(--text-muted); font-size: 11px;">No account?</span>
            <a href="/?page=register">Register</a>
        </div>
    </form>
</body>
</html>
`;
}

// The username is echoed back (escaped) so a failed attempt does not clear the field.
function handle(ctx) {
  let error = '';
  if (ctx.req.method === 'POST') {
    const username = String(ctx.body.username ?? '');
    const password = String(ctx.body.password ?? '');
    if (auth.login(ctx.db, username, password)) {
      return { status: 302, headers: { Location: '/?page=library' } };
    }
    error = 'Invalid username or password.';
    return { html: render({ error, username }) };
  }
  return { html: render({ username: String(ctx.query.username ?? '') }) };
}

module.exports = { render, handle };
