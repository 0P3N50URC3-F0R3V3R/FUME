'use strict';

const { html } = require('../core/html');

// The popup form of the bell's panel; www/assets/js/notifications.js fills it.
function render() {
  return {
    body: html`<div class="fume-content">
    <h2>Notifications</h2>
    <div class="fume-notif-panel" id="notif-panel"></div>
</div>`,
  };
}

module.exports = { render };
