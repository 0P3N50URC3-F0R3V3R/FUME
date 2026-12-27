'use strict';

// Port of www/includes/gbe_manager.php (write_gbe_settings, launch_game, copy_dir_recursive,
// write_gbe_avatar) plus detect_pe_machine from includes/functions.php. Output is byte-compared against
// goldens captured from the PHP original before it was retired (test/golden/gbe/).

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { settingGet } = require('./db');
const { logInfo, logWarn, logError, safeFilename, phpEmpty, phpInt, phpString } = require('./functions');
const { canonical, isSameOrInside } = require('./pathguard');
const { gameOverrides } = require('./gameoverrides');

const trimSlashes = (s) => s.replace(/^[\\/]+|[\\/]+$/g, '');
const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};
const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

// 'x64' | 'x86' | 'unknown' from the PE header (e_lfanew at 0x3C, 'PE\0\0', machine word).
function detectPeMachine(exePath) {
  if (!isFile(exePath)) return 'unknown';
  let fd;
  try {
    fd = fs.openSync(exePath, 'r');
    const buf = Buffer.alloc(6);
    if (fs.readSync(fd, buf, 0, 4, 0x3c) < 4) return 'unknown';
    const peOffset = buf.readUInt32LE(0);
    if (fs.readSync(fd, buf, 0, 6, peOffset) < 6) return 'unknown';
    if (buf.toString('latin1', 0, 4) !== 'PE\0\0') return 'unknown';
    const machine = buf.readUInt16LE(4);
    return machine === 0x8664 ? 'x64' : machine === 0x014c ? 'x86' : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const item of fs.readdirSync(src)) {
    const s = path.join(src, item);
    const d = path.join(dst, item);
    if (isDir(s)) copyDirRecursive(s, d);
    else {
      try {
        fs.copyFileSync(s, d);
      } catch {}
    }
  }
}

// The original Goldberg reads .txt files only; gbe_fork knows configs.*.ini and no force_account_name.txt.
function isLegacyGbe(dll) {
  try {
    const bytes = fs.readFileSync(dll);
    return bytes.includes('force_account_name.txt') && !bytes.includes('configs.user.ini');
  } catch {
    return false;
  }
}

// True when the game ships the original Goldberg. One that an earlier launch overwrote is put back.
function keepLegacyGbe(dir) {
  let found = false;
  for (const name of ['steam_api.dll', 'steam_api64.dll']) {
    const dll = path.join(dir, name);
    if (isLegacyGbe(dll + '.original')) {
      try {
        fs.copyFileSync(dll + '.original', dll);
        found = true;
      } catch {
        logWarn('Failed to restore ' + dll);
      }
    } else if (isLegacyGbe(dll)) found = true;
  }
  return found;
}

