'use strict';

// "Save As" for chat attachments.
const fs = require('node:fs');
const { logInfo, logError } = require('./functions');
const { APP_PREFIX } = require('./navguard');

const HTTP = /^https?:\/\//i;
const REDIRECTS = [301, 302, 303, 307, 308];
// The server accepts attachments up to 50 MB.
const MAX_ATTACHMENT_BYTES = 60 * 1024 * 1024;

async function fromServer(remote, url) {
  const buf = await remote.getBuffer(url, { timeout_ms: 30_000, maxBytes: MAX_ATTACHMENT_BYTES });
  if (!buf) throw new Error('download failed: ' + url);
  return buf;
}

// url: absolute http(s), or an in-app path. The in-app attachment route answers server-hosted files with a
// redirect, which is followed only to http(s).
async function fetchAttachment({ url, app, remote }) {
  if (HTTP.test(url)) return fromServer(remote, url);
  if (!url.startsWith('/')) throw new Error('Unsupported attachment URL');
  const resp = await app.fetch(new Request(APP_PREFIX + url.slice(1)));
  if (REDIRECTS.includes(resp.status)) {
    const location = resp.headers.get('location') || '';
    if (HTTP.test(location)) return fromServer(remote, location);
  }
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  return Buffer.from(await resp.arrayBuffer());
}

async function saveAttachment({ dialog, window, app, remote, url, filename, title = 'Save Attachment' }) {
  try {
    const { filePath, canceled } = await dialog.showSaveDialog(window, { title, defaultPath: filename });
    if (canceled || !filePath) return;
    fs.writeFileSync(filePath, await fetchAttachment({ url, app, remote }));
    logInfo('Attachment saved: ' + filePath);
  } catch (e) {
    logError('Attachment download failed: ' + e.message);
  }
}

module.exports = { fetchAttachment, saveAttachment };
