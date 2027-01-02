# API reference

Three interfaces exist:

1. the **server's public API** that clients call over HTTP and WebSocket;
2. the server's **admin API** under `/admin/api`;
3. the **client's local API**, `/api/*.php`, which the client's own pages call in-process.

The Node server and the C# server implement 1 and 2 identically. The Electron client and the C# client implement 3 identically. All JSON replies carry `success` (true or false) and, on failure, `error`.

## 1. Server public API

Base URL `http://<server>:7070`. A caller outside the LAN (or any caller when `anonymous` is `none`) must send a sign-in for everything but `ping`, `login`, `register`, `session`, `logout` and depot images (600 a minute per outside address); otherwise 401 `Sign in required`. A request carrying `X-Forwarded-For` or `Forwarded` counts as outside. `ping` then adds `sign_in: true`, and clients attach their token only in that case. Authenticated calls send `Authorization: Bearer <token>`, the token from `login`. Request bodies are JSON (or form encoded) of at most 64 KB.

### `/api.php?action=<name>` (also `/api/<name>`)

| Action | Method | Params | Result |
| --- | --- | --- | --- |
| `ping` | GET | | `{success, status:"ok", app:"FUME", version, time, node, server_id, lan_chat}` |
| `store`, `depot_list` | GET | | `{success, games:[...], depots:[...], unavailable:[appid, ...]}`: active games, without those on a missing drive; `unavailable` lists the App IDs of all games there |
| `depot_info` | GET | `appid` | `{success, depot}`; 404 if unknown |
| `depot_settings` | GET | `appid` | launch commands, emulator settings, creators, collection, engine, images |
| `manifest` | GET | `appid` | the game's launch manifest with images and edited files; active games only |
| `filelist` | GET | `appid` | the current build list ([depots.md](depots.md)); 404 without a build |
| `chunk` | GET | `appid`, `hash` (64 hex) | one stored chunk as `application/octet-stream` |
| `download` | GET | `appid` | the archive of an archive game, with `Range` support |
| `news` | GET | `limit` (max 100, default 20), `offset` | `{success, news:[...]}` published news |
| `register` | POST | `username`, `password` (at least 8), `email?` | `{success}`; the first account on a new server returns `role:"admin"`; `pending:true` under `approval` |
| `login` | POST | `username`, `password` | `{success, token, user:{id, username, role}}` |
| `session` | GET | bearer | `{success, user:{username, role}}`; 401 if not signed in |
| `logout` | POST | bearer | `{success}` |

While the drive of a game's depot location is missing, `filelist`, `chunk`, `download` and the game's images answer 503 `{success:false, unavailable:true, error:"Game storage is unavailable"}`; `manifest` keeps working.

Login and registration are rate limited per address; repeated failed logins for a name are delayed (HTTP 429 with a retry hint).

### Other public endpoints

| Endpoint | Method | Description |
| --- | --- | --- |
| `/data/depots/<appid>/images/<file>` | GET | An image or `trailer.mp4` of an active game. |
| `/api/chat_message` | POST | Mirror a chat message to the server log: `message` (4000 chars), `client_id`, `from_steam_id`, `from_name`, `to_steam_id`, `attachment_url`, `attachment_name`. Needs a bearer token unless `lanChat` is on. |
| `/api/attachment` | POST | Multipart: file part `file` (at most 50 MB), field `uploader`. Returns `{success, url}`. Same access rule as chat messages. |
| `/attachments/<name>` | GET | A stored chat attachment. |
| `/api/saves/<appid>` | GET | Player's server saves: `{success, current, previous}` with `id`, `size`, `created_at`. Bearer required. |
| `/api/saves/<appid>/data?which=current\|previous` | GET | The save file. |
| `/api/saves/<appid>` | PUT | Upload a save (raw body); the server keeps the newest and the one before. Limits come from `save_max_*_mb`. |

### WebSocket `/ws`

