'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./paths');

function pad(n) {
  return String(n).padStart(2, '0');
}

function fumeLog(level, msg) {
  const d = new Date();
  const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.appendFileSync(path.join(dataDir(), 'fume.log'), `[${ts}] ${level}: ${msg}\n`);
  } catch {}
}

const logInfo = (msg) => fumeLog('INFO', msg);
const logWarn = (msg) => fumeLog('WARN', msg);
const logError = (msg) => fumeLog('ERROR', msg);
const logDebug = (msg) => fumeLog('DEBUG', msg);

function safeFilename(name) {
  return String(name).replace(/[^A-Za-z0-9_\-.]/g, '_');
}

// PHP trim() default character set.
const phpTrim = (s) => String(s).replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');

// (string) cast
function phpString(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v === true) return '1';
  if (typeof v === 'object') return 'Array';
  return String(v);
}

// (int) cast
function phpInt(v) {
  if (v === null || v === undefined || v === false) return 0;
  if (v === true) return 1;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === 'string') {
    const m = /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(v);
    return m ? Math.trunc(Number(m[0])) || 0 : 0;
  }
  return Array.isArray(v) && v.length ? 1 : 0;
}

// empty()
function phpEmpty(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '' || v === '0') return true;
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

function phpUrlencode(s) {
  return encodeURIComponent(String(s))
    .replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

function formatBytes(bytes, precision = 2) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  bytes = Math.max(bytes, 0);
  let pow = bytes > 0 ? Math.floor(Math.log(bytes) / Math.log(1024)) : 0;
  pow = Math.min(pow, units.length - 1);
  const f = 10 ** precision;
  return `${Math.round((bytes / 1024 ** pow) * f) / f} ${units[pow]}`;
}

function formatMinutes(minutes) {
  if (minutes < 60) return `${minutes}m`;
  return `${Math.trunc(minutes / 60)}h ${minutes % 60}m`;
}

// date('Y-m-d') / date('Y-m-d H:i') in the machine's local timezone (PHP used php.ini's
// date.timezone; the Node app follows the OS clock instead).
function formatDate(ts, withTime = false) {
  const d = new Date(Number(ts) * 1000);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return withTime ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` : day;
}

// json_encode() of a string with PHP's default flags (escapes '/' and non-ASCII).
function phpJsonString(s) {
  return JSON.stringify(String(s))
    .replace(/\//g, '\\/')
    .replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Server-supplied appids end up in file names, URLs and the DB.
const isAppId = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

const SCREENSHOTS = [1, 2, 3, 4, 5, 6].map((i) => 'screenshot' + i);
const VIDEOS = ['trailer', 'trailer2', 'trailer3', 'trailer4', 'trailer5'];

// depot_list entries with an unusable appid are dropped before they are cached or shown.
const validDepots = (list) => (Array.isArray(list) ? list.filter((g) => isObject(g) && isAppId(g.appid)) : []);

// Port of json_input() + $_FILES: JSON object body, else form fields
// (urlencoded or multipart text parts). Multipart file parts land in `files`.
async function parseBody(req) {
  const ct = req.headers.get('content-type') || '';
  const fields = {};
  const files = {};
  if (/multipart\/form-data/i.test(ct)) {
    let fd;
    try {
      fd = await req.formData();
    } catch {
      return { fields, files };
    }
    for (const [k, v] of fd.entries()) {
      if (typeof v === 'string') fields[k] = v;
      else files[k] = v;
    }
    return { fields, files };
  }
  let raw = '';
  try {
    raw = await req.text();
  } catch {}
  if (raw === '') return { fields, files };
  try {
    const decoded = JSON.parse(raw);
    if (isObject(decoded)) return { fields: decoded, files };
  } catch {}
  if (/application\/x-www-form-urlencoded/i.test(ct)) {
    return { fields: Object.fromEntries(new URLSearchParams(raw)), files };
  }
  return { fields, files };
}

async function jsonInput(req) {
  return (await parseBody(req)).fields;
}

const displayName = (user) => phpTrim(phpString(user.persona_name)) || phpString(user.username) || 'Player';

// The server's words when it refuses a request for maintenance, a missing drive or want of a sign-in; '' for any other answer.
async function refusalMessage(res) {
  if (res.status !== 503 && res.status !== 401) return '';
  try {
    const body = await res.json();
    return res.status === 401 || body?.maintenance || body?.unavailable ? String(body.error) : '';
  } catch {
    return '';
  }
}

module.exports = {
  refusalMessage,
  displayName,
  isAppId,
  validDepots, SCREENSHOTS, VIDEOS,
  dataDir, logInfo, logWarn, logError, logDebug, safeFilename, jsonInput, parseBody,
  phpTrim, phpString, phpInt, phpEmpty, phpUrlencode, formatBytes, formatMinutes, isObject,
  formatDate, phpJsonString,
};
