/* FUME - the Console page of both clients. */
(function () {
    'use strict';

    const out = document.getElementById('console-out');
    const inp = document.getElementById('console-in');
    const version = inp.dataset?.version ?? '';
    document.getElementById('console-clear').addEventListener('click', () => { out.innerHTML = ''; });

    function ts() {
        const d = new Date();
        const p = n => String(n).padStart(2, '0');
        return `[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}]`;
    }
    function write(line, cls) {
        const el = document.createElement('div');
        el.className = 'line-' + (cls || 'info');
        el.textContent = ts() + ' ' + line;
        out.appendChild(el);
        out.scrollTop = out.scrollHeight;
    }
    // A password typed for a server account is not left on screen.
    const masked = cmd => cmd.replace(/^(\s*(?:remote\s+)?(?:passwd|admin)\s+(?:"[^"]*"|\S+))\s+.+$/i, '$1 ***');

    // A call to the local API; a refusal is printed and comes back as null.
    async function api(url, body) {
        const init = body === undefined ? undefined
            : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
        const j = await (await fetch(url, init)).json();
        if (j.success === false) {
            write(j.error || j.message || 'Request failed', 'error');
            return null;
        }
        return j;
    }

    const HELP = [
        '  help                - this list',
        '  status              - client status + server connection',
        '  scan                - trigger LAN scan refresh',
        '  games               - list installed games',
        '  launch [appid]      - launch a game',
        '  server [url]        - set server URL',
        '  list games|store|players|lan',
        '  verify <appid|all>  - check installed files, fetch what is damaged',
        '  downloads [pause|resume|cancel|retry <id>]',
        '  friends             - friends and their status',
        '  logs [lines]        - tail of the client log',
        '  update [check|install]',
        '  ping <player|ip>    - 4 ICMP echoes',
        '  netdiag             - addresses, server, LAN discovery',
        '  remote <command>    - run a server command (admin), try: remote help',
        '  version             - show client version',
        '  clear               - clear console',
    ];

    // Signed in to the server as an admin: unknown commands are the server's. The server checks again.
    async function isAdmin() {
        const a = await (await fetch('/api/server_account.php')).json();
        return !!a.signedIn && a.role === 'admin';
    }
    const serverLine = line => api('/api/admin.php', { method: 'POST', path: 'console', body: { line } });
    // What `<job> status` says while the server's background job still runs.
    const RUNNING = { depth: /^Depth (\d+\/\d+:|is starting)/, verify: /^(Checking \d+\/|Verify is starting)/ };
    async function remote(line) {
        const j = await serverLine(line);
        if (!j?.output) return;
        write(j.output);
        const job = /^(depth|verify)\s/i.exec(line)?.[1].toLowerCase();
        if (job && /^(Depth|Verify) started/.test(j.output)) await follow(job);
    }
    // The server only answers that the job started, so its end has to be asked for.
    async function follow(job) {
        let last = '';
        do {
            await new Promise(r => setTimeout(r, 3000));
            const j = await serverLine(job + ' status');
            if (!j?.output) return;
            if (j.output !== last) write(last = j.output);
        } while (RUNNING[job].test(last));
    }

    const playerLine = pl => write('  ' + pl.persona_name + ' @ ' + pl.ip_address + ' [' + pl.status + ']');
    async function listGames(url) {
        const g = await api(url);
        if (!g) return;
        (g.games || []).forEach(x => write('  [' + x.appid + '] ' + x.name + (x.hidden ? ' (hidden)' : '')));
        write('Total: ' + ((g.games || []).length));
    }
    async function listPlayers() {
        const p = await api('/api/players.php');
        if (!p) return;
        (p.players || []).forEach(playerLine);
        write('Found ' + ((p.players || []).length) + ' player(s)');
    }

    async function list(what) {
        if (what === 'games') return listGames('/api/games.php?show_hidden=1');
        if (what === 'store') return listGames('/api/store_list.php');
        if (what === 'players') return listPlayers();
        if (what !== 'lan') { write('Usage: list games|store|players|lan', 'warn'); return; }
        const d = await api('/api/discover.php');
        const servers = d?.servers || [];
        servers.forEach(s => write('  server ' + s.name + ' @ ' + s.url));
        const p = await api('/api/players.php');
        const players = p?.players || [];
        players.forEach(playerLine);
        write('Found ' + servers.length + ' server(s), ' + players.length + ' player(s)');
    }

    async function verify(appid) {
        if (!appid) { write('Usage: verify <appid|all>', 'warn'); return; }
        let games = [{ appid }];
        if (appid === 'all') {
            const installed = await api('/api/installed_games.php');
            if (!installed) return;
            games = installed.games || [];
            if (!games.length) write('No installed games.');
        }
        for (const g of games) {
            if (await api('/api/download.php', { appid: g.appid, verify: 1 })) write('Verify queued: ' + (g.name || g.appid));
        }
    }

    async function downloads([action, id]) {
        if (!action) {
            const d = await api('/api/download_progress.php');
            if (!d) return;
            if (!d.downloads?.length) write('No downloads.');
            (d.downloads || []).forEach(x => write('  ' + [x.id, x.name, x.status, x.pct + '%'].join('  ')));
            return;
        }
        if (!['pause', 'resume', 'cancel', 'retry'].includes(action) || !id) { write('Usage: downloads [pause|resume|cancel|retry <id>]', 'warn'); return; }
        if (await api('/api/download_control.php', { id, action })) write('Download ' + id + ': ' + action);
    }

    async function ping(target) {
        if (!target) { write('Usage: ping <player|ip>', 'warn'); return; }
        const r = await api('/api/ping.php', { target });
        if (!r) return;
        write(r.received ? r.ip + ': ' + r.sent + ' sent, ' + r.received + ' received, min/avg/max ' + [r.min, r.avg, r.max].join('/') + ' ms'
            : 'No reply (a firewall may block ICMP).', r.received ? 'info' : 'warn');
    }

    async function netdiag() {
        const d = await api('/api/netdiag.php');
        if (!d) return;
        write('Addresses: ' + (d.addresses.join(', ') || 'none'));
        write('Server: ' + (!d.server.url ? 'none set' : d.server.url + (d.server.online ? ' online (' + d.server.latency_ms + 'ms)' : ' offline')));
        write('Discovered servers: ' + (d.discovered.map(s => s.name + ' @ ' + s.url).join(', ') || 'none'));
        write('LAN players seen: ' + d.players);
    }

    async function update(what) {
        if (what === 'install') {
            if (await api('/api/update_install.php', {})) write('Installing the update.');
            return;
        }
        if (what && what !== 'check') { write('Usage: update [check|install]', 'warn'); return; }
        const u = await (what ? api('/api/update_check.php', {}) : api('/api/update_status.php'));
        if (!u) return;
        write('Version ' + u.current + '. Available: ' + (u.available?.version ?? 'none') + '.');
        if (u.error) write('Last error: ' + u.error, 'warn');
    }

    async function exec(cmd) {
        write('> ' + masked(cmd), 'prompt');
        const parts = cmd.trim().split(/\s+/);
        const head = parts.shift()?.toLowerCase() ?? '';
        switch (head) {
            case '': return;
            case 'clear': out.innerHTML = ''; return;
            case 'help':
                write('Commands:');
                HELP.forEach(line => write(line));
                if (await isAdmin()) {
                    write('Server commands (admin): type them as they are; put remote before a name listed above.');
                    await remote('help');
                }
                return;
            case 'version':
                write('FUME ' + version);
                return;
            case 'status': {
                const s = await api('/api/server_status.php');
                if (s) write('Server: ' + (s.online ? 'ONLINE' : 'offline') + (s.online ? ' (' + s.latency_ms + 'ms)' : ''), s.online ? 'info' : 'warn');
                const p = await api('/api/players.php');
                if (p) write('LAN players: ' + (p.players ? p.players.length : 0));
                const g = await api('/api/games.php');
                if (g) write('Installed games: ' + (g.games ? g.games.length : 0));
                return;
            }
            case 'scan':
                write('Refreshing LAN players...');
                return listPlayers();
            case 'games': return listGames('/api/games.php?show_hidden=1');
            case 'list': return list(parts[0]?.toLowerCase());
            case 'verify': return verify(parts[0]);
            case 'downloads': return downloads(parts);
            case 'friends': {
                const f = await api('/api/friends_list.php');
                if (!f) return;
                if (!f.friends?.length) write('No friends yet.');
                (f.friends || []).forEach(x => write('  ' + x.display_name + ' [' + x.status + ']' + (x.current_game ? ' ' + x.current_game : '')));
                return;
            }
            case 'logs': {
                const n = Math.max(1, parseInt(parts[0], 10) || 50);
                // The endpoint gives 50 lines at least.
                const l = await api('/api/logs_tail.php?lines=' + Math.max(50, n));
                if (l) (l.lines || []).slice(-n).forEach(line => write(line));
                return;
            }
            case 'update': return update(parts[0]?.toLowerCase());
            case 'ping': return ping(cmd.trim().replace(/^\S+\s*/, ''));
            case 'netdiag': return netdiag();
            case 'launch': {
                if (parts.length === 0) { write('Usage: launch [appid]', 'warn'); return; }
                const r = await fetch('/api/launch.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appid: parts[0] }) });
                const j = await r.json();
                write(j.success ? ('Launched: ' + j.message) : ('Launch failed: ' + (j.error || j.message)), j.success ? 'info' : 'error');
                return;
            }
            case 'server': {
                if (parts.length === 0) { write('Usage: server [url]', 'warn'); return; }
                const r = await fetch('/api/settings_save.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ server_url: parts[0] }) });
                const j = await r.json();
                write(j.success ? 'Server URL saved.' : 'Save failed: ' + (j.error || 'unknown error'), j.success ? 'info' : 'error');
                return;
            }
            case 'remote': {
                const line = cmd.trim().replace(/^\S+\s*/, '');
                if (!line) { write('Usage: remote <command>  (try: remote help)', 'warn'); return; }
                return remote(line);
            }
            default:
                if (await isAdmin()) {
                    // Nothing starts the server again from here, so it takes the longer form.
                    if (head === 'stop' || head === 'exit') { write('This stops the server. Type: remote stop', 'warn'); return; }
                    return remote(cmd.trim());
                }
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
