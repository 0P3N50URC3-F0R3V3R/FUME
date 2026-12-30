'use strict';

// Tray icon state, the global overlay hotkey and the close button behaviour. Electron objects are
// passed in so this runs under plain tests.
const { logInfo, logWarn, logError } = require('./functions');
const { SOCIAL_PAGES } = require('./readonly');

// Icon names: 'normal' (window visible), 'ok' (hidden), 'warning' (flash frame while unread).
function createTrayState({ setIcon, flashMs = 700 }) {
  let visible = true;
  let flashOn = false;
  let timer = null;
  const paint = () => setIcon(flashOn ? 'warning' : visible ? 'normal' : 'ok');

  function stop() {
    clearInterval(timer);
    timer = null;
    flashOn = false;
  }

  return {
    setVisible(v) {
      visible = v;
      paint();
    },
    setUnread(unread) {
      if (!unread) {
        stop();
        paint();
      } else if (!timer) {
        timer = setInterval(() => {
          flashOn = !flashOn;
          paint();
        }, flashMs);
      }
    },
    stop,
  };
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
function trayTemplate({ games, show, open, launch, quit, t = (s) => s, readOnly = false }) {
  const pages = [['store', 'Black Market'], ['library', 'Library'], ['community', 'Community'], ['friends', 'Friends'],
    ['chat', 'Chat'], ['downloads', 'Downloads'],
    ['profile', 'Profile'], ['settings', 'Settings']]
    .filter(([page]) => !readOnly || !SOCIAL_PAGES.has(page));
  // '&' marks a keyboard shortcut in a menu label.
  const recent = games.map((g) => ({ label: g.name.replace(/&/g, '&&'), click: () => launch(g.appid) }));
  return [
    ...(recent.length ? [...recent, { type: 'separator' }] : []),
    { label: t('Open FUME'), click: show },
    ...pages.map(([page, label]) => ({ label: t(label), click: () => open(page) })),
    { type: 'separator' },
    { label: t('Exit FUME'), click: quit },
  ];
}

module.exports = { exitWarning, trayTemplate, createTrayState, createOverlayHotkey, createCloseBehavior, handleDevShortcut };
