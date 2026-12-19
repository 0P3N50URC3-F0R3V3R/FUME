'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
const { formatBytes, formatDate, phpInt } = require('../core/functions');

function render(ctx) {
  const completed = ctx.db
    .prepare("SELECT * FROM downloads WHERE status IN ('complete','error','canceled') ORDER BY finished_at DESC LIMIT 50")
    .all();

  const history =
    completed.length === 0
      ? html`<div class="fume-empty-state">
        <p>No completed downloads yet.</p>
    </div>`
      : html`<table class="fume-table">
        <thead>
            <tr>
                <th>Game</th>
                <th>Status</th>
                <th>Size</th>
                <th>Finished</th>
                <th></th>
            </tr>
        </thead>
        <tbody>
            ${completed.map(
              (d) => html`<tr>
                    <td><strong>${d.game_name}</strong></td>
                    <td><span class="fume-status-badge ${d.status}">${d.status}</span></td>
                    <td>${formatBytes(phpInt(d.total_bytes))}</td>
                    <td class="text-muted-2">${d.finished_at ? formatDate(d.finished_at, true) : html.raw('&mdash;')}</td>
                    <td>
                        ${d.kind === 'verify' && d.status === 'complete' ? html`<small class="text-muted-2">Verified: ${d.repaired} file(s) repaired</small> ` : ''}${d.status === 'complete'
                          ? html`<button class="fume-btn green" data-launch-appid="${d.appid}"><i class="bi bi-play-fill"></i> Play</button>`
                          : d.status === 'error'
                            ? html`<button class="fume-btn" data-dl-action="retry" data-dl-id="${d.id}"><i class="bi bi-arrow-clockwise"></i> Retry</button>
                              <small class="text-muted-2">${d.error_msg}</small>`
                            : ''}
                    </td>
                </tr>`
            )}
        </tbody>
    </table>`;

  return {
    body: html`<div class="fume-page-header">
    <h2>Downloads</h2>
    <div class="fume-page-tools">
        <a href="/?page=store" class="fume-btn primary"><i class="bi bi-bag-fill"></i> Browse Black Market</a>
    </div>
</div>

<div class="fume-card-title">Active</div>
<div id="downloads-active">
    <div class="fume-empty-state" id="downloads-empty">
        <i class="bi bi-download"></i>
        <p>No active downloads.</p>
    </div>
</div>

<div class="fume-card-title" style="margin-top:24px;display:flex;align-items:center;justify-content:space-between;">
    History
    ${completed.length > 0
      ? html`<button class="fume-btn" style="font-size:11px;padding:3px 10px" id="btn-clear-history">
        <i class="bi bi-trash"></i> Clear History
    </button>`
      : ''}
</div>
${history}
<script nonce="${NONCE}">
document.querySelectorAll('[data-launch-appid]').forEach((b) => {
    b.addEventListener('click', () => window.fumeLaunch(b.dataset.launchAppid));
});
const _clearBtn = document.getElementById('btn-clear-history');
if (_clearBtn) {
    _clearBtn.addEventListener('click', async () => {
        if (!confirm('Clear all completed, failed and canceled downloads from history?')) return;
        const r = await fetch('/api/downloads_clear.php', { method: 'POST' });
        const j = await r.json();
        if (j.success) window.location.reload(); else window.fumeToast('Failed', 'error');
    });
}
</script>
`,
  };
}

module.exports = { render };
