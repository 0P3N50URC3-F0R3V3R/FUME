'use strict';

function parseJsonArray(s) {
    try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

const MAX_ENTRIES = 50;
// Keep in step with SAVE_TOKENS in client-electron/game/saves.js.
const SAVE_PREFIXES = ['{install}', '%userprofile%', '%appdata%', '%localappdata%', '%documents%', '%savedgames%'];

function installStepError(step) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return 'must be an object';
    const { exe, args, optional, elevate, when } = step;
    if (typeof exe !== 'string' || !exe.trim()) return '"exe" must be a non-empty string';
    // ':' also covers drive-letter paths; a leading slash covers UNC.
    if (/^[\\/]/.test(exe) || exe.includes(':') || exe.split(/[\\/]/).some(s => /^\.\.[ .]*$/.test(s)))
        return '"exe" must be a path relative to the install folder, without ".."';
    if (args !== undefined && typeof args !== 'string') return '"args" must be a string';
    // cmd.exe parses these in a batch file's argument line. Windows drops trailing dots and spaces from names.
    if (/\.(bat|cmd)$/i.test(exe.trim().replace(/[ .]+$/, '')) && /[&|<>^%\r\n]/.test(args || ''))
        return '"args" of a .bat/.cmd step must not contain & | < > ^ % or line breaks';
    if (optional !== undefined && typeof optional !== 'boolean') return '"optional" must be true or false';
    if (elevate !== undefined && typeof elevate !== 'boolean') return '"elevate" must be true or false';
    if (when !== undefined && when !== 'after_extract') return '"when" must be "after_extract" or absent';
    return null;
}

function savePathError(p) {
    if (typeof p !== 'string' || !p) return 'must be a non-empty string';
    const prefix = SAVE_PREFIXES.find(x => p.toLowerCase().startsWith(x));
    if (!prefix) return 'must start with {install}, %USERPROFILE%, %APPDATA%, %LOCALAPPDATA%, %DOCUMENTS% or %SAVEDGAMES%';
    // The client refuses the same: no separator, or nothing below the token.
    if (!/^[\\/][^\\/]/.test(p.slice(prefix.length)))
        return 'needs \\ or / right after the token, then a file or folder name, e.g. "{install}/saves" or "%APPDATA%\\Game"';
    return null;
}

function launchCommandError(cmd) {
    if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) return 'must be an object';
    for (const key of ['exe_name', 'exe_path', 'command_line']) {
        if (cmd[key] !== undefined && typeof cmd[key] !== 'string') return `"${key}" must be a string`;
    }
    // 0/1: the form PHP-era data may use.
    if (![undefined, true, false, 0, 1].includes(cmd.primary)) return '"primary" must be true or false';
    return null;
}

const JSON_FIELDS = { launch_commands_json: launchCommandError, install_steps_json: installStepError, save_paths_json: savePathError };

// Returns {value} to store, or {error}. Fields without a validator pass through unchanged.
function normalizeJsonField(field, raw) {
    if (!Object.hasOwn(JSON_FIELDS, field)) return { value: raw };
    const bad = msg => ({ error: `${field}: ${msg}` });
    if (typeof raw !== 'string') return bad('must be a JSON string');
    if (!raw.trim()) return { value: '[]' };
    let list;
    try { list = JSON.parse(raw); } catch (e) { return bad(`invalid JSON (${e.message})`); }
    if (!Array.isArray(list)) return bad('must be a JSON array');
    if (list.length > MAX_ENTRIES) return bad(`at most ${MAX_ENTRIES} entries`);
    for (const [i, item] of list.entries()) {
        const error = JSON_FIELDS[field](item);
        if (error) return bad(`entry #${i + 1} ${error}`);
    }
    return { value: raw };
}

function buildManifest(d, images, files) {
    return {
        success:           true,
        appid:             d.appid,
        name:              d.name,
        version:           d.version,
        size:              d.file_size,
        sha256:            d.sha256 || null,
        build:             d.build_id || null,
        install_size:      d.install_size,
        launch_commands:   parseJsonArray(d.launch_commands_json),
        install_steps:     parseJsonArray(d.install_steps_json),
        save_paths:        parseJsonArray(d.save_paths_json),
        gbe_settings_path: d.gbe_settings_path,
        gbe_listen_port:   d.gbe_listen_port,
        gbe_offline:       d.gbe_offline === 1,
        nemir_settings_path: d.nemir_settings_path,
        file_overrides:    files,
        images,
    };
}

module.exports = { buildManifest, parseJsonArray, normalizeJsonField, SAVE_PREFIXES };
