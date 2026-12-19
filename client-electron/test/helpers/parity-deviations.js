'use strict';

// See deviate() in pages-parity.test.js.
const only = (...names) => (name) => names.includes(name);

// Security: no inline on* attributes (the CSP has no 'unsafe-inline'); listeners are added instead.
const noHandler = (applies, tag, handler) => [applies, 1, `${tag} onclick="${handler}">`, `${tag}>`];

// The Steam ID row moved into the "Emulator identity" section and became editable.
const steamIdRow = (attr) =>
  [
    '<div class="fume-form-row">', '<label class="fume-label">', 'Steam ID', '</label>',
    '<div class="flex-row" style="align-items:center;">',
    `<input type="text" name="steam_id" class="fume-input" value="76561197960265729" ${attr} id="steam-id-field">`,
    '<button type="button" class="fume-btn" id="randomize-id">', '<i class="bi bi-shuffle">', '</i>', 'Randomize', '</button>',
    '</div>', '</div>',
  ].join('\n');
const SAVE_BUTTON = '<button type="submit" class="fume-btn primary">';
const emulatorIdentity = (page, persona) => [
  only(page),
  1,
  SAVE_BUTTON,
  [
    '<h3 style="margin:0 0 10px;font-size:15px">', 'Emulator identity', '</h3>',
    steamIdRow('maxlength="17"'),
    ...[['GBE', 'gbe_name'], ['Epic', 'epic_name']].flatMap(([label, name]) => [
      '<div class="fume-form-row">', '<label class="fume-label">', `${label} player name`, '</label>',
      `<input type="text" name="${name}" class="fume-input" maxlength="64" value="" placeholder="${persona}">`,
      '</div>',
    ]),
    SAVE_BUTTON,
  ].join('\n'),
];

// One game downloads at a time, so there is no limit to set.
const noParallelLimit = (applies, value) => [
  applies,
  1,
  [
    '<div class="fume-form-row">', '<label class="fume-label">', 'Max Simultaneous Downloads', '</label>',
    `<input type="number" name="max_simultaneous_dl" class="fume-input" min="1" max="8" value="${value}">`,
    '</div>', '',
  ].join('\n'),
  '',
];

// Install folders are picked in a native dialog; there is no path to type.
const noPathField = (applies, value) => [
  applies,
  1,
  [
    '<div class="fume-form-row">', '<label class="fume-label">', 'Default Download Path', '</label>',
    `<input type="text" name="download_path" class="fume-input" value="${value}">`,
    '</div>', '',
  ].join('\n'),
  '',
];

module.exports = [
  noPathField(only('settings', 'settings_popup'), 'C:\\Games'),
  noPathField(only('settings_custom'), 'D:Games &amp; &quot;Stuff&quot;'),
  noParallelLimit(only('settings', 'settings_popup'), 2),
  noParallelLimit(only('settings_custom'), 4),
  // There is no sidebar any more.
  [(name, slug) => slug === 'settings', 1, 'Developer Mode (show Logs in sidebar)', 'Developer Mode (developer shortcuts)'],
  noHandler(only('chat'), '<button class="fume-btn" id="btn-send-invite" style="display:none"', 'sendLobbyInvite()'),
  [
    only('console'),
    1,
    `<button class="fume-btn" onclick="document.getElementById('console-out').innerHTML='';">`,
    '<button class="fume-btn" id="console-clear">',
  ],
  [
    only('console'),
    1,
    "const inp  = document.getElementById('console-in');",
    "const inp  = document.getElementById('console-in');\ndocument.getElementById('console-clear').addEventListener('click', () => { out.innerHTML = ''; });",
  ],
  [
    only('downloads'),
    1,
    "if (!confirm('Clear all completed and failed downloads from history?')) return;",
    "if (!confirm('Clear all completed, failed and canceled downloads from history?')) return;",
  ],
  // Failed downloads in the history can be retried.
  [
    only('downloads'),
    1,
    '<small class="text-muted-2">\nsynthetic failure',
    '<button class="fume-btn" data-dl-action="retry" data-dl-id="2">\n<i class="bi bi-arrow-clockwise">\n</i>\nRetry\n</button>\n<small class="text-muted-2">\nsynthetic failure',
  ],
  // Clear empties the pane at once, also while paused.
  [only('logs'), 1, "await fetch('/api/logs_tail.php?clear=1');", "pane.replaceChildren();\nawait fetch('/api/logs_tail.php?clear=1');"],
  // The server's reason for refusing a URL is shown.
  [only('console'), 1, "write(j.success ? 'Server URL saved.' : 'Save failed', j.success ? 'info' : 'error');", "write(j.success ? 'Server URL saved.' : 'Save failed: ' + (j.error || 'unknown error'), j.success ? 'info' : 'error');"],
  // Popups load fume-ws.js, so a settings popup can notify the main process.
  [
    (name) => name.endsWith('_popup'),
    1,
    '<script src="/assets/js/app.js">',
    '<script src="/assets/js/fume-ws.js">\n</script>\n<script src="/assets/js/app.js">',
  ],
  // Add Friend refuses anything but digits before asking the server.
  [
    only('friends'),
    1,
    'const j = await addFriend(data.steam_id, data.display_name);',
    "if (!/^[0-9]{1,20}$/.test(data.steam_id.trim())) {\nwindow.fumeToast('Steam ID must be 1-20 digits', 'error');\nreturn;\n}\nconst j = await addFriend(data.steam_id, data.display_name);",
  ],
  // Security: the Play buttons of the history carry the appid as data, not as code.
  [
    only('downloads'),
    1,
    'const _clearBtn',
    [
      "document.querySelectorAll('[data-launch-appid]').forEach((b) => {",
      "b.addEventListener('click', () => window.fumeLaunch(b.dataset.launchAppid));",
      '});',
      'const _clearBtn',
    ].join('\n'),
  ],
  // Security: server news is sanitized rich text (a <div>, since it may contain lists).
  [
    only('community'),
    1,
    '<p style="margin:6px 0 0;white-space:pre-wrap;font-size:13px;color:var(--text-secondary)">${window.fumeEscape(n.body)}</p>',
    '<div style="margin:6px 0 0;white-space:pre-wrap;font-size:13px;color:var(--text-secondary)">${window.fumeSanitizeHtml(n.body)}</div>',
  ],
  [(name) => name.startsWith('profile'), 1, steamIdRow('readonly') + '\n', ''],
  emulatorIdentity('profile', 'Test Persona'),
  emulatorIdentity('profile_custom', 'Per&lt;son&gt;a &quot;Q&quot; &amp; &#039;R&#039;'),
  [
    (name) => name.startsWith('profile'),
    1,
    'const data = Object.fromEntries(new FormData(e.target).entries());',
    [
      'const data = Object.fromEntries(new FormData(e.target).entries());',
      "const idField = document.getElementById('steam-id-field');",
      'if (idField.value.trim() !== idField.defaultValue',
      "&& !confirm('Changing the Steam ID: saves tied to the old ID may not be picked up. Continue?')) return;",
    ].join('\n'),
  ],
];
