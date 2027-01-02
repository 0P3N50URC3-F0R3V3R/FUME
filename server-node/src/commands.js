'use strict';
const os = require('os');
const log = require('./log');
const { saveSettings } = require('./config');
const { StorageUnavailable } = require('./storage');

const HELP = `Commands:
  help                      this list
  status                    port, games, users, connected clients
  games                     list the games
  users                     list the accounts
  list games|users|players  the same, under one word
  depots                    every game with kind, size and state
  info <appid>              one game
  hide <appid>              take a game out of the store
  show <appid>              put it back
  passwd <name> <password>  set a password and sign the account out (quote a name with spaces)
  news [add <title> | <text>] [del <id>]
  update [check|install]    show, look for or install a server update
  netdiag                   what the server listens on
  players                   connected clients
  kick <name>               sign an account out and disconnect it
  maintenance [on [message]|off]  pause game downloads
  verify <appid|all> [quick]  check the depot files in the background
  verify status|stop        how far it is, or end it
  depth <appid|all> [force]  make depth pictures from the covers
  depth status|stop         how far it is, or end it
  approve <name>            approve a pending registration
  reject <name>             reject a pending registration
  ban <name>                ban an account
  unban <name>              lift a ban
  admin <name> [password]   make an account an admin; a password sets it, or creates the account
  delete <appid> [yes]      delete a game and its files
  import                    add the games whose depot folder was copied in
  storage                   depot locations and their free space
  storage add <path>        add a depot folder on another drive
  storage remove <id>       forget an unused location
  storage check             check the drives now
  say <message>             send a message to every connected client
  loglevel [level]          show or set: ${log.LEVELS.join(', ')}
  stop                      shut the server down (remote: stop yes)`;

// Names come from players and admins: they must not add rows or steer the terminal.
const CONTROLS = /[\x00-\x1f\x7f-\x9f]/g;
const table = (rows) => {
    const cells = rows.map((row) => row.map((cell) => String(cell).replace(CONTROLS, ' ')));
    const widths = cells.reduce((w, row) => row.map((cell, i) => Math.max(w[i] || 0, cell.length)), []);
    return cells.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
};

