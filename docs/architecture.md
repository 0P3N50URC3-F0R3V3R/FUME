# Architecture

## Programs

FUME is a server that stores games and four programs built from two code bases that behave identically:

| Program | Folder | Stack | Role |
| --- | --- | --- | --- |
| Node server | `server-node/` | Node.js, Express, `better-sqlite3`, `ws` | Stores depots, news and accounts; serves clients over HTTP and WebSocket. |
| C# server | `server-cs/` | .NET 10, ASP.NET Core (Kestrel), `Microsoft.Data.Sqlite` | A port of the Node server. Same API, same data folder format. |
| Electron client | `client-electron/` | Electron, `better-sqlite3`, `ws` | The player and admin application. |
| C# client | `client-cs/` | .NET 10 WinForms and WebView2 | A port of the Electron client. Same pages, same local API, same data. |
| Depot tools | `tools-cs/` and `server-node/tools/` | Node single-executable builds and a WinForms window | Check, repair and extract server depots ([depot-tools.md](depot-tools.md)). |

A server and a client are chosen independently: either server works with either client, and the two client code bases and the two server code bases are meant to behave identically, so a fix lands in both. Server and clients should be updated together; the wire format has no version negotiation beyond the depot format's `v`.

```
                 HTTP + WebSocket (port 7070)               UDP 47586 discovery
 Client  ----------------------------------------->  Server  <--------  Client "Find server"
   |  \                                                |
   |   \ LAN presence and chat (UDP 47585)             +-- data\fume.db, depots\, saves\, attachments\
   |    +--------------------------------------> other clients
   +-- data\fume.db, games\, saves\
```

## Server

`server-node/server.js` starts `src/app.js`, which wires:

- **Public API** (`/api.php?action=...`): store list, manifests, build lists, chunks, news, login and registration. See [api.md](api.md).
- **Admin API** (`/admin/api`): game, build upload, image, news, account, settings and chat management. The role is read from the database on every request, so a demotion or ban applies at once.
- **WebSocket** (`/ws`): pushes the store and news, chat deletions and admin broadcasts.
- **Discovery**: a UDP responder that tells clients its HTTP port and `server_id`.
- **Depot storage** (`builds.js`, `depotfiles.js`, `depotmeta.js`): the chunked format of [depots.md](depots.md), with the database row of each game mirrored into `depot.<appid>.json`.
- **Accounts** (`users.js`): PBKDF2-hashed passwords, sessions as bearer tokens (seven days), roles `user` and `admin`, registration `open`, `approval` or `closed`. On a new server the first account becomes admin; `--make-admin` repairs lockouts.
- **Saves** (`usersaves.js`): per account and game, the newest and the one before, within configurable size limits.
- **Console** (`commands.js`): commands typed into the server window.

The server never unpacks or compresses a game. All data lives in one data folder ([configuration.md](configuration.md)).

## Client

The Electron client has a main process (`main.js`, `core/`, `net/`, `game/`) and renderer windows that show pages.

- **In-process web app.** Pages are rendered by the main process (`pages/`) and served over the custom `fume://app/` protocol with per-page CSP nonces; a page can never name a file path itself. The client opens no TCP port. The local API (`api/*.js`, [api.md](api.md)) is registered on the same router. The C# client does the same through WebView2's resource-request interception and embeds the same `www/assets`.
- **Local database** (`core/db.js`, `core/schema.js`): the local account, library, friends, LAN players, chat, notifications, downloads, per-game emulator settings and all settings in `fume.db`. The local account is separate from server accounts.
- **Server link** (`net/remote.js`): HTTP calls to the server, the `/ws` connection, an offline cache of the store, identity pinning (`server_id`) so a different machine at the same address is noticed, and an optional server account (`core/serveraccount.js`) whose token is stored encrypted for the Windows user (DPAPI).
- **Downloads** (`game/downloader.js`, `game/fetchbuild.js`, `game/chunks.js`): one download at a time, chunks fetched in parallel, hash-checked and written straight into the game folder; pause, resume and restart keep progress. Legacy archives are downloaded and extracted with the bundled UnRAR and 7-Zip.
- **Uploads** (`game/uploader.js`, `game/scan.js`, `game/scanner.js`): the admin PC scans a folder or archive, builds the chunks and sends only what the server lacks, in the background.
- **Library and launching** (`game/launcher.js`, `game/procmon.js`): launch commands from the cached manifest, play time, running state, desktop shortcuts, install steps.
- **Saves** (`game/saves.js`, `game/savesync.js`): after a game exits its save paths are backed up (last 5 regular backups), restorable from the game page, optionally mirrored to the server.
- **LAN features** (`net/beacon.js`, `core/chat.js`, `core/peers.js`): presence and chat between clients over UDP broadcast on port 47585, friends, and mirroring of chat to the server for admins.
- **Emulator integration** (`net/gbe.js`, `core/gbe_settings.js`, `core/gbe_events.js`): an optional component. If the user supplies the emulator files, FUME writes the per-game settings and copies the files next to a game that uses them; chat, invites and presence from the emulator are routed into FUME. Nothing is required for the rest of FUME to work.
- **Admin pages** (`pages/admin.js`, `www/assets/js/admin*.js`): all server administration, using the admin proxy endpoints so the page never holds the server token.

## Data flow of a game

1. An admin picks a folder or archive in **Add game**. The client scans it, cuts files into 8 MiB chunks, compresses and hashes them and uploads the missing ones, then posts the build list.
2. The server verifies the list and switches the game to the new build atomically. Connected clients receive the new store over WebSocket.
3. A player adds the game to the library and installs it. The client fetches the build list and the chunks it needs, writes them into the chosen install folder and runs the install steps.
4. Launching uses the manifest's commands. When the game exits the saves are backed up.
5. A new build flags an update on clients that installed from a build; only differing chunks are fetched.

## Safety rules the code follows

- Server-supplied paths and sizes are untrusted: every path must resolve inside the game folder; a chunk may not decompress past 8 MiB.
- Uploaded files share the admin origin and are served with `nosniff` and a sandbox CSP so they never run as active content.
- In Electron, recursive `fs.rm` follows junctions, so removals go through `core/saferemove`; game files are handled with `original-fs` because the normal `fs` treats `.asar` as a folder.
- Saves a player changed are never overwritten by installs, updates or verification.
- Updates ([updates.md](updates.md)) verify a SHA-256 before applying and never touch `data\`.

## Known limitations

- Windows only. Server and client talk plain HTTP, so use a trusted LAN or VPN.
- `FUME.exe` of the Electron client is the unsigned Electron runtime, renamed.
- Play time and automatic save backup only cover games started from FUME.
- A failed extraction of a legacy archive can leave a partly filled game folder.
