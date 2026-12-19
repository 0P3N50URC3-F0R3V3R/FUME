'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');

// The window is frameless: the sign-in pages need their own drag handle and window buttons.
function authTitlebar() {
  return html`<div class="fume-auth-titlebar">
        <button type="button" class="fume-wc-btn" id="wc-min" title="Minimize"><i class="bi bi-dash-lg"></i></button>
        <button type="button" class="fume-wc-btn" id="wc-max" title="Maximize"><i class="bi bi-app"></i></button>
        <button type="button" class="fume-wc-btn fume-wc-close" id="wc-close" title="Close"><i class="bi bi-x-lg"></i></button>
    </div>
    <script nonce="${NONCE}">
    for (const [id, type] of [['wc-min', 'window_minimize'], ['wc-max', 'window_maximize'], ['wc-close', 'window_close']]) {
        document.getElementById(id).addEventListener('click', () => window.fume?.send(type));
    }
    </script>`;
}

module.exports = { authTitlebar };
