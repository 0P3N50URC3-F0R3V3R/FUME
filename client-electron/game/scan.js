'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
// Electron's fs shows an .asar file as a folder, and games ship them.
const gameFs = require('original-fs');
const { listEntries, extractFiles } = require('./archive');
const { listFolder } = require('./chunks');
const { removeTree } = require('../core/saferemove');
const { MAX_BYTES, DEVICE, parseIni, encodingOf } = require('./overrides');

const MAX_CONFIGS = 200;
const SETTINGS = new Set(['steam_settings', 'nepice_settings']);
const PROGRAM = /\.(exe|bat|cmd|reg|crt|sh|ps1)$/i;
const CONFIG = /\.(ini|bat|cmd)$/i;
const SETTINGS_CONFIG = /\.(json|txt|cfg)$/i;
const EXAMPLE = /example/i;
const FORBIDDEN = /[<>:"|?*\x00-\x1f]|[. ]$/;

const depth = (p) => (p === '.' ? 0 : p.split('/').length);
const shallowFirst = (a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);
const folderOf = (parts) => parts.join('/') || '.';
const inFolder = (folder, rel) => (folder === '.' ? rel : `${folder}/${rel}`);

// Names Windows cannot create as written, and list lines UnRAR would expand as %VAR%.
const unreadable = (p) => /^%[^%]+%/.test(p) || p.split('/').some((s) => FORBIDDEN.test(s) || DEVICE.test(s));

function candidates(entries, folderName, dll) {
  const parents = new Set();
  const dllFolders = new Set();
  for (const { path: p, dir } of entries) {
    const parts = p.split('/');
    const at = parts.findIndex((s, i) => s.toLowerCase() === folderName && (dir || i < parts.length - 1));
    if (at >= 0 && !EXAMPLE.test(p)) parents.add(folderOf(parts.slice(0, at)));
    if (!dir && dll.test(parts[parts.length - 1])) dllFolders.add(folderOf(parts.slice(0, -1)));
  }
  return [...(parents.size ? parents : dllFolders)].sort(shallowFirst);
}

function suggestion(p) {
  const parts = p.toLowerCase().split('/');
  const name = parts.pop();
  if (parts.includes('_commonredist') || /^(vcredist|vc_redist|dxsetup)/.test(name)) return 'install';
  if (/^(unins|generate_interfaces|lobby_connect)/.test(name)) return 'ignore';
  return null;
}

function classify(entries) {
  let hidden = 0;
  const exes = [];
  const configPaths = [];
  let launch = null;
  for (const { path: p, size, dir } of entries) {
    if (dir) continue;
    const inSettings = p.toLowerCase().split('/').slice(0, -1).some((s) => SETTINGS.has(s));
    const program = PROGRAM.test(p);
    const config = CONFIG.test(p) || (inSettings && SETTINGS_CONFIG.test(p));
    if (program) {
      const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
      const kind = ext === 'cmd' ? 'bat' : ext;
      // Registry files, certificates and scripts run only when the admin picks them.
      const suggest = kind === 'exe' || kind === 'bat' ? suggestion(p) : null;
      const exe = { path: p, size, kind, suggest: suggest || 'ignore' };
      exes.push(exe);
      if (kind === 'exe' && !suggest && (!launch || size > launch.size)) launch = exe;
    }
    if (config && (program || !EXAMPLE.test(p))) configPaths.push(p);
    else if (!program && (config || inSettings)) hidden++;
  }
  if (launch) launch.suggest = 'launch';
  return {
    exes: exes.sort((a, b) => shallowFirst(a.path, b.path)),
    configPaths: configPaths.sort(shallowFirst),
    hidden,
    gbe: { candidates: candidates(entries, 'steam_settings', /^steam_api(64)?\.dll$/i) },
    nemir: { candidates: candidates(entries, 'nepice_settings', /^eossdk-.*\.dll$/i) },
  };
}

const notRead = (reason) => ({ content: null, reason });

function readText(file) {
  const stat = gameFs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return notRead('Could not be read');
  if (stat.size > MAX_BYTES) return notRead('Larger than 256 KB');
  const bytes = gameFs.readFileSync(file);
  const encoding = encodingOf(bytes);
  const content = encoding && bytes.toString(encoding);
  if (content === null || (encoding === 'utf16le' && (bytes.length % 2 || /[\0\p{Surrogate}]/u.test(content)))) return notRead('Not UTF-8 text');
  return { content, reason: null };
}

function connectivity(text) {
  const section = text === null ? undefined : parseIni(text).get('main::connectivity');
  const value = (key) => {
    const line = section && section.keys.get(key);
    return line ? line.slice(line.indexOf('=') + 1).trim() : '';
  };
  const port = value('listen_port');
  const offline = value('offline');
  return {
    listen_port: /^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536 ? Number(port) : null,
    offline: offline === '1' ? true : offline === '0' ? false : null,
  };
}

// What a scan reads of a game's entries, and what it reports once read(entry) can be answered.
function plan(entries) {
  const { exes, configPaths, hidden, gbe, nemir } = classify(entries);
  const files = new Map(entries.filter((e) => !e.dir).map((e) => [e.path.toLowerCase(), e]));
  const gbeFile = (name) => (gbe.candidates.length ? files.get(inFolder(gbe.candidates[0], `steam_settings/${name}`).toLowerCase()) : undefined);
  const mainIni = gbeFile('configs.main.ini');
  // The emulator's own file first, then any other one, the shallowest first.
  const appidFiles = [...new Set([
    gbeFile('steam_appid.txt'),
    ...entries.filter((e) => !e.dir && /(^|\/)steam_appid\.txt$/i.test(e.path) && !EXAMPLE.test(e.path))
      .sort((a, b) => shallowFirst(a.path, b.path)),
  ])].filter(Boolean).slice(0, 20);
  const portFile = gbeFile('settings/listen_port.txt');
  const offlineFile = gbeFile('offline.txt');

  const gogEntry = entries.find((e) => !e.dir && /(^|\/)goggame-\d+\.(info|hashdb)$/i.test(e.path));
  const gogId = gogEntry ? /goggame-(\d+)\./i.exec(gogEntry.path)[1] : null;
  const configs = configPaths.map((p) => files.get(p.toLowerCase()));
  const wanted = [...configs.slice(0, MAX_CONFIGS), mainIni, ...appidFiles, portFile].filter((e) => e && e.size <= MAX_BYTES);

  const report = (name, readEntry) => {
    const read = (e) => (e ? readEntry(e) : notRead(null));
    const appid = appidFiles.map((e) => (read(e).content || '').replace(/^\uFEFF/, '').trim())
      .find((id) => /^\d+$/.test(id) && id !== '1337' && id !== '0');
    const net = connectivity(read(mainIni).content);
    const oldPort = Number((read(portFile).content || '').trim());
    if (net.listen_port === null && Number.isInteger(oldPort) && oldPort > 0 && oldPort < 65536) net.listen_port = oldPort;
    if (net.offline === null && offlineFile) net.offline = true;
    return {
      name: name.replace(/[._]/g, ' ').trim(),
      appid: appid ?? null,
      ...(gogId ? { gog_id: gogId } : {}),
      exes,
      configs: configs.map((e, i) => ({
        path: e.path,
        size: e.size,
        ...(i < MAX_CONFIGS ? read(e) : notRead('Too many files')),
      })),
      hidden,
      gbe: { candidates: gbe.candidates, ...net },
      nemir,
    };
  };
  return { wanted, report };
}

async function scanArchive({ archive, unrarPath, tmpDir, signal, onProgress = () => {}, spawnFn }) {
  onProgress({ stage: 'listing' });
  const { wanted, report } = plan(await listEntries(unrarPath, archive, { spawnFn, signal }));
  const extracted = new Set(wanted.filter((e) => !unreadable(e.path)).map((e) => e.path));

  fs.mkdirSync(tmpDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(tmpDir, 'scan-'));
  try {
    onProgress({ stage: 'reading' });
    const out = path.join(work, 'out');
    await extractFiles(unrarPath, archive, [...extracted], out, { spawnFn, signal });
    return report(path.basename(archive, path.extname(archive)), (e) => {
      if (unreadable(e.path)) return notRead('Could not be read');
      if (!extracted.has(e.path)) return notRead('Larger than 256 KB');
      return readText(path.join(out, ...e.path.split('/')));
    });
  } finally {
    try {
      removeTree(work);
    } catch {}
  }
}

async function scanFolder({ folder, signal, onProgress = () => {}, ignore }) {
  onProgress({ stage: 'listing' });
  const { files, dirs } = await listFolder(folder, { signal, ignore, onProgress: (count) => onProgress({ stage: 'listing', count }) });
  const { report } = plan([
    ...files.map((f) => ({ path: f.path, size: f.size, dir: false })),
    ...dirs.map((d) => ({ path: d, size: 0, dir: true })),
  ]);
  onProgress({ stage: 'reading' });
  await nextTurn(undefined, { signal });
  return report(path.basename(path.resolve(folder)), (e) => {
    if (e.size > MAX_BYTES) return notRead('Larger than 256 KB');
    try {
      return readText(path.join(folder, e.path));
    } catch {
      return notRead('Could not be read');
    }
  });
}

module.exports = { classify, scanArchive, scanFolder };
