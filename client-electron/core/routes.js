'use strict';

const auth = require('./auth');
const { settingGet } = require('./db');
const { html } = require('./html');
const { layout, popupLayout } = require('../pages/layout');
const { uiLang } = require('./uilang');
const { startPage } = require('./startpage');
const { readOnly, SOCIAL_PAGES } = require('./readonly');
const loginPage = require('../pages/login');
const registerPage = require('../pages/register');
const { registerAll } = require('../api');

const TITLES = {
  library: 'Library',
  store: 'Black Market',
  community: 'Community',
  players: 'Players',
  downloads: 'Downloads',
  console: 'Console',
  logs: 'Logs',
  chat: 'Chat',
  friends: 'Friends',
  profile: 'Profile',
  player: 'Player',
  notifications: 'Notifications',
  settings: 'Settings',
  game: 'Game Details',
  admin: 'Server',
};

// Page slug -> (ctx) => { status?, html }  inner body. Later tasks register ported pages here.
const pageRenderers = { ...require('../pages') };

const redirect = (page) => ({ status: 302, headers: { Location: `/?page=${page}` } });

function notYetPorted(page) {
  return {
    status: 404,
    body: html`<div class="fume-empty"><h3>${TITLES[page] ?? page}</h3><p>This page is not yet ported.</p></div>`,
  };
}

// Port of the routing logic in www/index.php.
async function index(ctx) {
  const raw = ctx.query.page;
  let page = typeof raw === 'string' ? raw.trim().toLowerCase() : 'library';
  if (page === '') page = 'library';

  if (page === 'logout') {
    auth.logout(ctx.db);
    return redirect('login');
  }
  if (!auth.anyUserExists(ctx.db) && page !== 'register' && page !== 'login') return redirect('register');
  if (!ctx.user && page !== 'login' && page !== 'register') return redirect('login');

  if (page === 'login') return loginPage.handle(ctx);
  if (page === 'register') return registerPage.handle(ctx);
  // Only the address without a page, as at app start; a link to the library stays one.
  if (!raw && ctx.query.popup !== '1' && startPage(ctx.db) !== 'library') return redirect(startPage(ctx.db));
  if (SOCIAL_PAGES.has(page) && readOnly(ctx.db)) return redirect('library');

  const popup = ctx.query.popup === '1';
  if (!popup && !Object.hasOwn(TITLES, page)) page = 'library';

  // A popup without a page of its own shows the library, keeping its slug (and so its script).
  const renderer = Object.hasOwn(pageRenderers, page) ? pageRenderers[page] : popup ? pageRenderers.library : null;
  const rendered = renderer ? await renderer(ctx) : notYetPorted(page);
  const status = rendered.status || 200;

  if (popup) {
    return { status, html: popupLayout({ page, user: ctx.user, body: rendered.body, lang: uiLang(ctx.db) }) };
  }
  const serverRole = ctx.services?.account?.status().role;
  const title = page === 'admin' && serverRole === 'admin' ? 'Admin' : TITLES[page];
  return { status, html: layout({ title, active: page, user: ctx.user, body: rendered.body, serverRole, cover3d: settingGet(ctx.db, 'cover_3d', '1') !== '0', fullMotion: settingGet(ctx.db, 'full_motion', '0') === '1', notifSound: settingGet(ctx.db, 'notif_sound', '1') !== '0', lang: uiLang(ctx.db), readOnly: readOnly(ctx.db) }) };
}

function registerRoutes(router) {
  router.add(['GET', 'POST'], '/', index);
  router.add(['GET', 'POST'], '/index.php', index);
  router.add(['GET', 'POST'], '/login', (ctx) => loginPage.handle(ctx));
  router.add(['GET', 'POST'], '/register', (ctx) => registerPage.handle(ctx));
  router.add('GET', '/logout', (ctx) => {
    auth.logout(ctx.db);
    return redirect('login');
  });
  registerAll(router);
}

module.exports = { registerRoutes, pageRenderers, TITLES };
