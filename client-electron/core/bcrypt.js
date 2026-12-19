'use strict';

// Dependency-free bcrypt ($2y$/$2a$/$2b$), compatible with PHP password_hash/password_verify.
// Blowfish's initial P-array and S-boxes are the hex digits of pi's fractional part; they
// are derived once on first use (Machin formula, BigInt) instead of embedding 4 KB of tables.

const crypto = require('node:crypto');

const ALPHABET = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const WORDS = 18 + 4 * 256;

// verify() runs synchronously on the main process; an untrusted stored hash must not pick an unbounded cost.
const MAX_VERIFY_COST = 16;

let initState = null;

function arccotScaled(x, scale) {
  const X = BigInt(x);
  const x2 = X * X;
  let term = scale / X;
  let sum = term;
  for (let n = 1n; term !== 0n; n++) {
    term /= x2;
    const t = term / (2n * n + 1n);
    sum += n % 2n === 1n ? -t : t;
  }
  return sum;
}

function getInitState() {
  if (initState) return initState;
  const bits = BigInt(WORDS * 32);
  const guard = 64n;
  const scale = 1n << (bits + guard);
  const pi = 16n * arccotScaled(5, scale) - 4n * arccotScaled(239, scale);
  const frac = (pi - 3n * scale) >> guard;
  const out = new Uint32Array(WORDS);
  for (let i = 0; i < WORDS; i++) {
    out[i] = Number((frac >> (bits - 32n * BigInt(i + 1))) & 0xffffffffn);
  }
  initState = out;
  return out;
}

function F(S, x) {
  return ((((S[x >>> 24] + S[256 + ((x >>> 16) & 255)]) ^ S[512 + ((x >>> 8) & 255)]) + S[768 + (x & 255)]) >>> 0);
}

function encipher(P, S, lr) {
  let l = lr[0] ^ P[0];
  let r = lr[1];
  for (let i = 1; i <= 15; i += 2) {
    r ^= F(S, l) ^ P[i];
    l ^= F(S, r) ^ P[i + 1];
  }
  lr[0] = (r ^ P[17]) >>> 0;
  lr[1] = l >>> 0;
}

function streamWord(data, pos) {
  let w = 0;
  for (let i = 0; i < 4; i++) {
    w = (w << 8) | data[pos.v];
    pos.v = (pos.v + 1) % data.length;
  }
  return w >>> 0;
}

function expandKey(P, S, key, salt) {
  const kp = { v: 0 };
  for (let i = 0; i < 18; i++) P[i] ^= streamWord(key, kp);
  const lr = [0, 0];
  const sp = { v: 0 };
  for (let i = 0; i < 18; i += 2) {
    if (salt) {
      lr[0] ^= streamWord(salt, sp);
      lr[1] ^= streamWord(salt, sp);
    }
    encipher(P, S, lr);
    P[i] = lr[0];
    P[i + 1] = lr[1];
  }
  for (let i = 0; i < 1024; i += 2) {
    if (salt) {
      lr[0] ^= streamWord(salt, sp);
      lr[1] ^= streamWord(salt, sp);
    }
    encipher(P, S, lr);
    S[i] = lr[0];
    S[i + 1] = lr[1];
  }
}

function b64enc(buf) {
  const std = buf.toString('base64').replace(/=+$/, '');
  let out = '';
  for (const c of std) out += ALPHABET[STD.indexOf(c)];
  return out;
}

function b64dec(str) {
  let std = '';
  for (const c of str) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) return null;
    std += STD[i];
  }
  return Buffer.from(std, 'base64');
}

function rawBcrypt(password, salt, cost) {
  const key = Buffer.concat([Buffer.from(String(password), 'utf8'), Buffer.from([0])]).subarray(0, 72);
  const st = new Uint32Array(getInitState());
  const P = st.subarray(0, 18);
  const S = st.subarray(18);
  expandKey(P, S, key, salt);
  for (let n = 0; n < 2 ** cost; n++) {
    expandKey(P, S, key, null);
    expandKey(P, S, salt, null);
  }
  const text = Buffer.from('OrpheanBeholderScryDoubt', 'latin1');
  const words = [];
  for (let i = 0; i < 6; i++) words.push(text.readUInt32BE(i * 4));
  const lr = [0, 0];
  for (let b = 0; b < 3; b++) {
    lr[0] = words[b * 2];
    lr[1] = words[b * 2 + 1];
    for (let i = 0; i < 64; i++) encipher(P, S, lr);
    words[b * 2] = lr[0];
    words[b * 2 + 1] = lr[1];
  }
  const out = Buffer.alloc(24);
  words.forEach((w, i) => out.writeUInt32BE(w, i * 4));
  return out.subarray(0, 23);
}

function hash(password, cost = 10) {
  const salt = crypto.randomBytes(16);
  const h = rawBcrypt(password, salt, cost);
  return `$2y$${String(cost).padStart(2, '0')}$${b64enc(salt).slice(0, 22)}${b64enc(h)}`;
}

function verify(password, stored) {
  const m = /^\$2[abxy]\$(\d\d)\$([./A-Za-z0-9]{22})([./A-Za-z0-9]{31})$/.exec(String(stored || ''));
  if (!m) return false;
  const cost = parseInt(m[1], 10);
  if (cost < 4 || cost > MAX_VERIFY_COST) return false;
  const salt = b64dec(m[2]);
  if (!salt || salt.length < 16) return false;
  const got = Buffer.from(b64enc(rawBcrypt(password, salt.subarray(0, 16), cost)));
  const want = Buffer.from(m[3]);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

module.exports = { hash, verify };
