'use strict';

const crypto = require('node:crypto');

// A stable Ubisoft-style GUID per player, so saves tied to it survive a reinstall.
function ubiId(steamId) {
  const h = crypto.createHash('sha1').update('fume-ubi:' + steamId).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function placeholderValues({ names, steamId, epic }) {
  return {
    PlayerName: names.gbe,
    PlayerSteamID: steamId,
    UBIID: steamId ? ubiId(steamId) : '',
    EpicUID: epic?.epic_id ?? '',
    EpicPID: epic?.epic_product_id ?? '',
  };
}

// Unknown names stay as written.
function expandPlaceholders(text, values) {
  return text.replace(/\{(PlayerName|PlayerSteamID|UBIID|EpicUID|EpicPID)\}/g, (_m, name) => values[name] ?? '');
}

module.exports = { placeholderValues, expandPlaceholders, ubiId };
