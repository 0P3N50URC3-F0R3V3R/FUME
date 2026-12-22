'use strict';

// What players of this server see of each other: profile texts, emulator IDs, playtime and the avatar.
const fs = require('fs');
const path = require('path');
const express = require('express');

const MAX_AVATAR = 5 * 1024 * 1024;
const MAX_GAMES = 500;

const str = (v, max) => (typeof v === 'string' ? v.replace(/\0/g, '').slice(0, max) : '');
const count = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
const hex32 = (v) => (typeof v === 'string' && /^[0-9a-f]{32}$/i.test(v) ? v.toLowerCase() : '');

function imageType(b) {
    if (b.length < 12) return null;
    if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    return null;
}

function clean(body) {
    const games = (Array.isArray(body?.games) ? body.games : []).slice(0, MAX_GAMES)
        .filter((g) => g && typeof g === 'object')
        .map((g) => ({ appid: str(g.appid, 64), name: str(g.name, 120), minutes: count(g.minutes), last: count(g.last) }));
    return {
        persona: str(body?.persona, 64),
        bio: str(body?.bio, 2000),
        steam_id: /^\d{1,20}$/.test(body?.steam_id) ? body.steam_id : '',
        epic_id: hex32(body?.epic_id),
        epic_uid: hex32(body?.epic_uid),
        games,
    };
}

function createProfiles({ db, dataDir }) {
    const dir = path.join(dataDir, 'avatars');
    fs.mkdirSync(dir, { recursive: true });
    const avatarFile = (id) => path.join(dir, `${Number(id)}.img`);
    const avatarStamp = (id) => fs.statSync(avatarFile(id), { throwIfNoEntry: false })?.mtimeMs ?? 0;

    const SELECT = `SELECT u.id, u.username, u.role, u.register_date, u.last_login, p.persona, p.bio, p.steam_id, p.epic_id,
        p.epic_uid, p.games_json, p.total, p.updated FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.status = 'active' AND u.is_banned = 0`;

    const summary = (r) => ({
        id: r.id, username: r.username, persona: r.persona || r.username, steam_id: r.steam_id || '',
        total: r.total || 0, avatar: Math.floor(avatarStamp(r.id)),
    });

    function full(id) {
        const r = db.prepare(`${SELECT} AND u.id = ?`).get(id);
        if (!r) return null;
        let games = [];
        try { games = JSON.parse(r.games_json || '[]'); } catch {}
        return {
            ...summary(r), role: r.role, registered: r.register_date, last_login: r.last_login,
            bio: r.bio || '', epic_id: r.epic_id || '', epic_uid: r.epic_uid || '', games,
        };
    }

    function search(q) {
        const like = `%${str(q, 64).replace(/[\\%_]/g, '\\$&')}%`;
        return db.prepare(`${SELECT} AND (u.username LIKE ? ESCAPE '\\' OR p.persona LIKE ? ESCAPE '\\' OR p.steam_id LIKE ? ESCAPE '\\')
            ORDER BY u.username COLLATE NOCASE LIMIT 200`).all(like, like, like).map(summary);
    }

    function save(userId, body) {
        const p = clean(body);
        // Another PC of the same player reports only what was played there.
        const before = full(userId)?.games || [];
        for (const old of before) {
            const now = p.games.find((g) => g.appid === old.appid);
            if (!now) p.games.push(old);
            else { now.minutes = Math.max(now.minutes, old.minutes); now.last = Math.max(now.last, old.last); }
        }
        // A game hidden after it was published goes away too.
        const hidden = new Set(Array.isArray(body?.hidden) ? body.hidden : []);
        p.games = p.games.filter((g) => !hidden.has(g.appid)).sort((a, b) => b.minutes - a.minutes).slice(0, MAX_GAMES);
        p.total = p.games.reduce((n, g) => n + g.minutes, 0);
        db.prepare(`INSERT INTO user_profiles (user_id, persona, bio, steam_id, epic_id, epic_uid, games_json, total, updated)
            VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET persona = excluded.persona, bio = excluded.bio,
            steam_id = excluded.steam_id, epic_id = excluded.epic_id, epic_uid = excluded.epic_uid,
            games_json = excluded.games_json, total = excluded.total, updated = excluded.updated`)
            .run(userId, p.persona, p.bio, p.steam_id, p.epic_id, p.epic_uid, JSON.stringify(p.games), p.total, Math.floor(Date.now() / 1000));
    }

    function removeUser(userId) {
        db.prepare('DELETE FROM user_profiles WHERE user_id = ?').run(userId);
        fs.rmSync(avatarFile(userId), { force: true });
    }

    function sendAvatar(res, id) {
        let bytes;
        try { bytes = fs.readFileSync(avatarFile(id)); } catch { return res.status(404).json({ success: false, error: 'No avatar' }); }
        res.set({ 'Content-Type': imageType(bytes) || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.send(bytes);
    }

    function mount(app, { sessionOf, limit }) {
        const auth = (req, res, next) => {
            req.player = sessionOf(req);
            if (!req.player) return res.status(401).json({ success: false, error: 'Sign in required' });
            next();
        };

        app.get('/api/profile', limit, auth, (req, res) => res.json({ success: true, profile: full(req.player.id) }));
        app.put('/api/profile', limit, auth, express.json({ limit: '512kb' }), (req, res) => {
            save(req.player.id, req.body);
            res.json({ success: true });
        });
        app.put('/api/profile/avatar', limit, auth, express.raw({ type: () => true, limit: MAX_AVATAR }), (req, res) => {
            if (!Buffer.isBuffer(req.body) || !imageType(req.body)) return res.status(400).json({ success: false, error: 'Invalid image file' });
            fs.writeFileSync(avatarFile(req.player.id), req.body);
            res.json({ success: true });
        });
        app.get('/api/users', limit, auth, (req, res) => res.json({ success: true, users: search(req.query.q) }));
        app.get('/api/users/:id', limit, auth, (req, res) => {
            const user = full(Number(req.params.id) || 0);
            if (!user) return res.status(404).json({ success: false, error: 'Unknown player' });
            res.json({ success: true, user });
        });
        app.get('/api/users/:id/avatar', limit, auth, (req, res) => sendAvatar(res, Number(req.params.id) || 0));
    }

    return { mount, removeUser };
}

module.exports = { createProfiles };
