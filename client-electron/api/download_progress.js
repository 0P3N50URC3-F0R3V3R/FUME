'use strict';

// downloads.js (UI) styles/knows queued|downloading|extracting|paused|complete|error; the stored value is untouched.
const UI_STATUS = { verifying: 'extracting' };

function downloadProgress(ctx) {
  if (!ctx.user) return { status: 401 };
  const cutoff = Math.floor(Date.now() / 1000) - 30;
  const rows = ctx.db
    .prepare(
      `SELECT id, appid, game_name, status, downloaded_bytes, total_bytes, error_msg, kind,
              CASE WHEN json_valid(manifest_json) THEN json_extract(manifest_json, '$.build') END AS build
       FROM downloads
       WHERE status IN ('queued','downloading','verifying','extracting','paused')
          OR (status = 'error' AND (finished_at IS NULL OR finished_at > ?))
       ORDER BY id ASC`
    )
    .all(cutoff);
  const out = rows.map((r) => {
    const dl = r.downloaded_bytes ?? 0;
    const tot = Math.max(1, r.total_bytes ?? 0);
    const retry = ctx.services?.downloader?.retryState?.(r.id);
    const phase = ctx.services?.downloader?.phaseState?.(r.id);
    return {
      ...(retry ? { retry } : {}),
      ...(r.kind ? { kind: r.kind } : {}),
      id: r.id,
      appid: r.appid,
      name: r.game_name,
      status: UI_STATUS[r.status] || r.status,
      downloaded_bytes: dl,
      total_bytes: r.total_bytes ?? 0,
      pct: phase ? phase.pct : Math.min(100, Math.round((dl / tot) * 1000) / 10),
      ...(phase ? { phase: phase.name } : {}),
      error: r.error_msg,
      ...(typeof r.build === 'string' && r.build !== '' ? { build: true } : {}),
    };
  });
  return { json: { downloads: out, ts: Math.floor(Date.now() / 1000) } };
}

function register(router) {
  router.add('*', '/api/download_progress.php', downloadProgress);
}

module.exports = { register };
