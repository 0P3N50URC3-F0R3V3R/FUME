'use strict';
const log = require('./log');
const { saveSettings } = require('./config');

const HELP = `Commands:
  help                      this list
  status                    port, games, users, connected clients
  games                     list the games
  users                     list the accounts
  approve <name>            approve a pending registration
  reject <name>             reject a pending registration
  ban <name>                ban an account
  unban <name>              lift a ban
  admin <name> [password]   make an account an admin; a password sets it, or creates the account
  delete <appid> [yes]      delete a game and its files
  import                    add the games whose depot folder was copied in
  say <message>             send a message to every connected client
  loglevel [level]          show or set: ${log.LEVELS.join(', ')}
  stop                      shut the server down`;

const table = (rows) => {
    const widths = rows.reduce((w, row) => row.map((cell, i) => Math.max(w[i] || 0, String(cell).length)), []);
    return rows.map((row) => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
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

    const commands = {
        help: () => HELP,
        status: () => table([
            ['Port', srv.port], ['Games', count('depots')], ['Users', count('users')], ['Connected', srv.clientCount()],
            ['Uptime', `${Math.floor(process.uptime() / 60)} min`], ['Log level', log.level()], ['Data dir', srv.dataDir],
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
            return await srv.deleteDepot(appid) || `Deleted ${game.name}.`;
        },
        import: () => {
            const { imported, skipped } = srv.importDepots();
            return [
                ...imported.map((g) => `Imported ${g.appid} (${g.name})${g.notes.length ? ': ' + g.notes.join('; ') : ''}`),
                ...skipped.map((s) => `Skipped ${s.folder}: ${s.reason}`),
            ].join('\n') || 'Nothing to import.';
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
        stop: () => { stop(); return ''; },
    };
    commands.exit = commands.stop;

    return async function run(line) {
        const [, name, rest = ''] = /^\s*(\S*)(?:\s+(.*?))?\s*$/.exec(line);
        if (!name) return '';
        const key = name.toLowerCase();
        if (!Object.hasOwn(commands, key)) return `Unknown command "${name}". Type help.`;
        return commands[key](rest);
    };
}

module.exports = { createCommands };