// write_gbe_settings(). game: games row with exe_path set to the resolved exe; user: users row.
// opts: { show_console, manifest }. convertAvatar(src, dst) -> boolean converts to a 184x184 JPEG (PHP used GD);
// without it, or when it fails, the image is copied as is (PHP's own no-GD fallback). now() -> unix seconds.
// onTarget(dir, { legacy }) is told the game folder the settings were copied to.
function writeGbeSettings({
  game, user, vpnIps = '', opts = {}, db, dataDir, gbeDir, convertAvatar = null, now = () => Math.floor(Date.now() / 1000), onTarget = null,
}) {
  const appid = phpString(game.appid ?? '0');
  const base = path.join(dataDir, 'games', safeFilename(appid), 'steam_settings');
  try {
    fs.mkdirSync(base, { recursive: true });
  } catch {
    throw new Error('Failed to create steam_settings dir: ' + base);
  }

  const persona = phpString(user.gbe_name || (phpEmpty(user.persona_name) ? (user.username ?? 'Player') : user.persona_name));
  const steamId = phpString(user.steam_id ?? '0');

  const own = gameOverrides(db, appid);
  const get = (k, def) => own[k] ?? settingGet(db, k, def);
  const gb = (k, def = '0') => get(k, def) === '1';
  const disableOverlay = gb('gbe_disable_overlay');
  const port = get('gbe_listen_port', '47584');
  const gbePort = phpInt(phpEmpty(port) ? 47584 : port);
  const language = get('language', 'english');
  const gbeOffline = gb('gbe_offline');
  const gbeDisableNetworking = gb('gbe_disable_networking');
  const gbeLobbyDisable = gb('gbe_disable_lobby_creation');
  const gbeDisableLanOnly = gb('gbe_disable_lan_only');
  const gbeAvatar = gb('gbe_enable_account_avatar', '1');
  const gbeVoice = gb('gbe_enable_voice_chat');
  const gbePlaytime = gb('gbe_record_playtime', '1');
  const gbeNewTicket = gb('gbe_new_app_ticket', '1');
  const gbeGcToken = gb('gbe_gc_token', '1');
  const hd = get('gbe_overlay_hook_delay', '3');
  const overlayHookDelay = Math.max(0, phpInt(phpEmpty(hd) ? 3 : hd));
  const overlayAchievNotif = gb('gbe_overlay_achievement_notif', '1');
  const overlayFriendNotif = gb('gbe_overlay_friend_notif', '1');

  // gbe_fork takes the player's identity from this file only. Without it the game runs under the emulator's
  // own random id, and FUME hears the game as a stranger on the LAN (own chat coming back, no user name).
  const oneLine = (v) => v.replace(/[\r\n]+/g, ' ');
  fs.writeFileSync(
    path.join(base, 'configs.user.ini'),
    `[user::general]\naccount_name=${oneLine(persona)}\n` +
      (/^[1-9]\d{0,19}$/.test(steamId) ? `account_steamid=${steamId}\n` : '') +
      `language=${oneLine(language)}\n`
  );
  fs.writeFileSync(path.join(base, 'account_name.txt'), persona);
  fs.writeFileSync(path.join(base, 'user_steam_id.txt'), steamId);
  fs.writeFileSync(path.join(base, 'steam_appid.txt'), /^\d+$/.test(appid) ? appid : (/(\d+)$/.exec(appid)?.[1] ?? appid));
  fs.writeFileSync(path.join(base, 'language.txt'), language);

  let ips = String(vpnIps)
    .split(/[ \t\n\v\f\r,;]+/)
    .map((s) => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, ''))
    .filter((s) => s !== '');
  try {
    const lanIps = db
      .prepare("SELECT DISTINCT ip_address FROM lan_players WHERE last_seen > ? AND ip_address != ''")
      .all(now() - 300)
      .map((r) => String(r.ip_address));
    ips = [...new Set([...ips, ...lanIps])];
  } catch {}
  fs.writeFileSync(path.join(base, 'custom_broadcasts.txt'), ips.filter((s) => s !== '' && s !== '0').join('\n'));

  const manifest = opts.manifest;
  if (manifest && typeof manifest === 'object' && !phpEmpty(manifest.steam_interfaces)) {
    fs.writeFileSync(path.join(base, 'steam_interfaces.txt'), phpString(manifest.steam_interfaces));
  }

  const b2i = (v) => (v ? '1' : '0');
  const mainIni =
    '[main::general]\n' +
    `enable_account_avatar=${b2i(gbeAvatar)}\n` +
    `new_app_ticket=${b2i(gbeNewTicket)}\n` +
    `gc_token=${b2i(gbeGcToken)}\n` +
    `enable_voice_chat=${b2i(gbeVoice)}\n` +
    `show_console=${b2i(!phpEmpty(opts.show_console))}\n` +
    'crash_printer_location=crashes.txt\n\n' +
    '[main::connectivity]\n' +
    `listen_port=${gbePort}\n` +
    `disable_lan_only=${b2i(gbeDisableLanOnly)}\n` +
    `offline=${b2i(gbeOffline)}\n` +
    `disable_networking=${b2i(gbeDisableNetworking)}\n` +
    `disable_lobby_creation=${b2i(gbeLobbyDisable)}\n\n` +
    '[main::stats]\n' +
    `record_playtime=${b2i(gbePlaytime)}\n`;
  fs.writeFileSync(path.join(base, 'configs.main.ini'), mainIni);

  const tmplDir = path.join(gbeDir, 'steam_settings_template');
  const overlayTmpl = path.join(tmplDir, 'configs.overlay.ini');
  if (isFile(overlayTmpl)) {
    let ini = fs.readFileSync(overlayTmpl, 'latin1');
    ini = ini.replace(/^enable_experimental_overlay=\d/gm, () => 'enable_experimental_overlay=' + (disableOverlay ? '0' : '1'));
    ini = ini.replace(/^hook_delay_sec=\d+/gm, () => 'hook_delay_sec=' + overlayHookDelay);
    ini = ini.replace(/^disable_achievement_notification=\d/gm, () => 'disable_achievement_notification=' + (overlayAchievNotif ? '0' : '1'));
    ini = ini.replace(/^disable_friend_notification=\d/gm, () => 'disable_friend_notification=' + (overlayFriendNotif ? '0' : '1'));
    fs.writeFileSync(path.join(base, 'configs.overlay.ini'), ini, 'latin1');
  }

  for (const sub of ['fonts', 'sounds', 'controller']) {
    const src = path.join(tmplDir, sub);
    const dst = path.join(base, sub);
    if (isDir(src) && !isDir(dst)) copyDirRecursive(src, dst);
  }

  const avatarDst = path.join(base, 'account_avatar.jpg');
  const avatarSrc = phpString(user.avatar_path ?? '');
  if (avatarSrc !== '' && isFile(avatarSrc)) {
    let done = false;
    if (convertAvatar) {
      try {
        done = convertAvatar(avatarSrc, avatarDst) === true;
      } catch {}
    }
    if (!done) {
      try {
        fs.copyFileSync(avatarSrc, avatarDst);
      } catch {}
    }
  } else {
    const def = path.join(tmplDir, 'account_avatar.jpg');
    if (isFile(def)) {
      try {
        fs.copyFileSync(def, avatarDst);
      } catch {}
    }
  }

  const installPath = phpString(game.install_path ?? '').replace(/[\\/]+$/, '');
  const gbeRelPath = trimSlashes(phpString(game.gbe_settings_path ?? ''));
  const exePath = phpString(game.exe_path ?? '');

  let gbeTargetDir = '';
  if (gbeRelPath !== '' && installPath !== '') {
    gbeTargetDir = installPath + path.sep + gbeRelPath;
    // A server-supplied relative path must not steer the dll/settings copy out of the install dir.
    if (!isSameOrInside(canonical(gbeTargetDir), canonical(installPath))) {
      logWarn(`GBE settings path escapes the install dir, skipping DLL copy for appid=${appid}: ${gbeRelPath}`);
      gbeTargetDir = '';
    }
  } else if (exePath !== '' && isFile(exePath)) {
    gbeTargetDir = path.dirname(exePath);
  }

  let archExe = exePath;
  if (gbeRelPath !== '' && installPath !== '' && gbeTargetDir !== '') {
    try {
      const candidates = fs
        .readdirSync(gbeTargetDir)
        .filter((f) => /\.exe$/i.test(f) && isFile(path.join(gbeTargetDir, f)))
        .sort();
      if (candidates.length) archExe = path.join(gbeTargetDir, candidates[0]);
    } catch {}
  }

  if (gbeTargetDir !== '' && isDir(gbeTargetDir)) {
    const arch = archExe !== '' && isFile(archExe) ? detectPeMachine(archExe) : 'x64';
    const src = arch === 'x86' ? path.join(gbeDir, 'win32', 'steam_api.dll') : path.join(gbeDir, 'win64', 'steam_api64.dll');
    const dstName = arch === 'x86' ? 'steam_api.dll' : 'steam_api64.dll';

    const legacy = keepLegacyGbe(gbeTargetDir);
    if (legacy) {
      logInfo(`Old Goldberg in ${gbeTargetDir}, keeping the game's own dll`);
    } else if (isFile(src)) {
      const dst = path.join(gbeTargetDir, dstName);
      if (isFile(dst) && !isFile(dst + '.original')) {
        try {
          fs.copyFileSync(dst, dst + '.original');
        } catch {}
      }
      try {
        fs.copyFileSync(src, dst);
        logInfo(`Copied GBE ${dstName} to ${gbeTargetDir}`);
      } catch {
        logWarn('Failed to copy GBE dll to ' + dst);
      }
    } else {
      logWarn('GBE source dll missing: ' + src);
    }

    copyDirRecursive(base, path.join(gbeTargetDir, 'steam_settings'));
    const own = path.join(gbeTargetDir, 'steam_settings', 'settings');
    if (legacy && isDir(own)) {
      fs.writeFileSync(path.join(own, 'language.txt'), language);
      fs.writeFileSync(path.join(own, 'listen_port.txt'), String(gbePort));
    }
    if (onTarget) onTarget(gbeTargetDir, { legacy });
  } else {
    logWarn('GBE target dir not found or empty — skipping DLL copy for appid=' + appid);
  }

  return base;
}

