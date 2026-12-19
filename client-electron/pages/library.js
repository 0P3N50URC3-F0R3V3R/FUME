'use strict';

const { html } = require('../core/html');
const { gameList } = require('./gamelist');

function render() {
  return {
    body: html`<div class="fume-split">
${gameList()}
<div class="fume-split-main">
<div class="fume-page-header">
    <h2>Library</h2>
    <div class="fume-page-tools">
        <button class="fume-btn" id="btn-news-toggle" style="display:none" title="Show server news">
            <i class="bi bi-newspaper"></i> News
        </button>
        <a href="/?page=store" class="fume-btn primary"><i class="bi bi-bag-fill"></i> Black Market</a>
        <button class="fume-btn" id="btn-refresh-library"><i class="bi bi-arrow-clockwise"></i> Refresh</button>
    </div>
</div>

<!-- News banner: auto-shows for new news, closeable, toggleable -->
<div id="news-banner" style="display:none;background:var(--bg-card);border:1px solid var(--accent);border-radius:4px;margin-bottom:14px;overflow:hidden">
    <div style="display:flex;align-items:center;justify-content:space-between;padding:8px 14px;background:rgba(26,159,255,.08);border-bottom:1px solid var(--border)">
        <strong style="color:var(--accent)"><i class="bi bi-newspaper"></i> Server News</strong>
        <button class="fume-btn" id="btn-news-close" style="padding:2px 10px;font-size:11px">
            <i class="bi bi-x"></i> Close
        </button>
    </div>
    <div id="news-banner-content" style="padding:12px 14px;max-height:260px;overflow-y:auto"></div>
</div>

<section id="library-recent" hidden>
    <h3 class="fume-section-title">Recent</h3>
    <div id="library-recent-grid" class="fume-grid fume-cards"></div>
</section>

<div id="library-grid" class="fume-grid fume-cards">
    <div class="fume-empty-state" id="library-loading">
        <i class="bi bi-arrow-repeat"></i>
        <p>Loading library...</p>
    </div>
</div>

<div id="library-empty" class="fume-empty-state" style="display:none;">
    <i class="bi bi-collection-play"></i>
    <h3>No games installed</h3>
    <p>Visit the <a href="/?page=store">Black Market</a> to download games.</p>
</div>
</div>
</div>
`,
  };
}

module.exports = { render };
