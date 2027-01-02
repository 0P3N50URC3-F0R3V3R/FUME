'use strict';

// What the tray shows, worked out from a snapshot taken once a second. client-cs/TrayStatus.cs is its port.
const TOOLTIP_MAX = 127;
const OFFLINE_MS = 10_000;
const MENU_ROWS = 5;
const DOWNLOADING = new Set(['downloading', 'verifying', 'extracting']);
const UPLOADING = new Set(['unpacking', 'uploading', 'retrying', 'finishing']);
const LABELS = { queued: 'queued', verifying: 'Verifying', checking: 'Verifying', extracting: 'Unpacking', unpacking: 'Unpacking' };

const percent = (done, total) => (total > 0 ? Math.min(100, Math.floor(((done ?? 0) * 100) / total)) : null);

function textBar(pct) {
  const filled = Math.round((pct ?? 0) / 10);
  return '█'.repeat(filled) + '░'.repeat(10 - filled);
}

const short = (name, max) => (name.length > max ? name.slice(0, max - 1) + '…' : name);

function createTrayStatus({ now = Date.now, t = (s) => s } = {}) {
  let previous = null;
  let offlineSince = null;
  let finished = false;
  const failed = new Set();
  let menu = { rows: [], more: 0 };

  function jobs({ downloads, uploads }) {
    const down = downloads.map((d) => ({
      key: 'd:' + d.id, kind: 'down', name: d.name, status: d.status, id: d.id, appid: d.appid, phase: d.phase,
      running: DOWNLOADING.has(d.status), pct: d.pct ?? percent(d.done, d.total),
    }));
    const up = uploads.map((u) => ({
      key: 'u:' + u.appid, kind: 'up', name: u.name, status: u.status, check: u.check,
      running: UPLOADING.has(u.status), pct: percent(u.sent, u.total),
    }));
    return [...down, ...up];
  }

  function events(list, focused) {
    const notices = [];
    for (const job of list) {
      if (previous === null || previous.get(job.key) === job.status) continue;
      const error = job.status === 'error';
      const done = job.kind === 'down' ? job.status === 'complete' : job.status === 'done' && !job.check;
      if (!error && !done) continue;
      if (error) failed.add(job.key);
      if (focused) continue;
      if (done) finished = true;
      const what = `${job.kind === 'down' ? 'download' : 'upload'} ${error ? 'failed' : 'finished'}`;
      notices.push({ text: `${job.name}: ${t(what)}`, page: job.kind === 'down' ? 'downloads' : 'uploads' });
    }
    previous = new Map(list.map((job) => [job.key, job.status]));
    // Installing or verifying again adds a row and leaves the failed one behind.
    const superseded = (key) => {
      const old = list.find((j) => j.key === key);
      return old.kind === 'down' && list.some((j) => j.kind === 'down' && j.appid === old.appid && j.id > old.id);
    };
    for (const key of failed) if (previous.get(key) !== 'error' || superseded(key)) failed.delete(key);
    return notices;
  }

  function tooltip(list, offline) {
    const build = (max) => {
      const lines = [];
      for (const [kind, arrow] of [['down', '↓'], ['up', '↑']]) {
        const running = list.find((j) => j.kind === kind && j.running);
        const queued = list.filter((j) => j.kind === kind && j.status === 'queued').length;
        const parts = [];
        if (running) parts.push(short(running.name, max) + (running.pct === null ? '' : ` ${running.pct}%`));
        if (queued) parts.push(`${queued} ${t('queued')}`);
        if (parts.length) lines.push(`${arrow} ${parts.join(' · ')}`);
      }
      if (offline) lines.push(t('No connection to server'));
      else if (failed.size) lines.push(`${failed.size} ${t('failed')}`);
      return lines.join('\n');
    };
    let max = 40;
    let text = build(max);
    while (text.length > TOOLTIP_MAX && max > 8) text = build(--max);
    return text.slice(0, TOOLTIP_MAX) || 'FUME';
  }

  return {
    tick(snapshot) {
      const list = jobs(snapshot);
      const notices = events(list, snapshot.focused);
      if (snapshot.focused) finished = false;
      if (snapshot.connection !== 'offline') offlineSince = null;
      else offlineSince ??= now();
      const offline = offlineSince !== null && now() - offlineSince >= OFFLINE_MS;

      const waiting = list.filter((j) => j.running || j.status === 'queued');
      const ordered = [...waiting.filter((j) => j.running), ...waiting.filter((j) => !j.running)];
      menu = {
        rows: ordered.slice(0, MENU_ROWS).map((j) => ({ kind: j.kind, name: j.name, pct: j.running ? j.pct : null, label: (j.running && LABELS[j.phase]) || LABELS[j.status] || null })),
        more: Math.max(0, ordered.length - MENU_ROWS),
      };

      const color = failed.size || offline ? 'red' : finished ? 'flash' : waiting.length ? 'orange' : 'blue';
      return { color, dot: snapshot.unread > 0, tooltip: tooltip(list, offline), notices };
    },
    seen(what) {
      if (what === 'window') finished = false;
      const prefix = what === 'downloads' ? 'd:' : what === 'uploads' ? 'u:' : null;
      if (prefix) for (const key of failed) if (key.startsWith(prefix)) failed.delete(key);
    },
    menu: () => menu,
  };
}

module.exports = { createTrayStatus, textBar };