// PHP split the command line on whitespace; here a double-quoted run also groups ("a b" -> one argument),
// which PHP mangled. Everything else is identical for lines without quotes.
function parseArgs(line) {
  const out = [];
  let cur = '';
  let inTok = false;
  let quoted = false;
  for (const ch of String(line ?? '')) {
    if (ch === '"') {
      quoted = !quoted;
      inTok = true;
    } else if (!quoted && /[ \t\n\v\f\r]/.test(ch)) {
      if (inTok) out.push(cur);
      cur = '';
      inTok = false;
    } else {
      cur += ch;
      inTok = true;
    }
  }
  if (inTok) out.push(cur);
  return out;
}

// ShellExecute path (PHP's `cmd /c start` went through it): UAC prompt for exes that need elevation, and
// .bat/.cmd targets run through cmd. The script is a constant; exe, working dir and argument line travel
// only in the environment, so nothing manifest- or user-controlled is ever parsed as PowerShell syntax.
// ProcessStartInfo, not Start-Process: the latter reads [ ] and backticks in paths as a wildcard pattern
// and could start a different file than the one containment approved.
const SHELL_EXECUTE_SCRIPT =
  '$i = New-Object System.Diagnostics.ProcessStartInfo; $i.FileName = $env:FUME_EXE; ' +
  '$i.WorkingDirectory = $env:FUME_CWD; $i.UseShellExecute = $true; ' +
  'if ($env:FUME_ARGS) { $i.Arguments = $env:FUME_ARGS }; ' +
  '[System.Diagnostics.Process]::Start($i) | ForEach-Object { $_.Id }';

