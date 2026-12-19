'use strict';

// The only server URLs the client accepts: http(s), or empty (= offline).
function isServerUrl(u) {
  const s = String(u ?? '').trim();
  return s === '' || /^https?:\/\//i.test(s);
}

module.exports = { isServerUrl };
