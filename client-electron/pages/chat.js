'use strict';

const { html } = require('../core/html');
const { NONCE } = require('../core/nonce');
const { phpTrim, phpString, phpJsonString, phpEmpty } = require('../core/functions');

function render(ctx) {
  const friends = ctx.db.prepare('SELECT * FROM friends ORDER BY is_pinned DESC, display_name').all();
  const lan = ctx.db
    .prepare(
      'SELECT steam_id, persona_name, status, current_appid, current_game, ip_address FROM lan_players WHERE last_seen > ? ORDER BY persona_name'
    )
    .all(Math.floor(Date.now() / 1000) - 60);
  const friendIds = new Set(friends.map((f) => f.steam_id));
  const lanOnly = lan.filter((p) => !friendIds.has(p.steam_id));
  const lanById = new Map(lan.map((p) => [p.steam_id, p]));

  const initWith = phpTrim(phpString(ctx.query.with ?? ''));
  const initName = phpTrim(phpString(ctx.query.name ?? ''));

  const friendsBlock =
    friends.length === 0
      ? html`<div class="fume-empty-mini">No friends added</div>`
      : friends.map(
          (f) => html`<div class="fume-contact"
                 data-sid="${f.steam_id}"
                 data-name="${f.display_name}"${lanById.has(f.steam_id)
                   ? html` data-ip="${lanById.get(f.steam_id).ip_address}" data-appid="${lanById.get(f.steam_id).current_appid}"`
                   : ''}>
                <img class="fume-avatar-sm" src="/assets/img/default_avatar.png" alt="">
                <div>
                    <div class="fume-contact-name" data-no-i18n>${f.display_name}</div>
                    <div class="fume-contact-meta">friend</div>
                </div>
            </div>`
        );

  const lanBlock =
    lanOnly.length === 0
      ? html`<div class="fume-empty-mini">No LAN players</div>`
      : lanOnly.map(
          (p) => html`<div class="fume-contact"
                 data-sid="${p.steam_id}"
                 data-name="${p.persona_name}"
                 data-ip="${p.ip_address}"
                 data-appid="${p.current_appid}">
                <img class="fume-avatar-sm" src="/assets/img/default_avatar.png" alt="">
                <div>
                    <div class="fume-contact-name" data-no-i18n>
                        <span class="fume-status-dot" data-status="${p.status}"></span>
                        ${p.persona_name}
                    </div>
                    <div class="fume-contact-meta">
                        ${!phpEmpty(p.current_game)
                          ? html`<i class="bi bi-controller" style="font-size:10px"></i>
                            ${p.current_game}`
                          : 'on LAN'}
                    </div>
                </div>
            </div>`
        );

  return {
    body: html`<div class="fume-page-header">
    <h2>Chat</h2>
</div>

<div class="fume-chat-wrap">
    <div class="fume-chat-contacts">
        <div class="fume-chat-contacts-header">
            <strong>Contacts</strong>
            <select class="fume-select" id="chat-status" style="width:auto;">
                <option value="online">Online</option>
                <option value="away">Away</option>
                <option value="busy">Busy</option>
                <option value="invisible">Invisible</option>
                <option value="offline">Offline</option>
            </select>
        </div>

        <div class="fume-chat-section-label">Friends (${friends.length})</div>
        ${friendsBlock}

        <div class="fume-chat-section-label">LAN (${lanOnly.length})</div>
        ${lanBlock}

        <div class="fume-chat-section-label">Broadcast</div>
        <div class="fume-contact" data-sid="" data-name="LAN Broadcast">
            <img class="fume-avatar-sm" src="/assets/img/default_avatar.png" alt="">
            <div>
                <div class="fume-contact-name"><i class="bi bi-broadcast"></i> Everyone</div>
                <div class="fume-contact-meta">broadcast to LAN</div>
            </div>
        </div>
    </div>

    <div class="fume-chat-window">
        <div id="my-game-indicator" style="display:none;background:rgba(102,192,244,.1);padding:4px 12px;font-size:11px;color:var(--accent);border-bottom:1px solid var(--border)"></div>
        <div class="fume-chat-header">
            <div>
                <strong id="chat-with">Select a contact</strong>
                <div class="fume-contact-meta" id="chat-with-meta"></div>
            </div>
            <button class="fume-btn" id="btn-send-invite" style="display:none">
                <i class="bi bi-controller"></i> Invite to Game
            </button>
        </div>

        <div class="fume-chat-messages" id="chat-messages">
            <div class="fume-empty-state"><i class="bi bi-chat-dots"></i><p>Choose a contact to start chatting.</p></div>
        </div>

        <!-- Attachment preview strip -->
        <div id="attach-preview" style="display:none;padding:6px 12px;background:var(--card-bg);border-top:1px solid var(--border);font-size:12px;display:none;align-items:center;gap:8px">
            <i class="bi bi-paperclip" style="color:var(--accent)"></i>
            <span id="attach-preview-name" style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>
            <button class="fume-btn" id="attach-clear" style="padding:2px 8px;font-size:11px">✕</button>
        </div>

        <div class="fume-chat-input">
            <label class="fume-btn" for="chat-file-input" id="btn-attach" title="Attach file" style="cursor:pointer;padding:7px 10px">
                <i class="bi bi-paperclip"></i>
            </label>
            <input type="file" id="chat-file-input" style="display:none" accept="image/*,video/*,.pdf,.zip,.rar,.7z,.txt,.doc,.docx,.xls,.xlsx">
            <input type="text" class="fume-input" id="chat-input" placeholder="Type a message..." disabled>
            <button class="fume-btn primary" id="chat-send" disabled><i class="bi bi-send"></i> Send</button>
        </div>
    </div>
</div>

${ctx.query.popup === '1' && ctx.query.with !== undefined
  ? html.raw(
      `<script nonce="${NONCE}">window.__chatSolo = true; window.__chatInitWith = ${phpJsonString(initWith)}; window.__chatInitName = ${phpJsonString(initName)};</script>\n`
    )
  : initWith !== ''
  ? html.raw(
      `<script nonce="${NONCE}">window.__chatInitWith = ${phpJsonString(initWith)}; window.__chatInitName = ${phpJsonString(initName)};</script>\n`
    )
  : ''}`,
  };
}

module.exports = { render };
