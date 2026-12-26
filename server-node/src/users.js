'use strict';

const crypto = require('crypto');
const { promisify } = require('util');
const log = require('./log');

const ROLES = ['admin', 'user'];
const MAX_PENDING = 200;
const MIN_PASSWORD = 8;

const now = () => Date.now() / 1000 | 0;

function genToken() { return crypto.randomBytes(32).toString('hex'); }

const pbkdf2 = promisify(crypto.pbkdf2);
const derive = async (pass, salt) => (await pbkdf2(pass, salt, 100000, 64, 'sha512')).toString('hex');

async function bcrypt(pass) {
    const salt = crypto.randomBytes(16).toString('hex');
    return `pbkdf2:${salt}:${await derive(pass, salt)}`;
}
async function bcryptVerify(pass, stored) {
    if (!stored) return false;
    const [, salt, hash] = stored.split(':');
    if (!salt || !hash) return false;
    const h = await derive(pass, salt);
    return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
}

const newSteamId = () => (76561197960265728n + BigInt(Math.floor(Math.random() * 0x7FFFFFFF))).toString();

const str = (v) => typeof v === 'string' ? v : '';

// settings is the live object owned by the app; it can change between requests.
function createUsers({ db, settings, onRemove = () => {} }) {
    const claimable = () => !db.prepare('SELECT 1 FROM users LIMIT 1').get()
        && !db.prepare("SELECT 1 FROM server_meta WHERE key='console_admin'").get();
    const activeAdmins = () => db.prepare("SELECT id FROM users WHERE role='admin' AND status='active' AND is_banned=0").all();
    const isLastAdmin = (id) => {
        const admins = activeAdmins();
        return admins.length === 1 && String(admins[0].id) === String(id);
    };

    // For a client about to make an account: is the name in use? Closed registration tells a stranger nothing.
    function nameTaken(body, trusted = true) {
        if (!trusted && !claimable() && settings.registration !== 'open' && settings.registration !== 'approval')
            return { success: false, error: 'Registration closed' };
        const username = str(body?.username).trim();
        return { success: true, taken: !!db.prepare('SELECT id FROM users WHERE username=?').get(username) };
    }

    // trusted: the caller is on the LAN. Anyone else waits for an admin and can never be the first account.
    async function register(body, trusted = true) {
        // The first account owns the server, so no registration setting can keep it out.
        const closed = () => (claimable() ? !trusted : settings.registration !== 'open' && settings.registration !== 'approval');
        if (closed()) return { success: false, error: 'Registration closed' };
        const username = str(body?.username).trim();
        const password = str(body?.password);
        if (username.length < 3 || username.length > 32 || /[\x00-\x1f\x7f-\x9f]/.test(username) || password.length < MIN_PASSWORD || password.length > 128)
            return { success: false, error: `The username needs 3-32 characters and the password ${MIN_PASSWORD}-128` };
        const needsApproval = () => (settings.registration === 'approval' || !trusted) && !claimable();
        const refusal = () => {
            if (closed()) return { success: false, error: 'Registration closed' };
            if (db.prepare('SELECT id FROM users WHERE username=?').get(username))
                return { success: false, error: 'Username taken' };
            if (needsApproval() && db.prepare("SELECT COUNT(*) AS n FROM users WHERE status='pending'").get().n >= (trusted ? MAX_PENDING : MAX_PENDING / 2))
                return { success: false, error: 'Too many pending registrations' };
            return null;
        };
        const early = refusal();
        if (early) return early;
        const passwordHash = await bcrypt(password);
        // Other requests may have registered while hashing.
        const late = refusal();
        if (late) return late;
        // No await from here to the insert, so only one registration can be the first.
        const first = claimable();
        const pending = needsApproval();
        const steamId = newSteamId();
        db.prepare('INSERT INTO users (username,password_hash,steam_id,register_date,status,role) VALUES (?,?,?,?,?,?)')
          .run(username, passwordHash, steamId, now(), pending ? 'pending' : 'active', first ? 'admin' : 'user');
        log.info(`Registered ${JSON.stringify(username)}${first ? ' as admin' : pending ? ', waiting for approval' : ''}`);
        if (first) return { success: true, role: 'admin' };
        return pending ? { success: true, pending: true } : { success: true };
    }

    async function login(body, ip) {
        const username = str(body?.username).trim();
        const password = str(body?.password);
        if (!username || !password) return { success: false, error: 'Missing credentials' };
        const find = () => db.prepare('SELECT * FROM users WHERE username=?').get(username);
        const found = find();
        if (!found || !await bcryptVerify(password, found.password_hash)) {
            log.warn(`Failed sign-in for ${JSON.stringify(username.slice(0, 32))} from ${ip}`);
            return { success: false, error: 'Invalid credentials' };
        }
        // Re-read: an admin may have banned or removed the user while hashing.
        const user = find();
        if (!user) return { success: false, error: 'Invalid credentials' };
        if (user.is_banned) return { success: false, error: 'Banned' };
        if (user.status !== 'active') return { success: false, error: 'Account pending approval' };
        const token = genToken();
        db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)')
          .run(token, user.id, now() + 86400 * 7);
        db.prepare('UPDATE users SET last_login=? WHERE id=?').run(now(), user.id);
        log.info(`Signed in: ${JSON.stringify(user.username)}`);
        return { success: true, token, user: { id: user.id, username: user.username, role: user.role } };
    }

    function sessionUser(token) {
        return db.prepare(`SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id=s.user_id
                           WHERE s.token=? AND s.expires_at>? AND u.is_banned=0 AND u.status='active'`)
                 .get(token, now()) || null;
    }

    const needsConsoleAdmin = () => !claimable() && !activeAdmins().length;

    function endSession(token) {
        db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    }

    // Console only (server.js --make-admin): the way back in when no admin can sign in.
    async function makeAdmin(username, password) {
        const find = () => db.prepare('SELECT id, register_date, last_login FROM users WHERE username=?').get(username);
        let user = find();
        if (!user && password === undefined) return { success: false, error: 'No such user. Give a password to create the account.' };
        if (password !== undefined && password.length < MIN_PASSWORD)
            return { success: false, error: `Password must be at least ${MIN_PASSWORD} characters` };
        let created = false;
        if (!user) {
            if (username !== username.trim() || username.length < 3 || username.length > 32)
                return { success: false, error: 'The username needs 3-32 characters' };
            db.prepare("INSERT INTO users (username,password_hash,steam_id,register_date) VALUES (?,'',?,?)")
              .run(username, newSteamId(), now());
            user = find();
            created = true;
        }
        const passwordHash = password === undefined ? null : await bcrypt(password);
        db.transaction(() => {
            db.prepare("UPDATE users SET role='admin', status='active', is_banned=0 WHERE id=?").run(user.id);
            if (passwordHash) {
                db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash, user.id);
                db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
            }
        })();
        return { success: true, created, registered: user.register_date, lastLogin: user.last_login };
    }

    // Console only. Role and status stay as they are.
    async function setPassword(username, password) {
        const user = db.prepare('SELECT id FROM users WHERE username=?').get(username);
        if (!user) return { success: false, error: `No such user: ${username}` };
        if (password.length < MIN_PASSWORD) return { success: false, error: `Password must be at least ${MIN_PASSWORD} characters` };
        const passwordHash = await bcrypt(password);
        db.transaction(() => {
            db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash, user.id);
            db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
        })();
        return { success: true };
    }

    function purgeExpiredSessions() {
        db.prepare('DELETE FROM sessions WHERE expires_at<?').run(now());
    }

    const ban = db.transaction((id) => {
        db.prepare('UPDATE users SET is_banned=1 WHERE id=?').run(id);
        db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    });

    const approve = (id) => db.prepare("UPDATE users SET status='active' WHERE id=?").run(id);
    const reject = (id) => {
        onRemove(id);
        db.prepare('DELETE FROM users WHERE id=?').run(id);
    };
    const unban = (id) => db.prepare('UPDATE users SET is_banned=0 WHERE id=?').run(id);

    function mountAdmin(router) {
        const find = (id) => db.prepare('SELECT id,status FROM users WHERE id=?').get(id);
        const fail = (res, status, error) => res.status(status).json({ success: false, error });
        const keepAnAdmin = (res) => fail(res, 409, 'The server needs at least one active admin');

        function onPending(action) {
            return (req, res) => {
                const user = find(req.params.id);
                if (!user) return fail(res, 404, 'User not found');
                if (user.status !== 'pending') return fail(res, 400, 'User is not pending');
                action(user.id);
                res.json({ success: true });
            };
        }

        router.get('/users', (req, res) => {
            res.json({ success: true, users: db.prepare(
                'SELECT id,username,email,steam_id,is_banned,register_date,last_login,role,status FROM users').all() });
        });
        router.post('/users/:id/approve', onPending(approve));
        router.post('/users/:id/reject', onPending(reject));
        router.put('/users/:id/role', (req, res) => {
            const role = req.body?.role;
            if (!ROLES.includes(role)) return fail(res, 400, "role must be 'admin' or 'user'");
            const user = find(req.params.id);
            if (!user) return fail(res, 404, 'User not found');
            if (role !== 'admin' && isLastAdmin(user.id)) return keepAnAdmin(res);
            db.prepare('UPDATE users SET role=? WHERE id=?').run(role, user.id);
            res.json({ success: true });
        });
        router.post('/users/:id/ban', (req, res) => {
            // The id as stored: SQLite also matches spellings such as "1.0".
            const id = find(req.params.id)?.id;
            if (isLastAdmin(id)) return keepAnAdmin(res);
            ban(id ?? req.params.id);
            res.json({ success: true });
        });
        router.post('/users/:id/unban', (req, res) => {
            unban(req.params.id);
            res.json({ success: true });
        });
    }

    return { register, nameTaken, login, sessionUser, needsConsoleAdmin, endSession, makeAdmin, setPassword, purgeExpiredSessions, mountAdmin, approve, reject, ban, unban, isLastAdmin };
}

module.exports = { createUsers };
