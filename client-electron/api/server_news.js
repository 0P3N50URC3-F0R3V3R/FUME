'use strict';

const { isObject } = require('../core/functions');
const { NOT_AUTH, remoteGet } = require('./_util');

async function serverNews(ctx) {
  if (!ctx.user) return NOT_AUTH();
  const body = await remoteGet(ctx, '/api.php?action=news&limit=20', 3);
  if (body === null) return { json: { success: false, online: false, news: [] } };
  if (!isObject(body) && !Array.isArray(body)) return { json: { success: false, news: [] } };
  return { json: { success: true, news: (isObject(body) ? body.news : undefined) ?? [] } };
}

function register(router) {
  router.add('*', '/api/server_news.php', serverNews);
}

module.exports = { register };
