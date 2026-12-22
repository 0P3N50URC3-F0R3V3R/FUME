'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dataDir, logInfo, logError, safeFilename, phpString, phpTrim, phpUrlencode, displayName } = require('../core/functions');
const { NOT_AUTH, err } = require('./_util');

const FIELDS = ['persona_name', 'email', 'custom_note', 'vpn_ips', 'status', 'profile_background'];
const EMU_NAMES = ['gbe_name', 'epic_name'];

const emuName = (v) => [...phpTrim(phpString(v).replace(/[\r\n]+/g, ''))].slice(0, 64).join('');

const isSteamId = (s) => /^\d{17}$/.test(s) && BigInt(s) >= 76561197960265729n && BigInt(s) <= 76561202255233023n;

// Stand-in for getimagesize(): recognise the formats it would accept by magic bytes.
function isImage(b) {
  if (b.length < 12) return false;
  const ascii = (s, e) => b.toString('latin1', s, e);
  return (
    (b[0] === 0x89 && ascii(1, 4) === 'PNG') ||
    (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
    ascii(0, 3) === 'GIF' ||
    ascii(0, 2) === 'BM' ||
    (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
  );
}

function toPng(buf) {
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return buf;
  try {
    const { nativeImage } = require('electron');
    const img = nativeImage && nativeImage.createFromBuffer(buf);
    if (img && !img.isEmpty()) return img.toPNG();
  } catch {}
  return buf;
}

async function profileUpdate(ctx) {
  if (ctx.req.method !== 'POST') return err(405, 'POST required');
  const user = ctx.user;
  if (!user) return NOT_AUTH();

  try {
    const avatar = ctx.files && ctx.files.avatar;
    if (avatar && (avatar.name !== '' || avatar.size > 0)) {
      const buf = Buffer.from(await avatar.arrayBuffer());
      if (!isImage(buf)) return err(400, 'Invalid image file');
      const userDir = path.join(dataDir(), 'users', safeFilename(String(user.username)));
      fs.mkdirSync(userDir, { recursive: true });
      const dst = path.join(userDir, 'avatar.png');
      fs.writeFileSync(dst, toPng(buf));
      ctx.db.prepare('UPDATE users SET avatar_path = ? WHERE id = ?').run(dst, user.id);
      logInfo('Avatar updated for ' + user.username);
      ctx.services?.profile?.sync({ avatar: true });
      return { json: { success: true, avatar: '/data_proxy.php?type=avatar&u=' + phpUrlencode(user.username) } };
    }

    const input = ctx.body;
    const sets = [];
    const params = [];
    for (const f of FIELDS) {
      if (Object.hasOwn(input, f)) {
        sets.push(`${f} = ?`);
        params.push(f === 'persona_name' ? displayName({ ...user, persona_name: input[f] }) : phpString(input[f]));
      }
    }
    for (const f of EMU_NAMES) {
      if (Object.hasOwn(input, f)) {
        sets.push(`${f} = ?`);
        params.push(emuName(input[f]));
      }
    }
    for (const f of ['emu_epic_id', 'emu_epic_uid']) {
      if (!Object.hasOwn(input, f)) continue;
      const id = phpTrim(phpString(input[f])).toLowerCase();
      if (id !== '' && !/^[0-9a-f]{32}$/.test(id)) return err(400, 'Epic IDs must be 32 hexadecimal characters');
      sets.push(`${f} = ?`);
      params.push(id);
    }
    if (Object.hasOwn(input, 'steam_id')) {
      let steamId = phpTrim(phpString(input.steam_id));
      // The stored value passes unchecked: older accounts may hold IDs outside today's range.
      if (steamId === phpString(user.steam_id)) steamId = user.steam_id;
      else if (!isSteamId(steamId)) return err(400, 'Steam ID must be a 17-digit SteamID64');
      else if (ctx.db.prepare('SELECT 1 FROM users WHERE steam_id = ? AND id != ?').get(steamId, user.id)) return err(400, 'Steam ID already used');
      sets.push('steam_id = ?');
      params.push(steamId);
    }
    if (sets.length === 0) return err(400, 'No fields to update');
    ctx.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params, user.id);
    logInfo('Profile updated: ' + user.username);
    ctx.services?.profile?.sync();
    return { json: { success: true } };
  } catch (e) {
    logError('api/profile_update: ' + e.message);
    return err(500, e.message);
  }
}

function register(router) {
  router.add('*', '/api/profile_update.php', profileUpdate);
}

module.exports = { register };
