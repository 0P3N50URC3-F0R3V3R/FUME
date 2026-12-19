'use strict';

const crypto = require('node:crypto');

// One per process: every page's inline <script> carries it and the CSP allows only those.
module.exports = { NONCE: crypto.randomBytes(16).toString('base64') };
