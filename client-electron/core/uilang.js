'use strict';

const { settingGet } = require('./db');

function osLocale() {
  try {
    const { app } = require('electron');
    if (app && typeof app.getLocale === 'function') return app.getLocale();
  } catch {}
  return Intl.DateTimeFormat().resolvedOptions().locale || '';
}

// 'en' or 'hu'. Unset (or 'auto') follows the OS language.
function uiLang(db) {
  const v = settingGet(db, 'ui_language', 'auto');
  if (v === 'en' || v === 'hu') return v;
  return /^hu/i.test(osLocale()) ? 'hu' : 'en';
}

// Texts the main process shows itself; the pages have their own list in i18n.js.
const HU = {
  'Black Market': 'Feketepiac', Library: 'Könyvtár', Community: 'Közösség', Friends: 'Barátok', Chat: 'Csevegés',
  Downloads: 'Letöltések', Profile: 'Profil', Settings: 'Beállítások', 'Open FUME': 'FUME megnyitása', 'Exit FUME': 'Kilépés a FUME-ból',
  'Reset FUME': 'A FUME alaphelyzetbe állítása', Cancel: 'Mégse', Reset: 'Alaphelyzet', 'Reset the whole client?': 'Alaphelyzetbe állítod a teljes klienst?',
  'Sign-in, settings, library and cached data are erased and FUME restarts. Installed game files stay on disk.':
    'A bejelentkezés, a beállítások, a könyvtár és a gyorsítótár törlődik, majd a FUME újraindul. A telepített játékok fájljai a lemezen maradnak.',
  'Save Attachment': 'Melléklet mentése', 'Export saves': 'Mentések exportálása', 'Import saves': 'Mentések importálása',
  'FUME update': 'FUME-frissítés', 'Install now': 'Telepítés most', Later: 'Később', 'A new version of FUME is available': 'Elérhető a FUME új verziója',
  Version: 'Verzió', 'pre-release': 'előzetes kiadás',
  'Pick the game\'s folder': 'Válaszd ki a játék mappáját', 'Pick a folder to install games into': 'Válassz mappát a játékok telepítéséhez',
};
const tr = (db, text) => (uiLang(db) === 'hu' ? HU[text] ?? text : text);

module.exports = { uiLang, osLocale, tr };
