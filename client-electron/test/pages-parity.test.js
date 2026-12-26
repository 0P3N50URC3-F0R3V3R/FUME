'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { mk } = require('./helpers/harness');
const { normalizeHtml } = require('./helpers/normalize-html');
const { CASES, customize } = require('../scripts/lib/page-cases');

const GOLDEN = path.join(__dirname, 'golden', 'pages');

// The console left the PHP page behind: its script is an asset both clients load (page-scripts.test.js).
// Settings and Profile are one tabbed page now (settings-tabs.test.js).
const DEFERRED = new Set(['console', 'settings', 'profile']);

// Every other intentional deviation: [applies(name, slug), count, golden text, our text], both
// in normalized form (one tag per line, trimmed script lines). The golden text must occur
// exactly `count` times, so a stale entry fails.
const DEVIATIONS = require('./helpers/parity-deviations');

function deviate(name, slug, want) {
  let out = want;
  for (const [applies, count, from, to] of DEVIATIONS) {
    if (!applies(name, slug)) continue;
    const parts = out.split(from);
    assert.equal(parts.length - 1, count, `deviation count in ${name}: ${from.slice(0, 80)}`);
    out = parts.join(to);
  }
  return out;
}

// Intentional deviation from PHP: the "Find server" button on the settings page. Only this
// marked block is removed before comparing, and it must be there exactly once.
const DISCOVER_BLOCK = /<!-- fume-discover:start -->[\s\S]*?<!-- fume-discover:end -->/g;
// The same for the install folders, which replace the PHP path field.
const LOCATIONS_BLOCK = /<!-- fume-locations:start -->[\s\S]*?<!-- fume-locations:end -->/g;

// And for the save sync setting, which the PHP app did not have.
const SAVE_SYNC_BLOCK = /<!-- fume-save-sync:start -->[\s\S]*?<!-- fume-save-sync:end -->/g;
// And for the 3D cover effect.
const COVER3D_BLOCK = /<!-- fume-cover3d:start -->[\s\S]*?<!-- fume-cover3d:end -->/g;
// And for the notification sound.
const NOTIF_SOUND_BLOCK = /<!-- fume-notif-sound:start -->[\s\S]*?<!-- fume-notif-sound:end -->/g;

// And for the Epic IDs on the profile.
const EPICIDS_BLOCK = /<!-- fume-epicids:start -->[\s\S]*?<!-- fume-epicids:end -->/g;

const PROFILE_UPDATE_BLOCK = /<!-- fume-profile-update:start -->[\s\S]*?<!-- fume-profile-update:end -->/g;

const PLAYTIME_BLOCK = /<!-- fume-playtime:start -->[\s\S]*?<!-- fume-playtime:end -->/g;
const PLAYERS_BLOCK = /<!-- fume-players:start -->[\s\S]*?<!-- fume-players:end -->/g;

// And for the updater.
const UPDATES_BLOCK = /<!-- fume-updates:start -->[\s\S]*?<!-- fume-updates:end -->/g;

// The frame around a page is no longer the PHP one (frame.test.js covers it); popups are compared whole.
const MAIN = /<main class="fume-content" id="main-content">[\s\S]*<\/main>/;

function content(name, page) {
  if (name.endsWith('_popup')) return page;
  assert.match(page, MAIN);
  return page.match(MAIN)[0];
}

// And for the "who plays what" card on Community.
const PLAYING_BLOCK = /<!-- fume-playing:start -->[\s\S]*?<!-- fume-playing:end -->\n?/g;

// And for the game start action and the maintenance buttons.
const MAINT_BLOCK = /<!-- fume-maint:start -->[\s\S]*?<!-- fume-maint:end -->/g;

