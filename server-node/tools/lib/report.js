'use strict';
// What a scan found, as text for people and as JSON for programs.
const LISTED = 20;
const CHUNK_CODES = new Set(['chunk-missing', 'chunk-size', 'chunk-corrupt']);

function bytes(n) {
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
    return `${n.toFixed(1)} ${units[i]}`;
}

const games = (n) => `${n} ${n === 1 ? 'game' : 'games'}`;

function block({ game, findings, chunks, badChunks, badBytes, affected }) {
    const hides = findings.some((f) => f.hides);
    // A scan changes nothing: the game is only hidden once repair has run (or if it already was).
    const state = findings.some((f) => f.code === 'storage-unavailable') ? 'unavailable' : !hides ? 'PROBLEMS' : game.is_active ? 're-upload needed (repair hides it)' : 'HIDDEN, re-upload needed';
    const lines = [`${game.appid}  ${game.name}   ${state}`];
    if (badChunks) {
        const more = affected.length - LISTED;
        lines.push(`  ${badChunks} of ${chunks} chunks bad (${bytes(badBytes)}), affects: ${affected.slice(0, LISTED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
    }
    const others = findings.filter((f) => !CHUNK_CODES.has(f.code));
    for (const f of others.slice(0, LISTED)) lines.push(`  ${f.code}: ${f.detail}`);
    if (others.length > LISTED) lines.push(`  and ${others.length - LISTED} more`);
    if (findings.some((f) => f.hides && f.code.startsWith('archive-'))) lines.push('  the whole archive must be uploaded again.');
    if (hides) lines.push('  admin client: upload the same game folder again, then Publish.');
    return lines.join('\n');
}

// A repair counts the games it fixed on its own too: without `repaired` in the summary the line is a scan's.
function textReport(results, { checked, clean, repaired, problems, quarantinedBytes }) {
    const blocks = results.filter((r) => r.findings.length).flatMap((r) => [block(r), '']);
    const fixed = repaired === undefined ? '' : `, ${repaired} repaired`;
    const quarantined = quarantinedBytes ? `, ${bytes(quarantinedBytes)} quarantined` : '';
    return [...blocks, `Checked ${games(checked)}: ${clean} clean${fixed}, ${problems} with problems${quarantined}.`, ''].join('\n');
}

// UTC yyyymmdd-hhmmss: the name of a report and of a quarantine folder.
const stamp = (date) => date.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');

function jsonReport(results, summary) {
    const rows = results.map(({ game, findings, chunks, badChunks, badBytes, affected }) =>
        ({ appid: game.appid, name: game.name, active: Boolean(game.is_active), chunks, badChunks, badBytes, affected, findings }));
    return `${JSON.stringify({ v: 1, summary, games: rows }, null, 2)}\n`;
}

module.exports = { textReport, jsonReport, bytes, stamp };
