'use strict';

const { html } = require('../core/html');
const { settingGet } = require('../core/db');

function render(ctx) {
  const offline = ctx?.services?.remote?.identity?.()
    ? 'A different server is answering at this address, so FUME stays offline. Check Settings.'
    : 'Server is offline. Configure the server URL in Settings.';
  const signIn = ctx?.services?.remote?.needsSignIn?.();
  return {
    body: html`<div class="fume-page-header">
    <h2>Black Market</h2>
</div>

<div id="store-signin" class="fume-offline-banner" style="display:${signIn ? 'block' : 'none'};">
    <i class="bi bi-person-lock"></i>
    <span>This server needs a sign-in.</span>
    <a class="fume-btn primary" href="/?page=admin">Sign in</a>
</div>

<div id="store-offline" class="fume-offline-banner" style="display:none;">
    <i class="bi bi-exclamation-triangle"></i>
    <span>${offline}</span>
</div>

<div id="store-featured" class="fume-featured" data-enabled="${ctx?.db ? settingGet(ctx.db, 'bm_banner', '1') : '1'}" hidden></div>

<div class="fume-sort-bar">
    <label for="store-genre" class="text-muted-2">Genre</label>
    <select id="store-genre" class="fume-select">
        <option value="all">All</option>
    </select>
    <label for="store-collection" class="text-muted-2">Collection</label>
    <select id="store-collection" class="fume-select">
        <option value="">Off</option>
    </select>
    <label for="store-sort" class="text-muted-2">Sort by</label>
    <select id="store-sort" class="fume-select">
        <option value="name-asc">Name A-Z</option>
        <option value="name-desc">Name Z-A</option>
        <option value="year-desc">Year (newest first)</option>
        <option value="year-asc">Year (oldest first)</option>
        <option value="genre-asc">Genre A-Z</option>
        <option value="genre-desc">Genre Z-A</option>
        <option value="size-desc">Size (largest first)</option>
        <option value="size-asc">Size (smallest first)</option>
        <option value="added-desc">Recently added</option>
    </select>
    <div class="fume-store-search">
        <i class="bi bi-search"></i>
        <input type="text" id="store-search" class="fume-input" placeholder="Search depot..." autocomplete="off">
    </div>
    <!-- fume-tools:start --><label class="text-muted-2"><input type="checkbox" id="store-tools"> Show tools</label><!-- fume-tools:end -->
    <span style="flex:1"></span>
</div>

<div class="fume-view-switch">
    <button type="button" id="store-view-grid" class="fume-btn" title="Grid view"><i class="bi bi-grid-3x3-gap-fill"></i></button>
    <button type="button" id="store-view-list" class="fume-btn" title="List view"><i class="bi bi-list-ul"></i></button>
</div>

<!-- fume-tools:start --><div id="store-pager-top" class="fume-pager" hidden></div><!-- fume-tools:end -->
<div id="store-grid" class="fume-grid fume-cards">
    <div class="fume-empty-state">
        <i class="bi bi-arrow-repeat"></i>
        <p>Loading depot...</p>
    </div>
</div>
<div id="store-pager" class="fume-pager" hidden></div>
`,
  };
}

module.exports = { render };