A client signed in to the server sends `Authorization: Bearer <token>` with the handshake; a missing or invalid token leaves the connection anonymous, and an anonymous connection from outside the LAN is refused. One address holds at most 32 connections; a ban, sign-out or expired session closes the account's connections within 30 seconds.

Same origin only. The server sends `{type, data, ts}` messages:

| Type | Data |
| --- | --- |
| `store` | active games, without those on a missing drive (sent on connect and after every change); the message also has `unavailable:[appid, ...]` beside `data`, as in `depot_list` |
| `news` | latest 20 published news items (on connect and on change) |
| `chat_delete` | `{client_id, from_steam_id}` when an admin deletes a message |
| `server_broadcast` | `{message, timestamp}` from the admin broadcast |

### LAN discovery (UDP)

A client sends `{"type":"fume_probe","v":1}` to the server's discovery port (default 47586). The server answers `{"type":"fume_server","v":1,"port":<http port>,"name":"<server_name>","server_id":"<id>"}`. Probes are limited to 512 bytes and replies are rate limited per address.

## 2. Server admin API

Base `/admin/api`. Every request needs `Authorization: Bearer <token>` of an account whose role is `admin`, checked on every request. Errors: 401 `Sign in required`, 403 `Admin rights required`. Bodies are JSON of at most 10 MB unless stated. `:appid` accepts letters, digits, `_` and `-`.

### Console

`POST /admin/api/console` with `{line}` runs one console command and returns `{success, output}`. Commands take turns with those typed at the server. `line` must be a single line (400 otherwise). Remote `stop` and `update install` need a trailing `yes`. The log records the admin's name, the command and its first argument. `help` lists the commands.

`GET /admin/api/uploadrules` returns `{success, folders, only, files}`: what an admin's client refuses to upload. `folders` are blocked with everything inside, `only` as the picked folder itself, `files` are name patterns. `PUT` takes the three lists, or `{reset: true}` for the defaults.

While the server is in maintenance (`maintenance on`), the `manifest`, `filelist`, `chunk` and `download` actions answer 503 `{success:false, maintenance:true, error}`.

### Games

| Method and path | Params | Result |
| --- | --- | --- |
| `GET /depots` | | `{success, depots:[...]}` all games including hidden, each with `location_id` (`main` or the id of a depot location) and `available` |
| `POST /depots` | `appid`, `name`, optional `version`, `description`, `dev`, `genre`, `release_year`, `is_active` (0 or 1), `location_id` (default `main`) | `{success}`; 400 for an unknown location, 503 for an unavailable one. `appid` is a number or `PREFIX_number`; two ids differing only in case are refused |
| `PUT /depots/:appid` | any of `name`, `version`, `description`, `dev`, `genre`, `release_year`, `launch_commands_json`, `gbe_settings_path`, `gbe_listen_port`, `gbe_offline`, `multiplayer`, `multiplayer_type`, `creators`, `collection`, `engine`, `is_active`, `install_steps_json`, `save_paths_json`, `nemir_settings_path` | `{success}`; JSON fields are validated |
| `DELETE /depots/:appid` | | `{success, warning?}`: removes the row and the depot files |
| `POST /depots/import` | | `{success, imported:[...], skipped:[{folder, reason}]}`: imports copied depot folders |
| `GET /depots/:appid/files` | | `{success, files:[{path, content}]}` edited files |
| `PUT /depots/:appid/files` | `path`, `content` | `{success}`; path ends in `.ini`, `.json`, `.txt`, `.cfg`, `.bat` or `.cmd` |
| `DELETE /depots/:appid/files` | `path` | `{success}` |
| `GET /depots/:appid/ignorelists` | | `{success, lists:[{name, rules}]}` saved upload ignore lists |
| `PUT /depots/:appid/ignorelists` | `name`, `rules` | `{success}`; creates or overwrites (names compare case-insensitively) |
| `DELETE /depots/:appid/ignorelists` | `name` | `{success}` |
| `POST /depots/:appid/chunks/missing` | `hashes` (at most 5000) | `{success, missing:[...], have:{hash:[size, zstd]}}` |
| `PUT /depots/:appid/chunks/:hash?zstd=0\|1` | raw chunk body (at most 8 MiB) | `{success, stored:[size, zstd]}`; 422 when it does not match its hash |
| `POST /depots/:appid/build` | raw build list (octet-stream, at most 64 MiB) | `{success, build}`; 409 `{missing:[...]}` when chunks are absent |
| `POST /depots/:appid/images/:type` | multipart file `image` | `{success, filename, url}` |
| `GET /depots/:appid/images/:type` | | the image file (also of a hidden game) |
| `DELETE /depots/:appid/images/:type` | | `{success}` |
| `POST /depots/:appid/trailer` | `url` | `{success, url}`: the server fetches a Steam trailer (steamstatic.com HLS stream only) with `ffmpeg.exe` and stores it as `trailer.mp4`; 409 while one is running |

