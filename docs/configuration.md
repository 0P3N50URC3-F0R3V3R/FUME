# Configuration

## Where things live

Both servers and both clients keep their data in a `data\` folder beside the program (the Electron client in development uses `client-electron\data`, the Node server `server-node\data`). A program never writes outside it, except game files in the install folders you choose.

| Variable | Program | Effect |
| --- | --- | --- |
| `DATA_DIR` | Node server, C# server, depot tools | Data folder of the server. |
| `FUME_DATA_DIR` | Electron client, C# client | Data folder of the client, including Electron's cache and cookies (`data\electron`). |
| `PORT` | servers | HTTP and WebSocket port (default 7070). The first command-line argument does the same. |
| `DISCOVERY_PORT` | servers | UDP port for "Find server" (default 47586). |
| `FUME_UPDATE_MODE`, `FUME_UPDATE_PRERELEASE` | servers | Override `update_mode` and `update_prerelease` from `config.json`. |
| `FUME_UPDATE_API` | all four | Base URL of the release API used by the updater ([updates.md](updates.md)). |
| `FUME_ANY_APPID` | tests only | Lets tests use any App ID. |
| `FUME_GH` | `scripts/release.ps1` | Path of `gh.exe`. |

### Server data folder

| Path | Content |
| --- | --- |
| `fume.db` | accounts, sessions, games, news, chat, saves index |
| `config.json` | server settings (below) |
| `depots\<appid>\` | one folder per game ([depots.md](depots.md)) |
| `attachments\` | chat attachments |
| `saves\` | players' saves kept on the server |
| `logs\server.log` | log (at 10 MB it becomes `server.log.1`); `logs\verify-<time>.txt` reports of the depot tools |

### Client data folder

| Path | Content |
| --- | --- |
| `fume.db` | the local account, library, friends, downloads, chat, notifications and all settings |
| `fume.log` | client log |
| `saves\<appid>\` | save backups |
| `games\<appid>\` | cached launch manifest, images and emulator settings of an installed game |
| `chat_attachments\`, `users\`, `sessions\`, `tmp\` | chat files, per-user files, UI sessions, scratch space |
| `electron\` | Electron's own state (Electron client only) |

## Server `config.json`

Created with defaults at the first start. Edit it with the server stopped, except `registration` and `lanChat`, which the admin page changes.

| Key | Default | Meaning |
| --- | --- | --- |
| `registration` | `open` | `open`, `approval` or `closed`. An unknown value closes registration. |
| `lanChat` | `true` | Allow chat logging and attachments without a server sign-in. |
| `discovery_port` | `47586` | UDP port answering "Find server". |
| `server_name` | none | Name shown by Find server. |
| `anonymous` | `lan` | Who may use the server without signing in: `lan`, `all` or `none`. An unknown value means `none`. |
| `trusted_proxy` | none | IP address, or array of them, of an HTTPS proxy on another machine. Its `X-Forwarded-For` then names the caller for limits and logs. A proxy on the server machine needs no entry. |
| `maintenance` | none | While set, game downloads answer 503 with this message. The console command `maintenance` writes it. |
| `log_level` | `info` | `error`, `warn`, `info` or `debug`. |
| `save_max_upload_mb` | `256` | Largest single server save. |
| `save_max_account_mb` | `1024` | Server saves per account. |
| `save_max_total_mb` | `20480` | Server saves, all accounts. |
| `attachment_max_total_mb` | `2048` | Chat attachment storage. |
| `update_mode` | `ask` | `auto`, `ask`, `ignore` or `off` ([updates.md](updates.md)). `FUME_UPDATE_MODE` overrides it. |
| `update_prerelease` | `0` | `1` offers pre-releases. `FUME_UPDATE_PRERELEASE` overrides it. |
| `server_id` | generated | Random 32-hex identity that lets clients recognise the server at any address. Do not copy it to another server. |

## Client settings

Settings are rows of the `app_settings` table (`key`, `value`), written by the Settings page through `POST /api/settings_save.php`, which accepts only these keys:

| Key | Meaning |
| --- | --- |
| `server_url` | `http://<server>:7070`. Changing it makes the client learn the new server's identity. |
| `language`, `ui_language` | interface language |
| `theme` | colour theme |
| `save_sync` | where save backups go: `local` (default), `server` or `both` |
| `read_only` | `1` for read-only mode (chosen on first start); a successful server sign-in sets it to `0` |
| `auto_sync` | sync games with the server automatically at startup when it is available |
| `cover_3d`, `notif_sound`, `bm_banner` | store and notification display options |
| `beacon_port`, `beacon_interval` | LAN presence and chat beacon (UDP, default port 47585) |
| `dev_mode`, `keepalive`, `auto_resume` | developer shortcuts; keep the server connection alive and reconnect; resume downloads by themselves when the connection returns |
| `close_behavior` (`tray` or `exit`), `game_start_action` (`nothing`, `minimize`, `tray`, `exit`), `remember_window`, `fume_overlay_hotkey` | window and tray behaviour |
| `gbe_listen_port`, `gbe_offline`, `gbe_disable_networking`, `gbe_disable_lobby_creation`, `gbe_disable_lan_only`, `gbe_disable_overlay`, `gbe_show_console`, `gbe_enable_account_avatar`, `gbe_new_app_ticket`, `gbe_gc_token`, `gbe_record_playtime`, `gbe_enable_voice_chat`, `gbe_overlay_hotkey`, `gbe_overlay_hook_delay`, `gbe_overlay_achievement_notif`, `gbe_overlay_friend_notif` | defaults for the optional emulator integration; the per-game editor overrides some of them |

Other keys the client stores itself: `install_locations` and `download_path` (install folders and the default), `server_id` and `server_id_url` (the pinned server identity), `session_user_id`, `sgdb_key` (online artwork key, never sent to a page), `shortcut_<appid>`, `save_paths_<appid>`, `store_cache_*` (offline store cache). The updater adds `update_mode` (`auto`, `ask`, `ignore`, `off`; default `ask`) and `update_prerelease` ([updates.md](updates.md)).

Install folders default to `C:\Games`. Game paths are stored as absolute paths, so moving the client folder does not move games.

## Ports

| Port | Protocol | Used by |
| --- | --- | --- |
| 7070 | TCP | server HTTP and WebSocket (`/ws`) |
| 47586 | UDP | server discovery (Find server) |
| 47585 | UDP | client LAN presence and chat |
| 47584 | UDP | optional emulator LAN traffic |

The clients open no TCP port. Server and client talk plain HTTP: use a trusted LAN or a VPN.