function shellExecute({ exe, args, cwd = path.dirname(exe), execFileFn = execFile }) {
  return new Promise((resolve, reject) => {
    try {
      execFileFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', SHELL_EXECUTE_SCRIPT],
        {
          env: { ...process.env, FUME_EXE: exe, FUME_CWD: cwd, FUME_ARGS: args },
          windowsHide: true,
          timeout: 180000, // the UAC prompt blocks until answered
        },
        (err, stdout) => {
          if (err) return reject(err);
          const lines = String(stdout).split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d+$/.test(l));
          const pid = lines.length ? Number(lines[lines.length - 1]) : 0;
          if (!pid) return reject(new Error('ShellExecute returned no pid'));
          resolve({ child: null, pid });
        }
      );
    } catch (e) {
      reject(e);
    }
  });
}

// Scripts and data files Windows does not run by itself: what ShellExecute gets instead. Null for anything else.
// .sh has no built-in interpreter, so it goes to whatever the player's PC associates with it.
function interpreter(file, args = '') {
  const system32 = (...p) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...p);
  switch (path.extname(file).toLowerCase()) {
    case '.ps1':
      return { file: system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), args: `-NoProfile -ExecutionPolicy Bypass -File "${file}" ${args}`.trimEnd() };
    case '.reg':
      return { file: system32('reg.exe'), args: `import "${file}" ${args}`.trimEnd() };
    case '.crt':
      return { file: system32('certutil.exe'), args: `-user -addstore Root "${file}"` };
    case '.sh':
      return { file, args };
    default:
      return null;
  }
}

// CreateProcess refusals that ShellExecute can resolve: elevation required (740, mapped to EACCES by libuv)
// and .bat/.cmd rejected by Node without a shell (EINVAL).
const needsShellExecute = (e) =>
  !!e && (e.code === 'EACCES' || e.code === 'EINVAL' || e.errno === 740 || e.errno === -740);

// launch_game(): spawn detached in the exe's directory, no shell. Resolves { child, pid } once started
// (child is null on the ShellExecute path: only the pid is known, tracked by polling). Rejects when it
// cannot be started. spawnFn(exe, args, options) and execFileFn are injectable for tests.
// Elevated processes are invisible to the CIM wrapper scan of a non-elevated FUME (ExecutablePath is
// unreadable), so wrapper-following does not work for them; pid polling still does (EPERM counts as alive).
async function launchGame({ exe, args = '', spawnFn = spawn, execFileFn = execFile }) {
  if (exe === '' || !isFile(exe)) {
    logError('launch_game: exe not found: ' + exe);
    throw new Error('exe not found');
  }
  const viaShell = async (why, run = { file: exe, args }) => {
    logInfo(`launch_game: using ShellExecute for ${exe} (${why})`);
    try {
      return await shellExecute({ exe: run.file, args: run.args, cwd: path.dirname(exe), execFileFn });
    } catch (e) {
      logError('launch_game: ShellExecute failed for ' + exe + ': ' + e.message);
      throw e;
    }
  };
  if (/\.(bat|cmd)$/i.test(exe)) return viaShell('batch file');
  const script = interpreter(exe, args);
  if (script) return viaShell('script', script);

  let child;
  try {
    child = await new Promise((resolve, reject) => {
      let c;
      try {
        c = spawnFn(exe, parseArgs(args), { cwd: path.dirname(exe), detached: true, stdio: 'ignore', windowsHide: false });
      } catch (e) {
        reject(e);
        return;
      }
      c.once('error', reject);
      c.once('spawn', () => {
        c.removeListener('error', reject);
        c.on('error', () => {});
        if (typeof c.unref === 'function') c.unref();
        resolve(c);
      });
    });
  } catch (e) {
    if (needsShellExecute(e)) return viaShell(e.code || e.message);
    logError('launch_game: spawn failed for ' + exe + ': ' + e.message);
    throw e;
  }
  return { child, pid: child.pid };
}

module.exports = { writeGbeSettings, launchGame, SHELL_EXECUTE_SCRIPT, interpreter, detectPeMachine, parseArgs, copyDirRecursive };
