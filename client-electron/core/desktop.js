'use strict';

// Tray icon state, the global overlay hotkey and the close button behaviour. Electron objects are
// passed in so this runs under plain tests.
const { logInfo, logWarn, logError } = require('./functions');
const { SOCIAL_PAGES } = require('./readonly');

const ICONS = { blue: 'Tray', orange: 'Tray_busy', red: 'Tray_warning' };

// color is blue, orange, red or flash (green and blue in turn); dot marks unread messages.
function createTrayState({ setIcon, flashMs = 700 }) {
  let color = 'blue';
  let dot = false;
  let green = false;
  let timer = null;
  let shown = '';
  function paint() {
    const name = (color === 'flash' ? (green ? 'Tray_OK' : 'Tray') : ICONS[color]) + (dot ? '_dot' : '');
    if (name === shown) return;
    shown = name;
    setIcon(name);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return {
    set(next) {
      color = next.color;
      dot = next.dot;
      if (color !== 'flash') stop();
      else if (!timer) {
        green = true;
        timer = setInterval(() => {
          green = !green;
          paint();
        }, flashMs);
      }
      paint();
    },
    stop,
  };
}

// What core/traystatus.js needs to know, read from the client's database and services.
function traySnapshot({ db, downloader, uploader, remote }, focused) {
  const downloads = db.prepare('SELECT id, appid, game_name, status, total_bytes, downloaded_bytes FROM downloads').all().map((r) => ({
    id: r.id, appid: String(r.appid), name: r.game_name, status: r.status, total: r.total_bytes, done: r.downloaded_bytes,
    pct: downloader.phaseState(r.id)?.pct ?? null, phase: downloader.phaseState(r.id)?.name ?? null,
  }));
  const nameOf = db.prepare('SELECT name FROM games WHERE appid = ?');
  const nameInStore = (appid) => remote.snapshot().storeCache.find((g) => String(g.appid) === appid)?.name;
  const uploads = uploader.list().map((u) => ({
    appid: u.appid, name: nameOf.get(u.appid)?.name || nameInStore(u.appid) || u.filename, status: u.status, sent: u.sent, total: u.total, check: !!u.check,
  }));
  const connection = !remote.url() ? 'none' : remote.identity() ? 'offline' : remote.online() ? 'ok' : remote.needsSignIn() ? 'signin' : 'offline';
  // Messages and invites both have a chat row; their notifications stay unread when read in the chat window.
  const unread = db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE is_read = 0 AND is_outgoing = 0').get().n;
  return { downloads, uploads, connection, unread, focused };
}

function transferItems({ rows, more }, { at, openTransfers, barIcon, t }) {
  if (!rows.length) return [];
  const items = rows.map((row) => {
    const what = [row.label && t(row.label), row.pct !== null && `${row.pct}%`].filter(Boolean).join(' ');
    return {
      label: `${row.kind === 'down' ? '↓' : '↑'} ${row.name.replace(/&/g, '&&')}${what ? '  ' + what : ''}`,
      ...(row.pct !== null && barIcon ? { icon: barIcon(row.pct) } : {}),
      click: () => openTransfers(row.kind),
    };
  });
  if (more) items.push({ label: `+ ${more} ${t('queued')}`, click: () => openTransfers(rows.at(-1).kind) });
  // A Windows menu does not repaint while open.
  items.push({ label: `${t('Progress as of')} ${at}. ${t('Open the menu again to update.')}`, enabled: false }, { type: 'separator' });
  return items;
}

// Shows FUME on top of a running game, or hides it again.
function createOverlayHotkey({ globalShortcut, getWindow }) {
  function toggle() {
    const win = getWindow();
    if (!win) return;
    if (win.isVisible() && win.isFocused()) {
      win.setAlwaysOnTop(false);
      win.hide();
    } else {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.show();
      win.focus();
    }
  }

  return {
    register(accelerator) {
      globalShortcut.unregisterAll();
      if (!accelerator) return;
      try {
        if (globalShortcut.register(accelerator, toggle)) logInfo('Overlay hotkey registered: ' + accelerator);
        else logWarn('Failed to register hotkey (conflict?): ' + accelerator);
      } catch (e) {
        logError('Hotkey register error: ' + e.message);
      }
    },
  };
}

// What the exit question says, or null when nothing would be stopped.
function exitWarning(uploading, downloading) {
  if (uploading && downloading) return { message: 'An upload and a download are still running', detail: 'Exiting stops both. The download continues when FUME starts again. Upload the same folder or archive again to continue the upload.' };
  if (uploading) return { message: 'An upload is still running', detail: 'Exiting stops it. Upload the same folder or archive again to continue where it stopped.' };
  if (downloading) return { message: 'A download is still running', detail: 'Exiting stops it. The download continues when FUME starts again.' };
  return null;
}

// close_behavior: 'tray' hides the window, 'exit' quits the app.
function createCloseBehavior({ quit, busy = () => false, confirm }) {
  let behavior = 'tray';
  let quitting = false;
  let asking = false;
  // A quit the user asked for. Updates and Windows shutting down do not come through here.
  async function exit() {
    if (quitting || !busy()) return quit();
    if (asking) return;
    asking = true;
    try {
      if (await confirm()) quit();
    } finally {
      asking = false;
    }
  }
  return {
    exit,
    set(v) {
      behavior = v === 'exit' ? 'exit' : 'tray';
    },
    markQuitting() {
      quitting = true;
    },
    // BrowserWindow 'close' event (Alt+F4, window.close()).
    onWindowClose(event, win) {
      if (quitting) return;
      if (behavior === 'exit') {
        if (busy()) event.preventDefault();
        exit();
      } else {
        event.preventDefault();
        win.setAlwaysOnTop(false);
        win.hide();
      }
    },
    // The in-page close button.
    requestClose(win) {
      if (behavior === 'exit') exit();
      else if (win) {
        win.setAlwaysOnTop(false);
        win.hide();
      }
    },
  };
}

// Developer shortcuts: always in a development checkout, in a packaged app only with dev_mode on.
function handleDevShortcut(wc, input, { packaged, devMode }) {
  if (input.type !== 'keyDown' || (packaged && !devMode())) return;
  if (input.control && input.shift && input.key === 'I') wc.toggleDevTools();
  if (input.key === 'F5') wc.reload();
}

// Tray right-click menu: the newest installs first, then the places Steam's tray offers.
function trayTemplate({ games, show, open, launch, quit, t = (s) => s, readOnly = false, transfers = { rows: [], more: 0 }, openTransfers, at, barIcon }) {
  const pages = [['store', 'Black Market'], ['library', 'Library'], ['community', 'Community'], ['friends', 'Friends'],
    ['chat', 'Chat'], ['downloads', 'Downloads'],
    ['profile', 'Profile'], ['settings', 'Settings']]
    .filter(([page]) => !readOnly || !SOCIAL_PAGES.has(page));
  // '&' marks a keyboard shortcut in a menu label.
  const recent = games.map((g) => ({ label: g.name.replace(/&/g, '&&'), click: () => launch(g.appid) }));
  return [
    ...transferItems(transfers, { at, openTransfers, barIcon, t }),
    ...(recent.length ? [...recent, { type: 'separator' }] : []),
    { label: t('Open FUME'), click: show },
    ...pages.map(([page, label]) => ({ label: t(label), click: () => open(page) })),
    { type: 'separator' },
    { label: t('Exit FUME'), click: quit },
  ];
}

module.exports = { exitWarning, trayTemplate, createTrayState, traySnapshot, createOverlayHotkey, createCloseBehavior, handleDevShortcut };
