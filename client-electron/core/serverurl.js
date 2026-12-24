'use strict';

// Backslashes typed for slashes are what was meant.
const tidyUrl = (u) => String(u ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');

// The only server URLs the client accepts: http(s), or empty (= offline).
function isServerUrl(u) {
  const s = tidyUrl(u);
  return s === '' || /^https?:\/\//i.test(s);
}

module.exports = { isServerUrl, tidyUrl };
