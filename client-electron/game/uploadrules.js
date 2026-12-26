'use strict';

const path = require('node:path');
const { canonical, isSameOrInside } = require('../core/pathguard');

const TIMEOUT_MS = 15_000;

// The list is the server admin's (server-node/src/uploadrules.js). Drive roots and Windows are refused whatever it says.
async function fetchRules(account) {
  const r = await account.call('/admin/api/uploadrules', { timeout: TIMEOUT_MS });
  // Only a server too old to have a list counts as an empty one.
  if (r?.status !== 404 && !r?.data?.success) throw new Error('Could not read the upload rules from the server');
  const list = (key) => (Array.isArray(r?.data?.[key]) ? r.data[key].filter((x) => typeof x === 'string') : []);
  return { folders: list('folders'), only: list('only'), files: list('files') };
}

// null when the rule names a variable this machine lacks.
function expand(rule, drive) {
  let missing = false;
  const out = rule.replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? ((missing = true), ''));
  return missing || !out ? null : canonical(out.replace(/^\?:/, drive));
}

function sourceProblem(source, rules) {
  const at = canonical(source);
  const drive = path.parse(at).root.slice(0, 2);
  const hit = (list, test) => list.some((rule) => {
    const dir = expand(rule, drive);
    return dir !== null && test(dir);
  });
  const refused = at === path.parse(at).root
    || hit(['%SystemRoot%', ...rules.folders], (d) => isSameOrInside(at, d))
    || hit(rules.only, (d) => at === d);
  return refused ? `This folder cannot be uploaded: ${source}` : null;
}

const pattern = (name) => new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

// files: [{ path: 'a/b.txt' }]
function fileProblem(files, rules) {
  const patterns = rules.files.map(pattern);
  const bad = files.find((f) => patterns.some((p) => p.test(f.path.split('/').at(-1))));
  return bad ? `This file must not be uploaded: ${bad.path}` : null;
}

module.exports = { fetchRules, sourceProblem, fileProblem };
