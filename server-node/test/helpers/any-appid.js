process.env.FUME_ANY_APPID = '1';

// Servers started by tests must not ask GitHub for updates: it allows 60 requests an hour.
process.env.FUME_UPDATE_API ??= 'http://updates.invalid';
