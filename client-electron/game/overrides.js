'use strict';

// Electron's fs shows an .asar file as a folder, and games ship them.
const fs = require('original-fs');
const path = require('node:path');
const { canonical, isSameOrInside } = require('../core/pathguard');
const { expandPlaceholders } = require('../core/placeholders');

const MAX_FILES = 30;
const MAX_PATH = 260;
const MAX_BYTES = 262144;
const EXTENSIONS = /\.(ini|json|txt|cfg|bat|cmd)$/i;
const MERGED_INI = new Set(['configs.main.ini', 'configs.user.ini', 'configs.overlay.ini']);
const BROADCASTS = 'custom_broadcasts.txt';
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9\u00b9\u00b2\u00b3]) *(\.|$)/i;

// ASCII only: merged text is latin1-decoded UTF-8, where trim() and toLowerCase() would hit continuation bytes.
const trim = (s) => s.replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, '');
const lower = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const BOM = /^(﻿|\xEF\xBB\xBF)?/;

function splitBom(s) {
  const bom = BOM.exec(s)[0];
  return [bom, s.slice(bom.length)];
}

const sectionName = (line) => {
  const m = /^\[(.*?)\][ \t]*(?:[;#].*)?$/.exec(trim(line));
  return m ? lower(trim(m[1])) : null;
};

const keyName = (line) => {
  const s = trim(line);
  const eq = s.indexOf('=');
  if (eq < 1 || s[0] === ';' || s[0] === '#') return null;
  return lower(trim(s.slice(0, eq)));
};

function parseIni(text) {
  const sections = new Map();
  let current = '';
  let header = null;
  for (const line of splitBom(text)[1].split(/\r?\n/)) {
    const name = sectionName(line);
    if (name !== null) {
      current = name;
      header = trim(line);
      continue;
    }
    const key = keyName(line);
    if (key === null) continue;
    if (!sections.has(current)) sections.set(current, { header, keys: new Map() });
    sections.get(current).keys.set(key, line);
  }
  return sections;
}

function mergeIni(base, over) {
  const wanted = parseIni(over);
  const [bom, body] = splitBom(base);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.match(/[^\n]*\n|[^\n]+$/g) || [];
  const found = new Set();
  // Per section: the line index new keys go in front of.
  const insertAt = new Map([['', 0]]);
  let current = '';
  lines.forEach((line, i) => {
    const text = line.replace(/\r?\n$/, '');
    const name = sectionName(text);
    if (name !== null) {
      current = name;
      insertAt.set(current, i + 1);
      return;
    }
    const key = keyName(text);
    if (key === null) return;
    insertAt.set(current, i + 1);
    const section = wanted.get(current);
    if (!section || !section.keys.has(key)) return;
    lines[i] = section.keys.get(key) + line.slice(text.length);
    found.add(`${current}\n${key}`);
  });

  const inserts = new Map();
  const appended = [];
  for (const [name, section] of wanted) {
    const missing = [...section.keys].filter(([key]) => !found.has(`${name}\n${key}`)).map(([, line]) => line + eol);
    if (!missing.length) continue;
    if (insertAt.has(name)) inserts.set(insertAt.get(name), missing);
    else appended.push(section.header + eol, ...missing);
  }

  let out = '';
  const add = (chunks) => {
    if (out && !out.endsWith('\n')) out += eol;
    out += chunks.join('');
  };
  for (let i = 0; i <= lines.length; i++) {
    if (inserts.has(i)) add(inserts.get(i));
    if (i < lines.length) out += lines[i];
  }
  if (appended.length) add(appended);
  return bom + out;
}

function unionLines(base, over) {
  const lines = [base, over].flatMap((s) => splitBom(s)[1].split('\n').map(trim));
  return [...new Set(lines.filter((s) => s !== '' && s[0] !== '#'))].join('\n');
}

function unsafeRelative(rel) {
  if (typeof rel !== 'string' || rel === '') return 'path is empty';
  if (/[:\x00-\x1f\x7f]/.test(rel)) return 'path has a forbidden character';
  if (/^[\\/]/.test(rel)) return 'path is not relative';
  // Windows drops trailing dots and spaces, so ".. " climbs too.
  if (rel.split(/[\\/]/).some((s) => s === '' || /[. ]$/.test(s) || DEVICE.test(s))) return 'path has a forbidden segment';
  return null;
}

function resolveContained(installRoot, relPath) {
  if (typeof installRoot !== 'string' || !path.isAbsolute(installRoot)) throw new Error('install folder is not an absolute path');
  const reason = unsafeRelative(relPath);
  if (reason) throw new Error(reason);
  const parts = relPath.split(/[\\/]/);
  const target = path.join(installRoot, ...parts);
  const top = canonical(installRoot);
  const real = canonical(target);
  if (real === top || !isSameOrInside(real, top)) throw new Error('path leaves the install folder');
  let current = installRoot;
  let stat = null;
  for (const part of parts) {
    current = path.join(current, part);
    stat = fs.lstatSync(current, { throwIfNoEntry: false }) || null;
    if (!stat) break;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) throw new Error('path goes through a link');
  }
  return { target, stat: current === target ? stat : null };
}

function writeContained(installRoot, relPath, buffer) {
  const { target, stat } = resolveContained(installRoot, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const readOnly = stat && !(stat.mode & 0o200);
  if (readOnly) fs.chmodSync(target, stat.mode | 0o200);
  fs.writeFileSync(target, buffer);
  if (readOnly) fs.chmodSync(target, stat.mode);
}

function invalidEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'entry is not an object';
  const { path: rel, content } = entry;
  const reason = unsafeRelative(rel);
  if (reason) return reason;
  if (rel.length > MAX_PATH) return 'path is too long';
  if (!EXTENSIONS.test(rel)) return 'file type is not allowed';
  if (typeof content !== 'string' || content.includes('\0')) return 'content is not text';
  if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) return 'content is too large';
  return null;
}

