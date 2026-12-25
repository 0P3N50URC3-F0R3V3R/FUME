'use strict';

const { settingGet } = require('./db');

const START_PAGES = [['library', 'Library'], ['store', 'Black Market'], ['community', 'Community'], ['friends', 'Friends'], ['chat', 'Chat'], ['downloads', 'Downloads']];

function startPage(db) {
  const page = settingGet(db, 'start_page', 'library');
  return START_PAGES.some(([slug]) => slug === page) ? page : 'library';
}

module.exports = { START_PAGES, startPage };