Image `:type` is one of `icon`, `cover`, `background`, `logo`, `banner`, `depth`, `screenshot1` to `screenshot6`, `trailer`.

While the drive of a game is missing, every request that needs its files answers the same 503 with `unavailable:true` as the public API. That includes `DELETE /depots/:appid`; `PUT /depots/:appid` still works.

### Depot locations

| Method and path | Params | Result |
| --- | --- | --- |
| `GET /storage` | | `{success, locations:[{id, path, available, free, total, games}]}`; `main` comes first, `free` and `total` are bytes, or null while unavailable |
| `POST /storage/browse` | `path` (empty for the drives) | `{success, path, entries:[{name, path, blocked, taken}]}`: the folders in `path`. `blocked`: cannot hold depots; `taken`: on a drive that has a location |
| `POST /storage` | `path` | `{success, location, imported:[...], skipped:[{folder, reason}]}`: adds a location, or points a known one that is unavailable to its new path, and imports the depot folders in it |
| `DELETE /storage/:id` | | `{success}`; refused for `main` and while games use the location. Only the marker file is deleted |

Refusals answer HTTP 200 with `success:false` and `error`.

### News

| Method and path | Params | Result |
| --- | --- | --- |
| `GET /news` | | all news, including drafts |
| `POST /news` | `title`, `body`, `is_published` | `{success, id}` |
| `PUT /news/:id` | `title?`, `body?`, `is_published?` | `{success}` |
| `DELETE /news/:id` | | `{success}` |

### Accounts

| Method and path | Params | Result |
| --- | --- | --- |
| `GET /users` | | `{success, users:[{id, username, email, steam_id, is_banned, register_date, last_login, role, status}]}` |
| `POST /users/:id/approve`, `/reject` | | `{success}`; only for `pending` accounts; reject also removes the account's saves |
| `PUT /users/:id/role` | `role` (`admin` or `user`) | `{success}` |
| `POST /users/:id/ban`, `/unban` | | `{success}` |

The last active admin cannot be banned or demoted.

### Settings, chat and broadcast

| Method and path | Params | Result |
| --- | --- | --- |
| `GET /settings` | | `{success, registration, lanChat}` |
| `PUT /settings` | `registration` (`open`, `approval`, `closed`) and/or `lanChat` (boolean) | the new settings |
| `GET /messages` | | the newest 500 chat messages |
| `PUT /messages/:id` | `message` | `{success}` |
| `DELETE /messages/:id` | | `{success}`; pushes `chat_delete` |
| `DELETE /messages` | | `{success, count}` |
| `GET /attachments` | | the newest 500 attachments |
| `DELETE /attachments/:id` | | `{success}` |
| `DELETE /attachments` | | `{success, count}` |
| `POST /broadcast` | `message` | `{success, sent}`: pushes `server_broadcast` to all connected clients |

Server update endpoints (`GET /admin/api/update`, `POST /admin/api/update/check`, `POST /admin/api/update/install`) are described in [updates.md](updates.md).

## 3. Client local API