function contentFor(installRoot, relPath, content, generatedDir) {
  const buffer = Buffer.from(content, 'utf8');
  if (!generatedDir) return buffer;
  const { target, stat } = resolveContained(installRoot, relPath);
  const real = canonical(target);
  if (!stat || path.dirname(real) !== canonical(generatedDir)) return buffer;
  const name = path.basename(real).toLowerCase();
  const merge = MERGED_INI.has(name) ? mergeIni : name === BROADCASTS ? unionLines : null;
  if (!merge) return buffer;
  return Buffer.from(merge(fs.readFileSync(target, 'latin1'), buffer.toString('latin1')), 'latin1');
}

function applyOverrides(installRoot, overrides, { generatedDir = null, vars = null } = {}) {
  const written = [];
  const skipped = [];
  if (overrides === undefined || overrides === null) return { written, skipped };
  if (!Array.isArray(overrides)) return { written, skipped: [{ path: '', reason: 'overrides is not a list' }] };
  const seen = new Set();
  overrides.forEach((entry, i) => {
    const rel = entry && typeof entry.path === 'string' ? entry.path : '';
    try {
      let reason = i >= MAX_FILES ? 'too many files' : invalidEntry(entry);
      const id = rel.replace(/\\/g, '/').toLowerCase();
      if (!reason && seen.has(id)) reason = 'duplicate path';
      if (reason) return skipped.push({ path: rel, reason });
      seen.add(id);
      writeContained(installRoot, rel, contentFor(installRoot, rel, vars ? expandPlaceholders(entry.content, vars) : entry.content, generatedDir));
      written.push(rel);
    } catch (e) {
      skipped.push({ path: rel, reason: e.message });
    }
  });
  return { written, skipped };
}

module.exports = { MAX_BYTES, DEVICE, parseIni, mergeIni, unionLines, applyOverrides, writeContained, resolveContained, unsafeRelative };
