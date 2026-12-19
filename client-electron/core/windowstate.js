'use strict';

const MIN_VISIBLE_W = 100;
const MIN_VISIBLE_H = 20;
const TITLE_H = 40;
const SAVE_DELAY_MS = 400;

function isVisible(b, displays) {
  return displays.some(({ workArea: w }) => {
    const ix = Math.min(b.x + b.width, w.x + w.width) - Math.max(b.x, w.x);
    const iy = Math.min(b.y + TITLE_H, w.y + w.height) - Math.max(b.y, w.y);
    return ix >= MIN_VISIBLE_W && iy >= MIN_VISIBLE_H;
  });
}

// Bounds unchanged while a display still shows the title bar, else centred on the primary display.
function fitBounds(b, screen) {
  if (isVisible(b, screen.getAllDisplays())) return b;
  const w = screen.getPrimaryDisplay().workArea;
  const width = Math.min(b.width, w.width);
  const height = Math.min(b.height, w.height);
  return { x: Math.round(w.x + (w.width - width) / 2), y: Math.round(w.y + (w.height - height) / 2), width, height };
}

function parse(raw) {
  try {
    const s = JSON.parse(raw);
    const num = (v) => Number.isFinite(v);
    if (!s || !num(s.width) || !num(s.height) || s.width < 1 || s.height < 1) return null;
    return { x: num(s.x) ? s.x : undefined, y: num(s.y) ? s.y : undefined, width: s.width, height: s.height, maximized: s.maximized === true };
  } catch {
    return null;
  }
}

// Restored bounds for a new window: saved state corrected for missing displays, or null to use the defaults.
function restore(raw, screen) {
  const s = parse(raw);
  if (!s) return null;
  if (s.x === undefined || s.y === undefined) return { width: s.width, height: s.height, maximized: s.maximized };
  return { ...fitBounds({ x: s.x, y: s.y, width: s.width, height: s.height }, screen), maximized: s.maximized };
}

// Persists a window's geometry and pulls it back when its display disappears.
function track(win, { screen, save, enabled }) {
  let timer = null;
  const write = () => {
    timer = null;
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen() || !enabled()) return;
    save(JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
  };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(write, SAVE_DELAY_MS); };
  const rescue = () => {
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const maximized = win.isMaximized();
    if (isVisible(win.getBounds(), screen.getAllDisplays())) return;
    if (maximized) win.unmaximize();
    win.setBounds(fitBounds(win.getBounds(), screen));
    if (maximized) win.maximize();
  };
  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('maximize', schedule);
  win.on('unmaximize', schedule);
  win.on('close', () => { clearTimeout(timer); write(); });
  screen.on('display-removed', rescue);
  screen.on('display-metrics-changed', rescue);
  win.on('closed', () => {
    clearTimeout(timer);
    screen.removeListener('display-removed', rescue);
    screen.removeListener('display-metrics-changed', rescue);
  });
}

function popupKey(url) {
  const page = /[?&]page=([\w-]+)/.exec(url || '');
  return 'window_state_popup_' + (page ? page[1] : 'default');
}

// Popups with the same identity are one window: the conversation of a chat, the player of a profile.
function popupId(url) {
  const q = new URL(url).searchParams;
  return q.get('page') + '|' + (q.get('with') ?? q.get('sid') ?? '');
}

// Window options a popup page needs on top of the common ones. open: the ids of the popups on screen
// with their bounds, so a second chat does not land exactly on the first.
function popupPlacement(url, saved, open) {
  const page = new URL(url).searchParams.get('page');
  const { maximized, ...bounds } = saved || {};
  if (page === 'friends') return { ...bounds, maximizable: false, fullscreenable: false, minWidth: 260, minHeight: 360 };
  const last = page === 'chat' ? open.filter(([id]) => id.startsWith('chat|')).at(-1)?.[1] : null;
  return last ? { ...bounds, x: last.x + 30, y: last.y + 30 } : bounds;
}

module.exports = { isVisible, fitBounds, restore, track, popupKey, popupId, popupPlacement };
