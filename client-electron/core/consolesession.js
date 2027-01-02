'use strict';

// The Console page's commands run here, so that leaving the page does not stop them or lose their output.
const MAX_LINES = 10000;
const MAX_HISTORY = 15;

// A password typed for a server account is not kept.
const masked = (cmd) => cmd.replace(/^(\s*(?:remote\s+)?(?:passwd|admin)\s+(?:"[^"]*"|\S+))\s+.+$/i, '$1 ***');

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
  '  storage [add <path>|remove <id>|check] - depot locations of the server (admin)',
  '  version             - show client version',
  '  clear               - clear console',
];

// What `<job> status` says while the server's background job still runs.
const RUNNING = { depth: /^Depth (\d+\/\d+:|is starting)/, verify: /^(Checking \d+\/|Verify is starting)/ };

const STALE = Symbol('stale');

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}]`;
}

/**
 * call(path, body) asks the client's own API: a GET without a body, else a JSON POST; gives the parsed answer.
 * user() and server() name who the console belongs to and which server it talks to.
 */
function createConsoleSession({ call, user, server, version, delay = (ms) => new Promise((r) => setTimeout(r, ms).unref()) }) {
  let lines = [];
  let history = [];
  let nextId = 1;
  let view = 1; // bumped when the page has to empty what it shows
  let generation = 1; // bumped when running commands have to be dropped
  let owner = user();

  const clear = () => { lines = []; view++; };
  function sync() {
    const now = user();
    if (now === owner) return;
    owner = now;
    generation++;
    history = [];
    clear();
  }

  // A command with a password is left out: recalled in its masked form, it would set the password to ***.
  function remember(cmd) {
    if (!cmd.trim() || cmd === history.at(-1) || masked(cmd) !== cmd) return;
    history.push(cmd);
    if (history.length > MAX_HISTORY) history.shift();
  }

  async function exec(cmd, gen) {
    const check = () => {
      // Looked at first: after stop() the database is gone.
      if (gen !== generation) throw STALE;
      sync();
      if (gen !== generation) throw STALE;
    };
    const write = (line, cls) => {
      check();
      lines.push({ id: nextId++, cls: cls || 'info', text: timestamp() + ' ' + line });
      if (lines.length > MAX_LINES) lines.shift();
    };
    const ask = async (path, body) => {
      check();
      const j = await call(path, body);
      check();
      return j;
    };
    // A refusal is printed and comes back as null.
    const api = async (path, body) => {
      const j = await ask(path, body);
      if (j.success === false) {
        write(j.error || j.message || 'Request failed', 'error');
        return null;
      }
      return j;
    };

    // Signed in to the server as an admin: unknown commands are the server's. The server checks again.
    const isAdmin = async () => {
      const a = await ask('/api/server_account.php');
      return !!a.signedIn && a.role === 'admin';
    };
    const serverLine = (line) => api('/api/admin.php', { method: 'POST', path: 'console', body: { line } });
    async function remote(line) {
      const j = await serverLine(line);
      if (!j?.output) return;
      write(j.output);
      const job = /^(depth|verify)\s/i.exec(line)?.[1].toLowerCase();
      if (job && /^(Depth|Verify) started/.test(j.output)) await follow(job);
    }
    // The server only answers that the job started, so its end has to be asked for.
    async function follow(job) {
      const at = server();
      let last = '';
      do {
        await delay(3000);
        if (server() !== at) return write('Server changed, no longer following the job.', 'warn');
        const j = await serverLine(job + ' status');
        if (!j?.output) return;
        if (j.output !== last) write(last = j.output);
      } while (RUNNING[job].test(last));
    }

    const playerLine = (pl) => write('  ' + pl.persona_name + ' @ ' + pl.ip_address + ' [' + pl.status + ']');
    async function listGames(url) {
      const g = await api(url);
      if (!g) return;
      (g.games || []).forEach((x) => write('  [' + x.appid + '] ' + x.name + (x.hidden ? ' (hidden)' : '')));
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
      if (what !== 'lan') return write('Usage: list games|store|players|lan', 'warn');
      const d = await api('/api/discover.php');
      const servers = d?.servers || [];
      servers.forEach((s) => write('  server ' + s.name + ' @ ' + s.url));
      const p = await api('/api/players.php');
      const players = p?.players || [];
      players.forEach(playerLine);
      write('Found ' + servers.length + ' server(s), ' + players.length + ' player(s)');
    }

    async function verify(appid) {
      if (!appid) return write('Usage: verify <appid|all>', 'warn');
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
        (d.downloads || []).forEach((x) => write('  ' + [x.id, x.name, x.status, x.pct + '%'].join('  ')));
        return;
      }
      if (!['pause', 'resume', 'cancel', 'retry'].includes(action) || !id) return write('Usage: downloads [pause|resume|cancel|retry <id>]', 'warn');
      if (await api('/api/download_control.php', { id, action })) write('Download ' + id + ': ' + action);
    }

    async function ping(target) {
      if (!target) return write('Usage: ping <player|ip>', 'warn');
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
      write('Discovered servers: ' + (d.discovered.map((s) => s.name + ' @ ' + s.url).join(', ') || 'none'));
      write('LAN players seen: ' + d.players);
    }

    async function update(what) {
      if (what === 'install') {
        if (await api('/api/update_install.php', {})) write('Installing the update.');
        return;
      }
      if (what && what !== 'check') return write('Usage: update [check|install]', 'warn');
      const u = await (what ? api('/api/update_check.php', {}) : api('/api/update_status.php'));
      if (!u) return;
      write('Version ' + u.current + '. Available: ' + (u.available?.version ?? 'none') + '.');
      if (u.error) write('Last error: ' + u.error, 'warn');
    }

    async function command() {
      write('> ' + masked(cmd), 'prompt');
      const parts = cmd.trim().split(/\s+/);
      const head = parts.shift()?.toLowerCase() ?? '';
      switch (head) {
        case '': return;
        case 'clear': return clear();
        case 'help':
          write('Commands:');
          HELP.forEach((line) => write(line));
          if (await isAdmin()) {
            write('Server commands (admin): type them as they are; put remote before a name listed above.');
            await remote('help');
          }
          return;
        case 'version': return write('FUME ' + version);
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
          (f.friends || []).forEach((x) => write('  ' + x.display_name + ' [' + x.status + ']' + (x.current_game ? ' ' + x.current_game : '')));
          return;
        }
        case 'logs': {
          const n = Math.max(1, parseInt(parts[0], 10) || 50);
          // The endpoint gives 50 lines at least.
          const l = await api('/api/logs_tail.php?lines=' + Math.max(50, n));
          if (l) (l.lines || []).slice(-n).forEach((line) => write(line));
          return;
        }
        case 'update': return update(parts[0]?.toLowerCase());
        case 'ping': return ping(cmd.trim().replace(/^\S+\s*/, ''));
        case 'netdiag': return netdiag();
        case 'launch': {
          if (parts.length === 0) return write('Usage: launch [appid]', 'warn');
          const j = await ask('/api/launch.php', { appid: parts[0] });
          return write(j.success ? ('Launched: ' + j.message) : ('Launch failed: ' + (j.error || j.message)), j.success ? 'info' : 'error');
        }
        case 'server': {
          if (parts.length === 0) return write('Usage: server [url]', 'warn');
          const j = await ask('/api/settings_save.php', { server_url: parts[0] });
          return write(j.success ? 'Server URL saved.' : 'Save failed: ' + (j.error || 'unknown error'), j.success ? 'info' : 'error');
        }
        case 'storage': return remote(cmd.trim());
        case 'remote': {
          const line = cmd.trim().replace(/^\S+\s*/, '');
          if (!line) return write('Usage: remote <command>  (try: remote help)', 'warn');
          return remote(line);
        }
        default:
          if (await isAdmin()) {
            // Nothing starts the server again from here, so it takes the longer form.
            if (head === 'stop' || head === 'exit') return write('This stops the server. Type: remote stop', 'warn');
            return remote(cmd.trim());
          }
          write('Unknown command: ' + head + ' (type "help")', 'warn');
      }
    }

    try {
      await command();
    } catch (e) {
      if (e === STALE) return;
      try { write('Error: ' + e.message, 'error'); } catch (late) { if (late !== STALE) throw late; }
    }
  }

  return {
    // Commands run side by side; the promise is for tests.
    run(cmd) {
      sync();
      remember(String(cmd));
      return exec(String(cmd), generation);
    },
    read(since = 0) {
      sync();
      return { view, lines: lines.filter((l) => l.id > since), history: [...history] };
    },
    clear() {
      sync();
      clear();
    },
    stop() { generation++; },
  };
}

module.exports = { createConsoleSession };
