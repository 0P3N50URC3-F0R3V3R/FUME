'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mk } = require('./helpers/harness');

const page = async (q) => (await mk().call('GET', '/?' + q)).text();

// The pane each named field sits in: the last data-pane opened before it.
function panes(html) {
  const out = {};
  let pane = null;
  for (const m of html.matchAll(/data-pane="(\w+)"|<(?:input|select|textarea)\b[^>]*?\bname="(\w+)"/g)) {
    if (m[1]) pane = m[1];
    else out[m[2]] = pane;
  }
  return out;
}

test('settings: every field sits in its tab', async () => {
  const at = panes(await page('page=settings'));
  const expected = {
    profile: ['avatar', 'persona_name', 'email', 'custom_note', 'profile_background', 'status', 'cover_3d', 'full_motion', 'notif_sound'],
    emulator: ['steam_id', 'gbe_name', 'epic_name', 'emu_epic_id', 'emu_epic_uid', 'language', 'gbe_listen_port', 'gbe_offline', 'gbe_disable_overlay', 'gbe_show_console'],
    network: ['vpn_ips', 'beacon_port', 'beacon_interval'],
    general: ['server_url', 'dev_mode', 'auto_sync', 'start_page', 'log_max_files', 'save_sync', 'close_behavior', 'game_start_action', 'fume_overlay_hotkey'],
    updates: ['update_mode', 'update_prerelease'],
  };
  for (const [pane, names] of Object.entries(expected)) for (const name of names) assert.equal(at[name], pane, name);
});

test('settings: profile fields outside their form still belong to it', async () => {
  const html = await page('page=settings');
  for (const name of ['steam_id', 'gbe_name', 'epic_name', 'emu_epic_id', 'emu_epic_uid', 'vpn_ips'])
    assert.match(html, new RegExp(`<(?:input|textarea) form="profile-form"[^>]*name="${name}"`), name);
});

test('settings: tabs in order', async () => {
  const nav = (await page('page=settings')).match(/<nav class="fume-settings-nav">([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual([...nav.matchAll(/data-tab="(\w+)"/g)].map((m) => m[1]), ['general', 'profile', 'emulator', 'network', 'updates']);
});

test('settings: opens on the tab asked for, General otherwise', async () => {
  for (const [q, tab] of [['page=settings', 'general'], ['page=profile', 'profile'], ['page=settings&tab=updates', 'updates'], ['page=settings&tab=nope', 'general']])
    assert.match(await page(q), new RegExp(`id="fume-settings" data-active="${tab}"`), q);
});

test('settings: one update button and no id twice', async () => {
  const html = await page('page=settings');
  for (const id of ['update-check', 'update-install', 'settings-form', 'profile-form', 'steam-id-field'])
    assert.equal(html.split(` id="${id}"`).length - 1, 1, id);
});
