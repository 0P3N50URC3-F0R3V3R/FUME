'use strict';

const { html } = require('../core/html');

// Filled by www/assets/js/players.js from the server's player list.
function render() {
  return {
    body: html`<div class="fume-page-header">
    <h2>Players</h2>
    <div class="fume-page-tools">
        <input type="search" id="players-q" class="fume-input" maxlength="64" placeholder="Search by name or Steam ID">
    </div>
</div>
<div id="players-status" class="text-muted-2"></div>
<div class="fume-players">
    <div id="players-list" class="fume-card"></div>
    <div id="players-view" class="fume-card" hidden></div>
</div>
`,
  };
}

module.exports = { render };
