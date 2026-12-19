'use strict';

const APP_PREFIX = 'fume://app/';
const DEFAULT_POPUP = { width: 460, height: 560 };

function classifyUrl(url) {
  if (typeof url !== 'string') return 'blocked';
  if (url.startsWith(APP_PREFIX)) return 'app';
  return /^https?:\/\//i.test(url) ? 'external' : 'blocked';
}

function popupSize(features) {
  const pick = (name) => {
    const m = new RegExp(name + '=(\\d+)').exec(features || '');
    return m ? parseInt(m[1], 10) : DEFAULT_POPUP[name];
  };
  return { width: pick('width'), height: pick('height') };
}

// Keeps a webContents inside fume://app/: http(s) opens in the system browser, anything else is dropped.
function guardContents(wc, { openExternal, popupOptions, reuse = () => false }) {
  const navigate = (event, url) => {
    const kind = classifyUrl(url);
    if (kind === 'app') return;
    event.preventDefault();
    if (kind === 'external') openExternal(url);
  };
  wc.on('will-navigate', navigate);
  wc.on('will-redirect', navigate);
  wc.setWindowOpenHandler(({ url, features }) => {
    const kind = classifyUrl(url);
    // outlivesOpener: a chat opened from the friends window stays when that window is closed.
    if (kind === 'app') return reuse(url) ? { action: 'deny' } : { action: 'allow', outlivesOpener: true, overrideBrowserWindowOptions: popupOptions(popupSize(features), url) };
    if (kind === 'external') openExternal(url);
    return { action: 'deny' };
  });
}

module.exports = { APP_PREFIX, classifyUrl, guardContents };
