'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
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
        <input type="text" id="console-in" autocomplete="off" autofocus placeholder="Enter command (e.g. help, status, scan, games)">
    </div>
</div>

<script nonce="${NONCE}">
(function() {
    const out  = document.getElementById('console-out');
    const inp  = document.getElementById('console-in');
    document.getElementById('console-clear').addEventListener('click', () => { out.innerHTML = ''; });

    function ts() {
        const d = new Date();
        const p = n => String(n).padStart(2,'0');
        return \`[\${p(d.getHours())}:\${p(d.getMinutes())}:\${p(d.getSeconds())}]\`;
    }
    function write(line, cls) {
        const el = document.createElement('div');
        el.className = 'line-' + (cls || 'info');
        el.textContent = ts() + ' ' + line;
        out.appendChild(el);
        out.scrollTop = out.scrollHeight;
    }
    function writePrompt(line) {
        const el = document.createElement('div');
        el.className = 'line-prompt';
        el.textContent = ts() + ' > ' + line;
        out.appendChild(el);
    }

    async function exec(cmd) {
        writePrompt(cmd);
        const parts = cmd.trim().split(/\\s+/);
        const head  = parts.shift()?.toLowerCase() ?? '';
        switch (head) {
            case '': return;
            case 'clear': out.innerHTML = ''; return;
            case 'help':
                write('Commands:', 'info');
                write('  help                - this list', 'info');
                write('  status              - client status + server connection', 'info');
                write('  scan                - trigger LAN scan refresh', 'info');
                write('  games               - list installed games', 'info');
                write('  launch [appid]      - launch a game', 'info');
                write('  server [url]        - set server URL', 'info');
                write('  version             - show client version', 'info');
                write('  clear               - clear console', 'info');
                return;
            case 'version':
                write('FUME ${version}', 'info');
                return;
            case 'status':
                try {
                    const s = await (await fetch('/api/server_status.php')).json();
                    write('Server: ' + (s.online ? 'ONLINE' : 'offline') + (s.online ? ' (' + s.latency_ms + 'ms)' : ''), s.online ? 'info' : 'warn');
                    const p = await (await fetch('/api/players.php')).json();
                    write('LAN players: ' + (p.players ? p.players.length : 0), 'info');
                    const g = await (await fetch('/api/games.php')).json();
                    write('Installed games: ' + (g.games ? g.games.length : 0), 'info');
                } catch (e) { write('Error: ' + e.message, 'error'); }
                return;
            case 'scan':
                write('Refreshing LAN players...', 'info');
                try {
                    const p = await (await fetch('/api/players.php')).json();
                    (p.players || []).forEach(pl => write('  ' + pl.persona_name + ' @ ' + pl.ip_address + ' [' + pl.status + ']', 'info'));
                    write('Found ' + ((p.players || []).length) + ' player(s)', 'info');
                } catch (e) { write('Error: ' + e.message, 'error'); }
                return;
            case 'games':
                try {
                    const g = await (await fetch('/api/games.php?show_hidden=1')).json();
                    (g.games || []).forEach(x => write('  [' + x.appid + '] ' + x.name + (x.hidden ? ' (hidden)' : ''), 'info'));
                    write('Total: ' + ((g.games || []).length), 'info');
                } catch (e) { write('Error: ' + e.message, 'error'); }
                return;
            case 'launch':
                if (parts.length === 0) { write('Usage: launch [appid]', 'warn'); return; }
                try {
                    const r = await fetch('/api/launch.php', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({appid: parts[0]})});
                    const j = await r.json();
                    write(j.success ? ('Launched: ' + j.message) : ('Launch failed: ' + (j.error || j.message)), j.success ? 'info' : 'error');
                } catch (e) { write('Error: ' + e.message, 'error'); }
                return;
            case 'server':
                if (parts.length === 0) { write('Usage: server [url]', 'warn'); return; }
                try {
                    const r = await fetch('/api/settings_save.php', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({server_url: parts[0]})});
                    const j = await r.json();
                    write(j.success ? 'Server URL saved.' : 'Save failed: ' + (j.error || 'unknown error'), j.success ? 'info' : 'error');
                } catch (e) { write('Error: ' + e.message, 'error'); }
                return;
            default:
                write('Unknown command: ' + head + ' (type "help")', 'warn');
        }
    }

    inp.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            const v = inp.value;
            inp.value = '';
            exec(v).catch(err => write('Error: ' + err.message, 'error'));
        }
    });
})();
</script>
`,
  };
}

module.exports = { render };
