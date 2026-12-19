'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');

const REGISTRATION = ['open', 'approval', 'closed'];
const DISCOVERY_PORT = 47586;
const ATTACHMENT_MAX_TOTAL_MB = 2048;
const SAVE_LIMITS_MB = { save_max_upload_mb: 256, save_max_account_mb: 1024, save_max_total_mb: 20480 };

const validPort = (p) => Number.isInteger(p) && p >= 0 && p <= 65535;

// null only when the file does not exist. The parser's message is left out: it can quote the file's content.
function readConfigFile(file) {
    const fail = (why) => Object.assign(new Error(`${file} ${why}; fix or remove it`), { code: 'CONFIG_INVALID', status: 500 });
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (e) {
        if (e.code === 'ENOENT') return null;
        throw fail(`cannot be read (${e.code})`);
    }
    let cfg;
    try { cfg = JSON.parse(text.replace(/^﻿/, '')); } catch { throw fail('is not valid JSON'); }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw fail('is not a JSON object');
    return cfg;
}

// Must not write config.json: that is left to createApp's loadConfig.
function discoveryPortSetting(dataDir, envValue) {
    if (/^\d+$/.test(envValue || '') && validPort(Number(envValue))) return Number(envValue);
    let stored;
    // A bad file is reported by loadConfig, inside createApp.
    try { stored = readConfigFile(path.join(dataDir, 'config.json'))?.discovery_port; } catch {}
    return validPort(stored) ? stored : DISCOVERY_PORT;
}

// Like discoveryPortSetting: for what is logged before createApp has run.
function logLevelSetting(dataDir) {
    let stored;
    try { stored = readConfigFile(path.join(dataDir, 'config.json'))?.log_level; } catch {}
    return log.LEVELS.includes(stored) ? stored : 'info';
}

// Temp file plus rename, so a crash cannot leave a truncated config.json.
function writeConfigFile(file, cfg) {
    const tmp = file + '.tmp';
    try {
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}

const SETTINGS = {
    registration: (v) => REGISTRATION.includes(v),
    lanChat:      (v) => typeof v === 'boolean',
};

function validSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return false;
    const keys = Object.keys(patch);
    return keys.length > 0 && keys.every((k) => Object.hasOwn(SETTINGS, k) && SETTINGS[k](patch[k]));
}

// Re-reads the file so other keys survive; throws rather than replace a file it cannot parse.
function saveSettings(dataDir, patch) {
    const file = path.join(dataDir, 'config.json');
    const cfg = readConfigFile(file);
    if (!cfg) throw Object.assign(new Error(`${file} is missing; settings not saved`), { status: 500 });
    writeConfigFile(file, { ...cfg, ...patch });
}

function loadConfig(dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'config.json');
    const cfg = readConfigFile(file) || {};
    let dirty = false;
    // The shared admin password is gone (admins are accounts); it is not left lying in the file.
    if (cfg.adminPass !== undefined) { delete cfg.adminPass; dirty = true; }
    if (cfg.registration === undefined) { cfg.registration = 'open'; dirty = true; }
    if (cfg.lanChat === undefined) { cfg.lanChat = true; dirty = true; }
    if (!validPort(cfg.discovery_port)) { cfg.discovery_port = DISCOVERY_PORT; dirty = true; }
    if (cfg.attachment_max_total_mb === undefined) { cfg.attachment_max_total_mb = ATTACHMENT_MAX_TOTAL_MB; dirty = true; }
    if (cfg.log_level === undefined) { cfg.log_level = 'info'; dirty = true; }
    for (const [key, mb] of Object.entries(SAVE_LIMITS_MB)) {
        if (cfg[key] === undefined) { cfg[key] = mb; dirty = true; }
    }
    // Lets clients recognise this server again, whatever address it has.
    if (typeof cfg.server_id !== 'string' || !/^[0-9a-f]{32}$/.test(cfg.server_id)) {
        cfg.server_id = crypto.randomBytes(16).toString('hex');
        dirty = true;
    }
    if (dirty) writeConfigFile(file, cfg);
    let quota = cfg.attachment_max_total_mb;
    if (!Number.isSafeInteger(quota) || quota < 0) {
        log.warn(`config.json: attachment_max_total_mb must be a whole number of megabytes; using ${ATTACHMENT_MAX_TOTAL_MB}`);
        quota = ATTACHMENT_MAX_TOTAL_MB;
    }
    const saveLimits = Object.fromEntries(Object.entries(SAVE_LIMITS_MB).map(([key, mb]) => {
        if (Number.isSafeInteger(cfg[key]) && cfg[key] >= 0) return [key, cfg[key]];
        log.warn(`config.json: ${key} must be a whole number of megabytes; using ${mb}`);
        return [key, mb];
    }));
    let { registration } = cfg;
    if (!REGISTRATION.includes(registration)) {
        log.warn(`config.json: unknown registration value ${JSON.stringify(registration)}; registration is closed`);
        registration = 'closed';
    }
    let logLevel = cfg.log_level;
    if (!log.LEVELS.includes(logLevel)) {
        log.warn(`config.json: log_level must be one of ${log.LEVELS.join(', ')}; using info`);
        logLevel = 'info';
    }
    return {
        log_level: logLevel,
        registration, lanChat: cfg.lanChat === true,
        discovery_port: cfg.discovery_port, server_name: cfg.server_name,
        attachment_max_total_mb: quota, server_id: cfg.server_id,
        ...saveLimits,
    };
}

module.exports = { loadConfig, discoveryPortSetting, logLevelSetting, validSettings, saveSettings };
