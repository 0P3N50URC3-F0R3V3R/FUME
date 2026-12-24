namespace Fume;

public static class PagesStatic
{
    public const string Version = "1.0.0";

    public static string Logs() => """""
<div class="fume-page-header">
    <h2>Logs</h2>
    <div class="fume-page-tools">
        <button class="fume-btn" id="logs-clear"><i class="bi bi-trash"></i> Clear</button>
        <button class="fume-btn" id="logs-pause"><i class="bi bi-pause-fill"></i> Pause</button>
    </div>
</div>

<div class="fume-logs" data-no-i18n id="logs-pane">Loading logs...</div>

<script nonce="@@NONCE@@">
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

""""".Replace("@@NONCE@@", Services.Nonce).Replace("@@VERSION@@", Version);

    public static string Console() => """""
<div class="fume-page-header">
    <h2>Console</h2>
    <div class="fume-page-tools">
        <button class="fume-btn" id="console-clear"><i class="bi bi-trash"></i> Clear</button>
    </div>
</div>

<div class="fume-console">
    <div class="fume-console-output" data-no-i18n id="console-out">
<span class="line-info">FUME Console @@VERSION@@ - type 'help' for commands</span>
    </div>
    <div class="fume-console-input">
        <span class="prompt">&gt;</span>
        <input type="text" id="console-in" data-version="@@VERSION@@" autocomplete="off" autofocus placeholder="Enter command (e.g. help, status, scan, games)">
    </div>
</div>

<script src="/assets/js/console.js"></script>

""""".Replace("@@VERSION@@", Version);

    public static string Notifications() => """""
<div class="fume-content">
    <h2>Notifications</h2>
    <div class="fume-notif-panel" id="notif-panel"></div>
</div>
""""".Replace("@@NONCE@@", Services.Nonce).Replace("@@VERSION@@", Version);
}
