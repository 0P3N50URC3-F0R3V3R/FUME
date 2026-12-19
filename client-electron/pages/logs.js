'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');

function render() {
  return {
    body: html`<div class="fume-page-header">
    <h2>Logs</h2>
    <div class="fume-page-tools">
        <button class="fume-btn" id="logs-clear"><i class="bi bi-trash"></i> Clear</button>
        <button class="fume-btn" id="logs-pause"><i class="bi bi-pause-fill"></i> Pause</button>
    </div>
</div>

<div class="fume-logs" data-no-i18n id="logs-pane">Loading logs...</div>

<script nonce="${NONCE}">
(function() {
    const pane = document.getElementById('logs-pane');
    let paused = false;
    let timer;

    async function load() {
        if (paused) return;
        try {
            const r = await fetch('/api/logs_tail.php?lines=400');
            const j = await r.json();
            if (j.lines) {
                pane.innerHTML = j.lines.map(l => {
                    let cls = 'log-info';
                    if (l.includes(' WARN:'))  cls = 'log-warn';
                    if (l.includes(' ERROR:')) cls = 'log-error';
                    if (l.includes(' DEBUG:')) cls = 'log-debug';
                    return '<div class="' + cls + '">' + escapeHtml(l) + '</div>';
                }).join('');
                pane.scrollTop = pane.scrollHeight;
            }
        } catch (e) {}
    }

    function escapeHtml(s) {
        return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    }

    document.getElementById('logs-clear').addEventListener('click', async () => {
        pane.replaceChildren();
        await fetch('/api/logs_tail.php?clear=1');
        load();
    });
    document.getElementById('logs-pause').addEventListener('click', e => {
        paused = !paused;
        e.currentTarget.innerHTML = paused
            ? '<i class="bi bi-play-fill"></i> Resume'
            : '<i class="bi bi-pause-fill"></i> Pause';
    });

    load();
    timer = setInterval(load, 2000);
    window.addEventListener('beforeunload', () => clearInterval(timer));
})();
</script>
`,
  };
}

module.exports = { render };
