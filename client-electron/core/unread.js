'use strict';

// Drives the tray flash: reports whether unread notifications exist, re-checked whenever one is pushed
// and whenever the renderer drains them (api/notif_stream.js calls refresh()).
function createUnreadWatcher({ db, push, onChange }) {
  let last;
  function refresh() {
    const unread = db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE is_read = 0').get().n > 0;
    if (unread === last) return;
    last = unread;
    onChange(unread);
  }
  return {
    refresh,
    push: {
      emit(type, data) {
        push.emit(type, data);
        if (type === 'notification') refresh();
      },
    },
  };
}

module.exports = { createUnreadWatcher };