function createCommands(srv, { stop }) {
    const { db, users } = srv;
    const count = (name) => db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;

    const onUser = (done, action) => (name) => {
        if (!name) return 'Give a user name.';
        const user = db.prepare('SELECT id,username,status FROM users WHERE username=?').get(name);
        if (!user) return `No such user: ${name}`;
        const refusal = action(user);
        if (refusal) return refusal;
        log.info(`Console: ${user.username} is ${done}`);
        return `${user.username} is ${done}.`;
    };
    const pending = (action) => (user) => (user.status === 'pending' ? void action(user.id) : `${user.username} is not pending.`);

    const game = (appid) => srv.depots().find((d) => d.appid === appid);
    const onGame = (word, action) => (appid) => {
        if (!appid) return `Usage: ${word} <appid>`;
        const found = game(appid);
        return found ? action(found) : `No such game: ${appid}`;
    };
    const state = (g) => (g.is_active ? 'active' : 'hidden');
    const locator = () => {
        const locations = new Map(srv.storage.list().map((l) => [l.id, l]));
        return (appid) => locations.get(srv.storage.locationOf(appid));
    };
    const visibility = (word, on) => onGame(word, (g) => {
        srv.setActive(g.appid, on);
        return `${g.name} is ${on ? 'shown' : 'hidden'}.`;
    });

    const NEWS_USAGE = 'Usage: news | news add <title> | <text> | news del <id>';
    const news = (rest) => {
        const [, word = '', arg = ''] = /^(\S*)(?:\s+(.*))?$/.exec(rest);
        if (!word) {
            const rows = db.prepare('SELECT id,title,created_at,is_published FROM news ORDER BY created_at DESC, id DESC').all();
            return rows.length
                ? table(rows.map((n) => [n.id, new Date(n.created_at * 1000).toISOString().slice(0, 10), n.title, n.is_published ? 'published' : 'draft']))
                : 'No news.';
        }
        if (word === 'add') {
            const bar = arg.indexOf('|');
            const title = arg.slice(0, bar).trim();
            const body = arg.slice(bar + 1).trim();
            if (bar < 0 || !title || !body) return 'Usage: news add <title> | <text>';
            const id = db.prepare('INSERT INTO news (title,body,created_at,is_published) VALUES (?,?,?,1)').run(title, body, Date.now() / 1000 | 0).lastInsertRowid;
            srv.pushNews();
            return `Added news ${id}.`;
        }
        if (word === 'del' && arg) {
            if (!db.prepare('DELETE FROM news WHERE id=?').run(arg).changes) return `No such news: ${arg}`;
            srv.pushNews();
            return 'Deleted.';
        }
        return NEWS_USAGE;
    };
    const importLines = ({ imported, skipped }) => [
        ...imported.map((g) => `Imported ${g.appid} (${g.name})${g.notes.length ? ': ' + g.notes.join('; ') : ''}`),
        ...skipped.map((s) => `Skipped ${s.folder}: ${s.reason}`),
    ];

    const locationTable = () => table(srv.storage.list().map((l) => [
        l.id, l.path, l.free === null ? '-' : `${srv.formatBytes(l.free)} free`,
        l.available ? 'available' : 'unavailable', `${l.games} game${l.games === 1 ? '' : 's'}`,
    ]));
    const storage = (rest) => {
        const [, word = '', arg = ''] = /^(\S*)(?:\s+(.*))?$/.exec(rest);
        if (!word) return locationTable();
        if (word === 'add' && arg) {
            const result = srv.addLocation(arg);
            if (!result.success) return result.error;
            return [`Added ${result.location.path} (${result.location.id}).`, ...importLines(result)].join('\n');
        }
        if (word === 'remove' && arg) {
            if (!srv.storage.list().some((l) => l.id === arg)) return `No such location: ${arg}`;
            const result = srv.removeLocation(arg);
            return result.success ? `Removed ${arg}.` : result.error;
        }
        if (word === 'check' && !arg) {
            srv.checkStorage();
            return locationTable();
        }
        return 'Usage: storage [add <path> | remove <id> | check]';
    };

    const version = () => {
        const s = srv.updater.status();
        return `Version ${s.current}. Available: ${s.available?.version ?? 'none'}.${s.error ? `\nLast error: ${s.error}` : ''}`;
    };
    const update = async (rest, source) => {
        if (!rest) return version();
        if (rest === 'check') {
            await srv.updater.check();
            return version();
        }
        if (rest !== 'install' && rest !== 'install yes') return 'Usage: update [check|install]';
        if (source && rest !== 'install yes') return 'This restarts the server. To confirm: update install yes';
        const target = srv.updater.status().available?.version;
        try {
            srv.updater.install().catch(() => {});
        } catch (e) {
            return e.message;
        }
        return `Installing ${target}.`;
    };

    const maintenance = (rest) => {
        const [, word = '', message = ''] = /^(\S*)(?:\s+(.*))?$/.exec(rest);
        if (word === 'on') srv.setMaintenance(message || 'Downloads are paused for maintenance.');
        else if (word === 'off' && !message) srv.setMaintenance('');
        else if (word) return 'Usage: maintenance [on [message]|off]';
        return srv.maintenance() ? `Maintenance is on: ${srv.maintenance()}` : 'Maintenance is off.';
    };

    const verify = (rest) => {
        const [what, flag, more] = rest.split(/\s+/);
        if (what === 'status' && !flag) return srv.verify.status();
        if (what === 'stop' && !flag) return srv.verify.stop();
        if (!what || more || (flag && flag !== 'quick')) return 'Usage: verify <appid|all> [quick] | status | stop';
        if (what !== 'all' && !game(what)) return `No such game: ${what}`;
        return srv.verify.start(what === 'all' ? null : what, !!flag);
    };

    const depth = (rest) => {
        const [what, flag, more] = rest.split(/\s+/);
        if (what === 'status' && !flag) return srv.depth.status();
        if (what === 'stop' && !flag) return srv.depth.stop();
        if (!what || what === 'status' || what === 'stop' || more || (flag && flag !== 'force')) return 'Usage: depth <appid|all> [force] | status | stop';
        return srv.makeDepth(what === 'all' ? null : what, !!flag);
    };

    const commands = {
        help: () => HELP,
        verify,
        depth,
        maintenance,
        news,
        update,
        storage,
        netdiag: () => table([
            ['HTTP', `0.0.0.0:${srv.port}`],
            ['Addresses', Object.values(os.networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address).join(', ') || 'none'],
            ['Discovery', srv.discoveryPort ? `UDP ${srv.discoveryPort}` : 'off'],
            ['Connected', srv.clientCount()],
        ]),
        list: (what) => (['games', 'users', 'players'].includes(what) ? commands[what]('') : 'Usage: list games|users|players'),
        players: () => {
            const rows = [...srv.players()].sort((a, b) => a.since - b.since);
            const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
            return rows.length ? table(rows.map((p) => [p.ip, p.name ?? '-', clock(p.since)])) : 'No players.';
        },
        kick: (name) => {
            if (!name) return 'Usage: kick <name>';
            const user = db.prepare('SELECT id,username FROM users WHERE username=?').get(name);
            if (!user) return `No such user: ${name}`;
            db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
            const count = srv.disconnect(user.id);
            log.info(`Console: ${user.username} is kicked`);
            return `Kicked ${user.username} (${count} connections).`;
        },
        depots: () => {
            const rows = srv.depots();
            const locate = locator();
            return rows.length
                ? table(rows.map((g) => {
                    const { path, available } = locate(g.appid);
                    return [g.appid, g.kind, g.size_formatted, path, state(g), available ? '' : 'unavailable'];
                }))
                : 'No games.';
        },
        info: onGame('info', (g) => {
            const { path, available } = locator()(g.appid);
            return table([
                ['App ID', g.appid], ['Name', g.name], ['Version', g.version], ['Kind', g.kind], ['Size', g.size_formatted],
                ['Location', path], ['State', available ? state(g) : `${state(g)}, unavailable`],
            ]);
        }),
        hide: visibility('hide', false),
        show: visibility('show', true),
        passwd: async (rest) => {
            const [, quoted, plain, password] = /^(?:"([^"]+)"|(\S*))(?:\s+(.+))?$/.exec(rest);
            const name = quoted ?? plain;
            if (!name || !password) return 'Usage: passwd <name> <password>';
            const result = await users.setPassword(name, password);
            if (!result.success) return result.error;
            log.info(`Console: ${name} has a new password`);
            return `${name} has a new password.`;
        },
        status: () => table([
            ['Port', srv.port], ['Games', count('depots')], ['Users', count('users')], ['Connected', srv.clientCount()],
            ['Uptime', `${Math.floor(process.uptime() / 60)} min`], ['Log level', log.level()], ['Maintenance', srv.maintenance() ? 'on' : 'off'], ['Data dir', srv.dataDir],
        ]),
        games: () => {
            const rows = db.prepare('SELECT appid,name,version,is_active FROM depots ORDER BY name COLLATE NOCASE').all();
            return rows.length ? table(rows.map((g) => [g.appid, g.name, g.version, g.is_active ? '' : 'hidden'])) : 'No games.';
        },
        users: () => {
            const rows = db.prepare('SELECT username,role,status,is_banned FROM users ORDER BY username COLLATE NOCASE').all();
            return rows.length ? table(rows.map((u) => [u.username, u.role, u.status, u.is_banned ? 'banned' : ''])) : 'No accounts.';
        },
        approve: onUser('approved', pending(users.approve)),
        reject: onUser('rejected', pending(users.reject)),
        ban: onUser('banned', (user) => (users.isLastAdmin(user.id) ? 'The server needs at least one active admin.' : void users.ban(user.id))),
        unban: onUser('unbanned', (user) => void users.unban(user.id)),
        admin: async (rest) => {
            const [, name, password] = /^(\S*)(?:\s+(.+))?$/.exec(rest);
            if (!name) return 'Usage: admin <name> [password]';
            const result = await users.makeAdmin(name, password);
            if (!result.success) return result.error;
            log.info(`Console: ${name} is now an admin`);
            return `${name} is now an admin.`;
        },
        delete: async (rest) => {
            const [appid, confirmed] = rest.split(/\s+/);
            if (!appid) return 'Usage: delete <appid> [yes]';
            const game = db.prepare('SELECT name FROM depots WHERE appid=?').get(appid);
            if (!game) return `No such game: ${appid}`;
            if (confirmed !== 'yes') return `This deletes ${game.name} and its files. To confirm: delete ${appid} yes`;
            try {
                return await srv.deleteDepot(appid) || `Deleted ${game.name}.`;
            } catch (e) {
                if (e instanceof StorageUnavailable) return e.message;
                throw e;
            }
        },
        import: () => {
            return importLines(srv.importDepots()).join('\n') || 'Nothing to import.';
        },
        say: (message) => {
            if (!message) return 'Usage: say <message>';
            const sent = srv.broadcast(message);
            return `Sent to ${sent} client${sent === 1 ? '' : 's'}.`;
        },
        loglevel: (level) => {
            if (level) {
                if (!log.setLevel(level)) return `Levels: ${log.LEVELS.join(', ')}`;
                saveSettings(srv.dataDir, { log_level: level });
            }
            return `Log level: ${log.level()}`;
        },
        stop: (rest, source, name) => {
            if (!source) { stop(); return ''; }
            if (rest !== 'yes') return `This shuts the server down. To confirm: ${name} yes`;
            // Closing cuts every connection, so the reply leaves first.
            source.after(stop);
            return 'Server is stopping.';
        },
    };
    commands.exit = commands.stop;

    async function dispatch(line, source) {
        const [, name, rest = ''] = /^\s*(\S*)(?:\s+(.*?))?\s*$/.exec(line);
        if (!name) return '';
        const key = name.toLowerCase();
        // A client asks for a job's status every few seconds until it ends.
        if (source && !/^(depth|verify) status$/.test(`${key} ${rest}`)) log.info(`Console: ${source.admin} ran ${[key, rest.split(/\s+/)[0]].filter(Boolean).join(' ')}`);
        if (!Object.hasOwn(commands, key)) return `Unknown command "${name}". Type help.`;
        return commands[key](rest, source, key);
    }

    // Typed and remote lines take turns.
    let queue = Promise.resolve();
    return function run(line, source) {
        const reply = queue.then(() => dispatch(line, source)).then((out) => out && out.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' '));
        queue = reply.catch(() => {});
        return reply;
    };
}

module.exports = { createCommands };