function stripDeviations(slug, page) {
  // Translation markers and, on a Hungarian system, the translation script.
  page = page.replaceAll(' data-no-i18n', '').replace(/<script src="\/assets\/js\/i18n\.js"><\/script>\s*/g, '');
  page = page.replace(/<!-- fume-readonly:start -->[\s\S]*?<!-- fume-readonly:end -->/g, '');
  page = page.replace(MAINT_BLOCK, '').replace(/<!-- fume-(tools|kind):start -->[\s\S]*?<!-- fume-\1:end -->/g, '');
  // Player names link to their profile.
  page = page.replace(/<a class="fume-profile-link" href="[^"]*">([\s\S]*?)<\/a>/g, '$1');
  const playing = page.match(PLAYING_BLOCK) || [];
  assert.equal(playing.length, slug === 'community' ? 1 : 0, 'playing block count');
  page = page.replace(PLAYING_BLOCK, '').replace(PLAYERS_BLOCK, '');
  const blocks = page.match(DISCOVER_BLOCK) || [];
  assert.equal(blocks.length, slug === 'settings' ? 1 : 0, 'discover block count');
  if (slug === 'profile') return page.replace(EPICIDS_BLOCK, '').replace(PROFILE_UPDATE_BLOCK, '').replace(PLAYTIME_BLOCK, '');
  if (slug !== 'settings') return page;
  assert.match(blocks[0], /id="fume-find-server"/);
  assert.ok(blocks[0].includes('/api/discover.php'));
  const folders = page.match(LOCATIONS_BLOCK) || [];
  assert.equal(folders.length, 1, 'locations block count');
  assert.match(folders[0], /id="btn-add-location"/);
  const sync = page.match(SAVE_SYNC_BLOCK) || [];
  assert.equal(sync.length, 1, 'save sync block count');
  assert.match(sync[0], /name="save_sync"/);
  const cover3d = page.match(COVER3D_BLOCK) || [];
  assert.equal(cover3d.length, 1, 'cover3d block count');
  assert.match(cover3d[0], /name="cover_3d"/);
  const notifSound = page.match(NOTIF_SOUND_BLOCK) || [];
  assert.equal(notifSound.length, 1, 'notif sound block count');
  assert.match(notifSound[0], /name="notif_sound"/);
  const updates = page.match(UPDATES_BLOCK) || [];
  assert.equal(updates.length, 1, 'updates block count');
  assert.match(updates[0], /name="update_mode"/);
  assert.match(updates[0], /name="update_prerelease"/);
  return page.replace(DISCOVER_BLOCK, '').replace(LOCATIONS_BLOCK, '').replace(SAVE_SYNC_BLOCK, '').replace(COVER3D_BLOCK, '').replace(NOTIF_SOUND_BLOCK, '').replace(UPDATES_BLOCK, '');
}

// Golden HTML was captured from the retired PHP app against the same synthetic seed.
for (const [name, qs, slug, custom] of CASES) {
  test(`page parity: ${name}`, { skip: DEFERRED.has(slug) ? `${slug}: no longer the PHP page` : false }, async () => {
    const { db, call } = mk();
    if (custom) customize(db);
    const res = await call('GET', '/?' + qs);
    assert.equal(res.status, 200);
    const got = normalizeHtml(stripDeviations(slug, content(name, await res.text()))).split(`FUME ${require('../package.json').version}`).join('FUME 1.0.0').split(`FUME Console ${require('../package.json').version}`).join('FUME Console 1.0.0');
    const want = deviate(name, slug, normalizeHtml(content(name, fs.readFileSync(path.join(GOLDEN, `${name}.html`), 'utf8'))));
    assert.equal(got, want);
  });
}

test('settings: missing server_url key renders an empty value (no hard-coded host)', async () => {
  const { db, call } = mk();
  db.prepare("DELETE FROM app_settings WHERE key = 'server_url'").run();
  const text = await (await call('GET', '/?page=settings')).text();
  assert.match(text, /<input[^>]*name="server_url"[^>]*value=""/);
  assert.ok(!text.includes('192.168.'));
});
