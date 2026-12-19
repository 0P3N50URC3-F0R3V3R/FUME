'use strict';

// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const os = require('node:os');
const path = require('node:path');

const WIN = process.platform === 'win32';

function stripNamespacePrefix(s) {
  s = s.replace(/^\\\\[?.]\\UNC\\/i, '\\\\');
  s = s.replace(/^\\\\[?.]\\/, '');
  return s;
}

// \\localhost\C$\x, \\127.0.0.1\C$\x, \\<this host>\C$\x are just C:\x.
function mapLocalAdminShare(s) {
  const hosts = ['localhost', '127\\.0\\.0\\.1', os.hostname().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')];
  const m = new RegExp(`^\\\\\\\\(?:${hosts.join('|')})\\\\([a-z])\\$(\\\\.*)?$`, 'i').exec(s);
  return m ? `${m[1]}:${m[2] || '\\'}` : s;
}

function lexical(p) {
  let s = String(p);
  if (WIN) s = mapLocalAdminShare(stripNamespacePrefix(s.replace(/\//g, '\\')));
  return path.resolve(s);
}

const key = (p) => (WIN ? p.toLowerCase() : p);

// Resolve symlinks/junctions/8.3 names through the deepest existing ancestor, then re-attach the
// non-existent tail. Falls back to the plain lexical form when nothing resolves.
function canonical(p) {
  const lex = lexical(p);
  let cur = lex;
  const tail = [];
  for (;;) {
    try {
      let real = fs.realpathSync.native(cur);
      if (WIN) real = mapLocalAdminShare(stripNamespacePrefix(real));
      return key(path.join(real, ...tail.reverse()));
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return key(lex);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function isAbsolutePath(p) {
  const s = WIN ? mapLocalAdminShare(stripNamespacePrefix(String(p).replace(/\//g, '\\'))) : String(p);
  return path.isAbsolute(s);
}

const isRoot = (c) => path.parse(c).root === c || path.parse(c).root === c + path.sep;

const SYSTEM_ENV = ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData'];
const SYSTEM_DRIVE_DIRS = /^[a-z]:\\(\$recycle\.bin|system volume information|recovery|boot|windows)(\\|$)/i;

// True when `p` must never be used as the download root.
function isSystemPath(p) {
  if (typeof p !== 'string' || p === '' || !isAbsolutePath(p)) return true;
  const lex = key(lexical(p));
  const canon = canonical(p);
  for (const c of [lex, canon]) {
    if (isRoot(c)) return true;
    if (WIN && SYSTEM_DRIVE_DIRS.test(c)) return true;
  }
  for (const name of SYSTEM_ENV) {
    const dir = process.env[name];
    if (!dir) continue;
    const dirs = [key(lexical(dir)), canonical(dir)];
    if (dirs.some((d) => isSameOrInside(lex, d) || isSameOrInside(canon, d))) return true;
  }
  const home = os.homedir();
  if (home && (canon === canonical(home) || lex === key(lexical(home)))) return true;
  return false;
}

// True when deleting `target` recursively could take out a root, home, or any of `guarded`.
function isProtectedDeleteTarget(target, guarded) {
  if (typeof target !== 'string' || target === '' || !isAbsolutePath(target)) return true;
  const forms = [key(lexical(target)), canonical(target)];
  if (forms.some(isRoot)) return true;
  const list = [os.homedir(), ...guarded].filter(Boolean);
  return list.some((g) => {
    const gForms = [key(lexical(g)), canonical(g)];
    return forms.some((t) => gForms.some((gf) => isSameOrInside(gf, t)));
  });
}

module.exports = { isSystemPath, isProtectedDeleteTarget, canonical, isSameOrInside };
