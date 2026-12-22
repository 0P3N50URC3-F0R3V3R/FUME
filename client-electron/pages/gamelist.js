'use strict';

const { html } = require('../core/html');

// The installed games beside the library and game pages; www/assets/js/gamelist.js fills it.
function gameList(selectedAppid = '') {
  return html`<aside class="fume-gamelist" id="gamelist" data-selected="${selectedAppid}">
    <input type="text" id="library-search" class="fume-input" placeholder="Search installed games...">
    <div class="fume-filter-tabs">
        <button data-filter="all" class="active">All</button>
        <button data-filter="favorites">Favorites</button>
        <button data-filter="recent">Recently Played</button>
        <button data-filter="hidden">Hidden</button>
    </div>
    <!-- fume-kind:start --><select id="library-kind" class="fume-select" hidden><option value="game">Games</option><option value="tool">Tools</option><option value="">All types</option></select><!-- fume-kind:end -->
    <select id="library-category" class="fume-select" hidden></select>
    <ul id="gamelist-items"></ul>
</aside>`;
}

module.exports = { gameList };
