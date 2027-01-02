/**
 * FUME Electron client, main process: lifecycle, window, tray, hotkey and IPC wiring.
 * The UI is served in-process over fume://app/ (core/protocol.js); the client opens no TCP listener.
 */

'use strict';

const { app, BrowserWindow, Tray, Menu, nativeImage, shell, globalShortcut, dialog, protocol, ipcMain, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { registerFumeScheme, registerFumeHandler, createApp } = require('./core/protocol');
const { dataDir, logWarn } = require('./core/functions');
const { makePortable } = require('./core/paths');
const { createTrayState, traySnapshot, createOverlayHotkey, createCloseBehavior, exitWarning, handleDevShortcut, trayTemplate } = require('./core/desktop');
const { createTrayStatus } = require('./core/traystatus');
const { tr } = require('./core/uilang');
const { guardContents, APP_PREFIX } = require('./core/navguard');
const { rotateLog, pruneLogs, guardStartup } = require('./core/startup');
const { startServices, stopServices, avatarConverter } = require('./core/services');
const { createUpdateService } = require('./core/updateservice');
const { replaySnapshot } = require('./core/snapshot');
const windowState = require('./core/windowstate');

registerFumeScheme(protocol);   // must run before app.ready
makePortable(app, dataDir());

const ICON = path.join(__dirname, 'Logo.png');
const trayImage = name => nativeImage.createFromPath(path.join(__dirname, name + '.png'));
const WEB_PREFERENCES = {
    nodeIntegration: false, contextIsolation: true, sandbox: true,
    preload: path.join(__dirname, 'preload.js'),
};

let mainWindow = null;
let stateDb = null;
let tray       = null;
const services = {};
let devModeOn = () => false;

const trayState = createTrayState({
    setIcon: name => tray?.setImage(trayImage(name)),
});
const trayStatus = createTrayStatus({ t: text => (stateDb ? tr(stateDb, text) : text) });
const hotkey  = createOverlayHotkey({ globalShortcut, getWindow: () => mainWindow });
const running = () => exitWarning(!!services.uploader?.active(), !!services.downloader?.active());
const closing = createCloseBehavior({ quit: quitApp, busy: () => !!running(), confirm: confirmExit });

async function confirmExit() {
    const warning = running();
    if (mainWindow?.isMinimized()) mainWindow.restore();
    showWindow();
    const options = {
        type: 'warning', title: 'FUME', buttons: [tr(stateDb, 'Keep running'), tr(stateDb, 'Exit anyway')], defaultId: 0, cancelId: 0,
        message: tr(stateDb, warning.message),
        detail: tr(stateDb, warning.detail),
    };
    const { response } = await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options));
    return response === 1;
}

function quitApp() {
    closing.markQuitting();
    app.quit();
}

function showWindow() {
    if (!mainWindow) return;
    mainWindow.show();
    mainWindow.focus();
}

const rememberWindows = () => !stateDb || require('./core/db').settingGet(stateDb, 'remember_window', '1') === '1';
const stateStore = key => ({
    load: () => (stateDb && rememberWindows() ? require('./core/db').settingGet(stateDb, key, '') : ''),
    save: raw => require('./core/db').settingSet(stateDb, key, raw),
});
const trackWindow = (win, key) => windowState.track(win, { screen: require('electron').screen, save: stateStore(key).save, enabled: () => !!stateDb && rememberWindows() });

function createWindow() {
    Menu.setApplicationMenu(null);
    const saved = windowState.restore(stateStore('window_state').load(), require('electron').screen);
    mainWindow = new BrowserWindow({
        width: 1280, height: 800, minWidth: 900, minHeight: 600,
        ...(saved && { x: saved.x, y: saved.y, width: saved.width, height: saved.height }),
        title: 'FUME', icon: nativeImage.createFromPath(ICON),
        show: false,
        frame: false,
        backgroundColor: '#1b2838',
        webPreferences: WEB_PREFERENCES,
    });
    trackWindow(mainWindow, 'window_state');
    mainWindow.once('ready-to-show', () => {
        if (saved?.maximized) mainWindow.maximize();
        mainWindow.show();
    });
    mainWindow.on('close', e => closing.onWindowClose(e, mainWindow));
    mainWindow.on('closed', () => { mainWindow = null; });
    for (const event of ['show', 'focus']) mainWindow.on(event, () => trayStatus.seen('window'));
    mainWindow.loadURL(APP_PREFIX);
}

