'use strict';

// Usage: node scripts/set-version.js [<version>] [--root <dir>]
// Writes <version> (default: the content of VERSION) into every place that carries the version and
// updates VERSION itself.
const fs = require('node:fs');
const path = require('node:path');

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const PACKAGES = ['client-electron', 'server-node'];
const PROJECTS = ['client-cs/FumeClient.csproj', 'server-cs/FumeServer.csproj', 'tools-cs/FumeDepotTools.csproj', 'depth-cs/FumeDepth.csproj'];

function isSemver(v) {
  return typeof v === 'string' && SEMVER.test(v);
}

function replaceOnce(text, re, replacement, what) {
  if (!re.test(text)) throw new Error(`cannot find ${what}`);
  return text.replace(re, replacement);
}

function setPackageJson(text, version) {
  return replaceOnce(text, /^(  "version": ")[^"]*(")/m, `$1${version}$2`, 'package.json version');
}

function setPackageLock(text, version) {
  const top = replaceOnce(text, /^(  "version": ")[^"]*(")/m, `$1${version}$2`, 'lock version');
  return replaceOnce(top, /^(    "": \{\r?\n      "name": "[^"]*",\r?\n      "version": ")[^"]*(")/m, `$1${version}$2`, 'lock root package version');
}

function setCsproj(text, version) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = text;
  const tags = { Version: version, InformationalVersion: version, IncludeSourceRevisionInInformationalVersion: 'false' };
  for (const [tag, value] of Object.entries(tags)) {
    const re = new RegExp(`<${tag}>[^<]*</${tag}>`);
    if (re.test(out)) {
      out = out.replace(re, `<${tag}>${value}</${tag}>`);
    } else {
      out = replaceOnce(out, /^([ \t]*)(<AssemblyName>[^\r\n]*)$/m, `$1$2${eol}$1<${tag}>${value}</${tag}>`, 'AssemblyName');
    }
  }
  return out;
}

function update(file, fn, version) {
  const before = fs.readFileSync(file, 'utf8');
  const after = fn(before, version);
  if (after !== before) fs.writeFileSync(file, after);
  return after !== before;
}

function setVersion(root, version) {
  if (!isSemver(version)) throw new Error(`not a semver 2.0 version: ${version}`);
  const changed = [];
  const run = (rel, fn) => {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) return false;
    if (update(file, fn, version)) changed.push(rel);
    return true;
  };
  for (const dir of PACKAGES) {
    if (!run(`${dir}/package.json`, setPackageJson)) throw new Error(`missing ${dir}/package.json`);
    run(`${dir}/package-lock.json`, setPackageLock);
  }
  for (const rel of PROJECTS) {
    if (!run(rel, setCsproj)) throw new Error(`missing ${rel}`);
  }
  const versionFile = path.join(root, 'VERSION');
  if (!fs.existsSync(versionFile) || fs.readFileSync(versionFile, 'utf8').trim() !== version) {
    fs.writeFileSync(versionFile, `${version}\n`);
    changed.push('VERSION');
  }
  return changed;
}

function main(argv) {
  let root = path.resolve(__dirname, '..');
  let version = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = path.resolve(argv[++i]);
    else if (!version) version = argv[i];
    else throw new Error(`unexpected argument ${argv[i]}`);
  }
  if (!version) version = fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
  const changed = setVersion(root, version);
  console.log(`version ${version}: ${changed.length ? changed.join(', ') : 'nothing to change'}`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { isSemver, setVersion, SEMVER };