The client serves its pages and `/api/*.php` in-process (`fume://app/` in the Electron client, an equivalent virtual origin in the C# client); it opens no TCP port. Calls need the signed-in local account; without it they answer HTTP 401 `{"success":false,"error":"Not authenticated"}`, except where noted. Most endpoints accept any method; those that change data require POST (405 `POST required` otherwise). Bodies are form encoded, JSON or multipart.

### Settings and account

| Endpoint | Method | Params | Result |
| --- | --- | --- | --- |
| `app_setting.php` | GET | `key` | `{key, value}` (no sign-in needed; non-sensitive reads) |
| `settings_save.php` | POST | any [setting keys](configuration.md) | `{success}`; `server_url` must start with `http://` or `https://` |
| `me.php` | GET | | the active user's `steam_id` |
| `profile_update.php` | POST | profile fields, `steam_id`, multipart `avatar` | `{success, avatar?}` |
| `server_account.php` | GET | | `{success, ...status}` of the server account (signed in, role, ...) |
| `server_account.php` | POST | `action` = `login`, `register` or `logout`; `username`, `password` | status, or `{success:false, error}`; `pending:true` when approval is needed |
| `server_switch.php` | GET / POST | `url` | known servers / switch to one |
| `server_identity.php` | POST | `action=trust`, `seen` | trust a changed server identity; 409 if `seen` is stale |
| `server_status.php` | GET | | `{success, online, version, latency_ms}` |
| `server_news.php` | GET | | `{success, news}` |
| `discover.php` | GET | | `{success, servers:[{url, name}]}` found by UDP discovery |
| `locations.php` | GET | `appid?` | install folders, and with `appid` what installing it needs in each |
| `locations.php` | POST | `action` = `remove` or `default`, `path` | `{success}` |
| `logs_tail.php` | GET | `lines` (50 to 2000) | `{success, lines, total}` |
| `exit.php` | POST | | `{success}`, then the app quits |

### Library and store

| Endpoint | Method | Params | Result |
| --- | --- | --- | --- |
| `games.php` | GET | `show_hidden=1`, `appid?` | `{success, games:[...]}` the library |
| `installed_games.php` | GET | | `{games}` |
| `store_list.php` | GET | | `{success, online, games, stale?}` from the server, or the offline cache |
| `store_detail.php` | GET | `appid` | `{success, game}` |
| `game_add.php` | POST | `appid` | `{success, added}`: add to the library without downloading |
| `game_hide.php` | POST | `appid`, `hidden` | `{success}` |
| `game_meta.php` | POST | `appid`, `favorite` or `category` | `{success}` |
| `game_settings.php` | GET | `appid` | `{success, local, server, overrides, globals, launch_options?}` |
| `game_settings.php` | POST | `appid`, `launch_preset`, `extra_args`, `dlc_enabled`, `gbe_listen_port`, `gbe_offline`, `disable_overlay`, `overrides` (object of setting names and string values; omitted keeps the saved ones) | `{success}` |
| `game_identity.php` | GET / POST | `appid`; POST `action=reset` or identity values | identity pair |
| `game_shortcut.php` | POST | `appid`, `index?` | `{success, ...}` creates a desktop shortcut |
| `game_folder.php` | POST | `appid` | opens the install folder |
| `game_uninstall.php` | POST | `appid` | `{success}` cancels its downloads and removes the library entry and its emulator settings (files stay) |
| `game_delete.php` | POST | `appid` | `{success, files_deleted, path, refused?}` deletes the installed files |
| `launch.php` | POST | `appid`, `command_index?` | `{success, primary, message}` |
| `game_running.php` | GET | `appid` | `{running}` |
| `game_stop.php` | POST | `appid` | `{success}` |
| `sync_games.php` | GET | `appid?` | `{success, new_available, installed, total_remote, updates}` |
| `refresh_library.php` | POST | | `{success, ...}` re-reads name, version, commands, save paths, settings files and art of installed games |
| `cache_metadata.php` | GET | `appid?` | `{success, cached, errors, total}` caches artwork |
| `saves.php` | GET | `appid`, `action=server?` | `{success, ...}` list of backups or server save status |
| `saves.php` | POST | `appid`, `action` = `list`, `backup`, `restore` (`name`), `keep`, `upload`, `server_restore` (`which`), `server` | `{success, ...}`; restore, upload and server restore need the game closed |

### Downloads

| Endpoint | Method | Params | Result |
| --- | --- | --- | --- |
| `download.php` | POST | `appid`, `location?`, `shortcut?`, `verify?` | `{success, download_id}`; 423 while the game runs. `verify` fetches missing and damaged files again |
| `download_control.php` | POST | `id`, `action` = `pause`, `resume`, `cancel`, `retry` | `{success}` |
| `download_progress.php` | GET | | `{downloads:[...], ts}` active and recently failed downloads |
| `downloads_clear.php` | POST | | `{success}` clears finished entries |

### Social and chat

| Endpoint | Method | Params | Result |
| --- | --- | --- | --- |
| `players.php` | GET | | `{success, players, now}` LAN players seen in the last 30 s |
| `friends_list.php` | GET | | `{success, friends, lan}` |
| `friend_add.php` | POST | `steam_id`, `display_name` | `{success}` |
| `friend_pin.php` | POST | `steam_id`, `pinned` | `{success}` |
| `friend_remove.php` | POST | `steam_id` | `{success, removed}` |
| `chat_send.php` | POST | `message`, `to_steam_id?` (empty = LAN broadcast), multipart `attachment` (at most 50 MB) | `{success, id, timestamp, from_name}` |
| `chat_stream.php` | GET | `since`, `with?` | `{messages, since}` newest 100, oldest first |
| `chat_unread.php` | GET / POST | `with?` | GET `{success, unread, by}`; POST marks read |
| `chat_delete.php` | any | `id` | `{ok}` |
| `chat_attachment.php` | GET | `id` | the attachment (redirect or file) |
| `notif_count.php` | GET | | `{unread}` |
| `notif_recent.php` | GET | | `{success, notifications}` last 20, marks nothing read |
| `notif_stream.php` | GET | | `{notifications}` drains and marks read |
| `gbe_event.php` | POST | | internal; emulator events |

### Diagnostics

| Endpoint | Method | Params | Result |
| --- | --- | --- | --- |
| `ping.php` | POST | `target`: IPv4 address or the name of a LAN player | `{success, ip, sent, received, min, avg, max}` in ms; 400 `Unknown target` |
| `netdiag.php` | GET | | `{success, addresses, server:{url, online, latency_ms}, discovered, players}` |

### Admin proxy

The page never holds the server token; these endpoints forward to the server's admin API using the signed-in server account. They need POST and a signed-in server account (401 `Sign in to the server first`).

| Endpoint | Params | Result |
| --- | --- | --- |
| `admin.php` | `method`, `path` (below `/admin/api/`), `body?` | the server's reply, status included; `502` if unreachable |
| `admin_image.php` | multipart `image`, `appid`, `type` | forwards an image (at most 20 MB) or trailer (at most 500 MB) upload |
| `admin_artwork.php` | `action` = `status`, `key`, `search`, `images`, `details`, `apply`, ... | online artwork lookup; the key stays in the client |
| `admin_upload.php` | GET, or POST `appid` (cancel) / `clear` | `{success, uploads:[...]}` state of background game uploads |
| `admin_download.php` | GET `appid`+`type` or `url` | bytes of a server image or an online picture for "save to disk" |

### Push events

The client pushes these to its pages: `chat`, `chat_delete {id}`, `notification {id, type, data, timestamp}`, `gbe_chat`, `gbe_invite`, `gbe_peer_update`, and `update {state, pct, error}` ([updates.md](updates.md)).

### Updater endpoints

`GET update_status.php`, `POST update_check.php` and `POST update_install.php` are specified in [updates.md](updates.md).

`POST /api.php?action=username_check` with `{username}` answers `{success, taken}` without a sign-in. A caller from outside the LAN gets `Registration closed` when the server takes no registrations.