function openPage(page) {
    showWindow();
    mainWindow?.loadURL(APP_PREFIX + '?page=' + page);
}

// Friends and Chat open the small window, not a page of the main one.
function openFromTray(page) {
    if ((page !== 'friends' && page !== 'chat') || !require('./core/db').activeUser(stateDb)) return openPage(page);
    mainWindow?.webContents.executeJavaScript('void window.fumeOpenFriends?.()', true).catch(e => logWarn('friends window: ' + e.message));
}

const TRANSFER_PAGES = { down: 'downloads', up: 'admin&tab=uploads' };
let balloonPage = 'downloads';

// A menu item's picture is the only way a Windows menu draws a bar. Bitmap bytes are BGRA.
function barIcon(pct) {
    const width = 100, height = 10;
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const edge = x === 0 || y === 0 || x === width - 1 || y === height - 1;
            pixels.set(x < pct ? [26, 140, 255, 255] : edge ? [128, 128, 128, 255] : [220, 220, 220, 255], (y * width + x) * 4);
        }
    }
    return nativeImage.createFromBitmap(pixels, { width, height });
}

let tooltip = 'FUME';
function trayTick() {
    const focused = !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused();
    const status = trayStatus.tick(traySnapshot({ db: stateDb, ...services }, focused));
    trayState.set(status);
    if (status.tooltip !== tooltip) tray.setToolTip(tooltip = status.tooltip);
    for (const notice of status.notices) {
        balloonPage = notice.page === 'uploads' ? TRANSFER_PAGES.up : TRANSFER_PAGES.down;
        tray.displayBalloon({ title: 'FUME', content: notice.text, iconType: 'none' });
    }
}

function createTray(db) {
    const { activeUser } = require('./core/db');
    const base = trayImage('Tray');
    tray = new Tray(base.isEmpty() ? nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }) : base);
    tray.setToolTip('FUME');
    const launch = async (appid) => {
        const user = activeUser(db);
        if (!user) return showWindow();
        try {
            await services.launcher.launch(appid, { user });
            services.app.gameStarted();
        } catch (e) {
            dialog.showErrorBox('FUME', e.message);
        }
    };
    // Built on every right-click, so the game list is current.
    tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate(trayTemplate({
        t: (text) => tr(db, text),
        transfers: trayStatus.menu(), openTransfers: kind => openPage(TRANSFER_PAGES[kind]), barIcon,
        at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
        games: db.prepare(`SELECT appid, name FROM games WHERE exe_path IS NOT NULL AND exe_path != '' AND COALESCE(install_path, '') != ''
            AND COALESCE(hidden, 0) = 0 ORDER BY install_date DESC LIMIT 5`).all(),
        show: showWindow, open: openFromTray, launch, quit: closing.exit, readOnly: require('./core/readonly').readOnly(db),
    }))));
    tray.on('balloon-click', () => openPage(balloonPage));
    tray.on('click', () => {
        if (mainWindow?.isVisible() && !mainWindow.isMinimized()) mainWindow.hide();
        else {
            if (mainWindow?.isMinimized()) mainWindow.restore();
            showWindow();
        }
    });
}

const popups = new Map();

function reusePopup(url) {
    const win = popups.get(windowState.popupId(url));
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
}

// Applies to the main window and every popup.
function wireContents(wc) {
    guardContents(wc, {
        openExternal: url => shell.openExternal(url).catch(e => logWarn('openExternal: ' + e.message)),
        reuse: reusePopup,
        popupOptions: (size, url) => ({
            ...size, minWidth: 280, minHeight: 300, icon: nativeImage.createFromPath(ICON),
            ...windowState.popupPlacement(url,
                windowState.restore(stateStore(windowState.popupKey(url)).load(), require('electron').screen),
                [...popups].filter(([, w]) => !w.isDestroyed()).map(([id, w]) => [id, w.getBounds()])),
            frame: true, backgroundColor: '#1b2838', webPreferences: WEB_PREFERENCES,
        }),
    });
    wc.on('did-create-window', (win, { url }) => {
        const id = windowState.popupId(url);
        popups.set(id, win);
        win.on('closed', () => popups.delete(id));
        trackWindow(win, windowState.popupKey(url));
    });
    wc.on('before-input-event', (_e, input) =>
        handleDevShortcut(wc, input, { packaged: app.isPackaged, devMode: devModeOn }));
    wc.on('did-finish-load', () => {
        if (services.remote && wc.getURL().startsWith(APP_PREFIX)) replaySnapshot(wc, services.remote, services.launcher);
    });
}

