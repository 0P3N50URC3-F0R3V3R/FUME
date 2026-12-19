'use strict';

// PHP killed php-cgi/fume.exe via taskkill. Now: respond, then ask the host to quit (services.app.quit).
function exitApp(ctx) {
  if (!ctx.user) return { status: 401 };
  const app = ctx.services && ctx.services.app;
  if (app && typeof app.quit === 'function') {
    setTimeout(() => {
      try {
        app.quit();
      } catch {}
    }, 100);
  }
  return { json: { success: true } };
}

function register(router) {
  router.add('*', '/api/exit.php', exitApp);
}

module.exports = { register };
