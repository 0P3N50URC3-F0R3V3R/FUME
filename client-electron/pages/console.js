'use strict';

const { html } = require('../core/html');
const { version } = require('../package.json');

function render() {
  return {
    body: html`<div class="fume-page-header">
    <h2>Console</h2>
    <div class="fume-page-tools">
        <button class="fume-btn" id="console-clear"><i class="bi bi-trash"></i> Clear</button>
    </div>
</div>

<div class="fume-console">
    <div class="fume-console-output" data-no-i18n id="console-out">
<span class="line-info">FUME Console ${version} - type 'help' for commands</span>
    </div>
    <div class="fume-console-input">
        <span class="prompt">&gt;</span>
        <input type="text" id="console-in" data-version="${version}" autocomplete="off" autofocus placeholder="Enter command (e.g. help, status, scan, games)">
    </div>
</div>

<script src="/assets/js/console.js"></script>
`,
  };
}

module.exports = { render };