async function start() {
    const { openDb, settingGet } = require('./core/db');
    const { createPush } = require('./core/push');
    const { createMessageHandler } = require('./core/messages');
    const { saveAttachment } = require('./core/attachment');
    const { isAllowedMessage, createSourceHandlers } = require('./core/ipc');

    const db = openDb(path.join(dataDir(), 'fume.db'));
    stateDb = db;
    pruneLogs(dataDir(), Number(settingGet(db, 'log_max_files', '10')) || 10);
    devModeOn = () => settingGet(db, 'dev_mode', '0') === '1';
    const push = createPush({
        getWindows: () => BrowserWindow.getAllWindows().map(w => w.webContents)
            .filter(wc => !wc.isDestroyed() && wc.getURL().startsWith(APP_PREFIX)),
    });
    services.update = createUpdateService({
        db, push, appDir: path.dirname(process.execPath), packaged: app.isPackaged, quit: quitApp,
        confirm: async (available) => {
            const options = {
                type: 'question', title: tr(db, 'FUME update'), buttons: [tr(db, 'Install now'), tr(db, 'Later')], defaultId: 0, cancelId: 1,
                message: tr(db, 'A new version of FUME is available'),
                detail: `${tr(db, 'Version')} ${available.version}${available.prerelease ? ' (' + tr(db, 'pre-release') + ')' : ''}\n\n${available.notes.slice(0, 600)}`,
            };
            const { response } = await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options));
            return response === 0;
        },
    });
    // Nothing else may run while an automatic update replaces the files.
    if (settingGet(db, 'update_mode', 'ask') === 'auto' && await services.update.startup()) return;
    services.app = {
        quit: closing.exit,
        gameStarted() {
            const action = settingGet(db, 'game_start_action', 'nothing');
            if (action === 'minimize') mainWindow?.minimize();
            else if (action === 'tray' || (action === 'exit' && running())) mainWindow?.hide();
            else if (action === 'exit') setTimeout(() => {
                // Without accounting: the session record stays, the next start picks the game up.
                services.launcher?.stop();
                quitApp();
            }, 1500);
        },
    };
    services.desktop = { hotkey, closing };
    services.desktop.openFolder = dir => shell.openPath(dir);
    services.desktop.desktopDir = () => app.getPath('desktop');
    services.desktop.writeShortcut = (file, options) => shell.writeShortcutLink(file, 'create', options);
    services.desktop.afterInstall = appid => {
        try {
            const r = require('./core/shortcut').createShortcut(db, appid, { writeShortcut: services.desktop.writeShortcut, desktopDir: services.desktop.desktopDir, index: -1 });
            if (r.error) logWarn('shortcut: ' + r.error);
        } catch (e) {
            logWarn('shortcut: ' + e.message);
        }
    };
    services.trayStatus = trayStatus;
    services.trayTick = trayTick;
    await startServices(services, {
        db, push, dataDir: dataDir(), rootDir: __dirname,
        folders: require('./core/knownfolders').knownFolders(app),
        convertAvatar: avatarConverter(nativeImage),
        // DPAPI: a stored server sign-in is readable by this Windows account only.
        secrets: safeStorage.isEncryptionAvailable() ? {
            encrypt: text => safeStorage.encryptString(text).toString('base64'),
            decrypt: data => safeStorage.decryptString(Buffer.from(data, 'base64')),
        } : null,
    });

    const fumeApp = createApp({ db, services });
    registerFumeHandler(protocol, fumeApp);

    services.autoSync = require('./core/autosync').createAutoSync({
        remote: services.remote,
        enabled: () => settingGet(db, 'auto_sync', '1') === '1',
        call: p => fumeApp.fetch(new Request('fume://app' + p)),
    });

    const handleMessage = createMessageHandler({
        services, hotkey, closing, open: openPage,
        getWindow: () => mainWindow,
        download: (url, filename) => saveAttachment({ title: tr(db, 'Save Attachment'),
            dialog, window: mainWindow, app: fumeApp, remote: services.remote, url, filename,
        }),
    });
    ipcMain.on('fume:send', (e, msg) => {
        if (isAllowedMessage(msg, e.senderFrame && e.senderFrame.url)) handleMessage(msg);
    });

    const sources = createSourceHandlers({
        services, db,
        showSaveDialog: options => dialog.showSaveDialog(mainWindow, { ...options, title: tr(db, options.title) }),
        showOpenDialog: options => dialog.showOpenDialog(mainWindow, { ...options, title: tr(db, options.title) }),
        showFolderDialog: (title = 'Pick the game\'s folder') => dialog.showOpenDialog(mainWindow, { title: tr(db, title), properties: ['openDirectory'] }),
    });
    ipcMain.handle('fume:pick_folder', e => sources.pickFolder(e.senderFrame && e.senderFrame.url));
    ipcMain.handle('fume:list_folder', (e, msg) => sources.listFolder(msg, e.senderFrame && e.senderFrame.url));
    ipcMain.handle('fume:add_location', e => sources.addLocation(e.senderFrame && e.senderFrame.url));
    ipcMain.handle('fume:upload', (e, msg) => sources.upload(msg, e.senderFrame && e.senderFrame.url));
    ipcMain.handle('fume:scan', (e, msg) => sources.scan(msg, e.senderFrame && e.senderFrame.url));
    ipcMain.handle('fume:export_saves', (e, msg) => sources.exportSaves(msg, e.senderFrame && e.senderFrame.url));
    ipcMain.handle('fume:import_saves', (e, msg) => sources.importSaves(msg, e.senderFrame && e.senderFrame.url));

    const fromApp = e => !!e.senderFrame?.url.startsWith(APP_PREFIX);
    const clearBrowserData = async (storages) => {
        const ses = mainWindow.webContents.session;
        await ses.clearCache();
        await ses.clearStorageData(storages ? { storages } : undefined);
    };
    ipcMain.handle('fume:clear_cache', async e => {
        if (!fromApp(e)) return { ok: false };
        await clearBrowserData(['indexdb', 'cachestorage', 'shadercache', 'serviceworkers']);
        return { ok: true };
    });
    ipcMain.handle('fume:reset_client', async e => {
        if (!fromApp(e)) return { ok: false };
        const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'warning', title: tr(db, 'Reset FUME'), buttons: [tr(db, 'Cancel'), tr(db, 'Reset')], defaultId: 0, cancelId: 0,
            message: tr(db, 'Reset the whole client?'),
            detail: tr(db, 'Sign-in, settings, library and cached data are erased and FUME restarts. Installed game files stay on disk.'),
        });
        if (response !== 1) return { ok: false };
        await clearBrowserData();
        cleanup();
        db.close();
        for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(dataDir(), 'fume.db' + suffix), { force: true });
        app.relaunch();
        app.exit(0);
    });

    closing.set(settingGet(db, 'close_behavior', 'tray'));
    hotkey.register(settingGet(db, 'fume_overlay_hotkey', '').trim());
    createWindow();
    createTray(db);
    // Set on every tick: the taskbar button, and its bar with it, is made anew when the window comes back from the tray.
    taskbarTimer = setInterval(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(services.downloader.progress());
        trayTick();
    }, 1000);
    services.downloader.resumePending().catch(e => logWarn('resumePending failed: ' + e.message));
    services.update.startup().catch(e => logWarn('update: ' + e.message));
}

let taskbarTimer = null;
let cleanedUp = false;
function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(taskbarTimer);
    stopServices(services);
    trayState.stop();
    if (tray) { tray.destroy(); tray = null; }   // removes the ghost tray icon
}

// The lock comes first: a second instance must not rotate the log or touch the database.
if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    rotateLog(dataDir());
    app.on('second-instance', showWindow);
    app.on('web-contents-created', (_e, wc) => wireContents(wc));
    app.on('window-all-closed', () => { /* keep in tray */ });
    app.on('before-quit', () => { closing.markQuitting(); globalShortcut.unregisterAll(); cleanup(); });
    app.on('will-quit', cleanup);
    app.on('activate', () => mainWindow?.show());
    process.on('SIGINT',  () => { cleanup(); process.exit(0); });
    process.on('SIGTERM', () => { cleanup(); process.exit(0); });
    app.whenReady().then(() => guardStartup(start, {
        showError: (title, message) => dialog.showErrorBox(title, message),
        quit: quitApp,
    }));
}
