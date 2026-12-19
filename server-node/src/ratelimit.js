'use strict';

// Sliding window per key, in memory. take() and retryAfter() return 0, or the seconds to wait.
function createRateLimiter({ max, windowMs, maxKeys = 10000, now = Date.now }) {
    const hits = new Map();

    function recent(key) {
        const since = now() - windowMs;
        const list = (hits.get(key) || []).filter((t) => t > since);
        if (list.length) hits.set(key, list);
        else hits.delete(key);
        return list;
    }

    function retryAfter(key) {
        const list = recent(key);
        return list.length < max ? 0 : Math.ceil((list[0] + windowMs - now()) / 1000);
    }

    function add(key) {
        const list = recent(key);
        if (!list.length && hits.size >= maxKeys) hits.delete(hits.keys().next().value);
        list.push(now());
        hits.set(key, list);
    }

    function take(key) {
        const wait = retryAfter(key);
        if (!wait) add(key);
        return wait;
    }

    return { retryAfter, add, take, size: () => hits.size };
}

function tooMany(res, wait) {
    return res.status(429).set('Retry-After', String(wait)).json({ success: false, error: 'Too many requests, try again later' });
}

function perIp(limiter) {
    return (req, res, next) => {
        const wait = limiter.take(req.ip);
        if (wait) return tooMany(res, wait);
        next();
    };
}

// Failed sign-ins per address, and per account so that many addresses cannot share the guessing.
function createLoginGuard({ perAddress = 10, perAccount = 30, windowMs = 60_000 } = {}) {
    const addresses = createRateLimiter({ max: perAddress, windowMs });
    const accounts = createRateLimiter({ max: perAccount, windowMs });
    const name = (username) => String(username ?? '').trim().toLowerCase().slice(0, 64);
    return {
        retryAfter: (ip, username) => addresses.retryAfter(ip) || accounts.retryAfter(name(username)),
        fail(ip, username) {
            addresses.add(ip);
            accounts.add(name(username));
        },
    };
}

module.exports = { createRateLimiter, createLoginGuard, tooMany, perIp };
