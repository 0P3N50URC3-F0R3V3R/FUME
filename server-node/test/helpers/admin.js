'use strict';
const crypto = require('node:crypto');

const cache = new WeakMap();

// A signed-in admin, written straight into the database so it spends no rate limit.
function adminHeaders(srv, extra = {}) {
    let token = cache.get(srv);
    if (!token) {
        token = crypto.randomBytes(32).toString('hex');
        const id = srv.db.prepare("INSERT INTO users (username,password_hash,steam_id,register_date,role,status) VALUES ('_testadmin','x','_testadmin',0,'admin','active')")
            .run().lastInsertRowid;
        srv.db.prepare('INSERT INTO sessions (token,user_id,expires_at) VALUES (?,?,?)').run(token, id, Math.floor(Date.now() / 1000) + 86400);
        cache.set(srv, token);
    }
    return { Authorization: `Bearer ${token}`, ...extra };
}

module.exports = { adminHeaders };
