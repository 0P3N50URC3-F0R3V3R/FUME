# FUME

FUME distributes games over a LAN. A server stores the games; players use a client to browse the store, install games, keep their saves, chat and see who is online. Windows only.

FUME is a tool for managing and sharing game files you already own. It contains no game content, and no game files, keys or cracks are distributed with it or through this repository. See the [disclaimer](#disclaimer).

## Features

- **Store (Black Market).** The server's catalogue with covers, screenshots, trailers, genres and descriptions. A game can be added to the library without downloading it.
- **Library.** Installed games with play time, favourites, categories, hidden games, desktop shortcuts, launch options and a **Refresh** that re-reads names, commands, save paths and art from the server.
- **Downloads with chunked depots.** Games are stored as hashed, zstd-compressed 8 MiB chunks. Players download chunks straight into the game folder: no unpacking step, no archive copy, resume after interruptions and restarts, **Verify files**, and updates that fetch only what changed. Legacy archive games (`.rar`, `.zip`, `.7z`) still work. See [docs/depots.md](docs/depots.md).
- **Saves.** After a game exits FUME backs up its save paths (the last 5 regular backups are kept), restores or exports them as a zip, and can mirror them to the server per account.
- **Chat, friends and LAN.** LAN presence and chat between clients, friends, attachments, notifications, and optional mirroring of chat to the server for admins.
- **Read-only mode.** A player can download games with only a local profile and connect to a server account later.
- **Server accounts and administration.** Registration that is open, approved by an admin or closed; roles; bans; news; chat moderation; broadcasts; game, image and build management, all from the client's **Admin** page.
- **Optional emulator integration.** If you supply the files of a compatible Steam-API LAN emulator, FUME writes per-game settings, copies the files next to a game that uses them and routes the emulator's chat, invites and presence into FUME. The emulator is a component you provide; the rest of FUME does not need it.
- **Depot locations.** Keep games on several drives of the server; a drive that is missing hides its games and loses nothing ([below](#depot-locations)).
- **Depot tools.** Verify and repair the server's depot collection, and extract a game from a depot folder, on the command line or in a window ([docs/depot-tools.md](docs/depot-tools.md)).
- **Updates.** Each program can check GitHub Releases at startup and update itself (modes Auto, Ask, Ignore, Off) ([docs/updates.md](docs/updates.md)).

## The programs

| Program | Folder | What it is |
| --- | --- | --- |
| Electron client | `client-electron/` | The player and admin application. Packaged as `dist\client`. |
| C# client | `client-cs/` | The same application on .NET and WebView2. Packaged as `dist\client-dotnet`. |
| Node server | `server-node/` | The server on Node.js. Packaged as `dist\server`, with its own `node.exe`. |
| C# server | `server-cs/` | The same server on .NET. Packaged as `dist\server-dotnet`. |
| Depot tools | `tools-cs/`, `server-node/tools/` | `fume-verify.exe`, `fume-extract.exe` and the window `FumeDepotTools.exe`. |

The two clients and the two servers are interchangeable ports of each other: they speak the same protocol and store data in the same format. Pick one client and one server. Details are in [docs/architecture.md](docs/architecture.md).

## Requirements

- Windows 10 or 11, x64.
- Players and admins: nothing to install for the packaged folders. The C# client needs the Microsoft Edge WebView2 runtime, which current Windows versions include; if it is missing, install it from https://developer.microsoft.com/microsoft-edge/webview2/.
- Building from source: Node.js 22.15 or later (23.8 or later on 23.x), the .NET 10 SDK and PowerShell 5.1; see [docs/building.md](docs/building.md).

## Quick start

### Server admins

1. Get a server folder: download `fume-server-node-<version>.zip` or `fume-server-dotnet-<version>.zip` from the GitHub Releases and extract it somewhere writable (not `Program Files`), or build it ([docs/building.md](docs/building.md)).
2. Run `start.bat` (Node server, port 7070; `start.bat 8080` for another port) or `FumeServer.exe` (C# server). Data goes to `data\` beside it.
3. Open the firewall for TCP 7070 and UDP 47586 ([below](#windows-firewall)).
4. Start a client, open **Server** in the side bar and press **Create account**. **On a new server the first account created is its admin**, so create yours before letting players in.

### Players

1. Extract `fume-client-electron-<version>.zip` or `fume-client-dotnet-<version>.zip` and run `FUME.exe`.
2. Register a local user. This account lives only on that client.
3. In **Settings**, enter the server URL (`http://<server>:7070`) or press **Find server**, then save.
4. Open the **Black Market**, add a game and press install. **Settings > Downloads** adds install folders and picks the default (`C:\Games`).
5. Server accounts are separate from the local one. A player needs one only if the admin gives them rights, enables server saves, or turns off LAN chat without a sign-in. The sign-in lasts 7 days and is stored encrypted for the Windows user.

## Tray icon

| Icon | Meaning |
|---|---|
| Red | a download or upload failed (until you open Downloads, or Admin, Uploads), or no server connection for 10 seconds |
| Green and blue in turn | a download or upload finished (until you open FUME) |
| Orange | downloading, verifying, unpacking, uploading, or queued |
| Blue | nothing going on |

A red dot on the icon means unread chat messages or invites. Finished and failed jobs also show a Windows notification; click it to open the list. Hovering shows what is running. The right-click menu shows up to five jobs with progress bars; they update when the menu is opened again.

The bell panel has **Clear all**, which empties the notification list.

## Folders and data

Everything a program writes besides game files is in its `data\` folder beside it. `DATA_DIR` (servers) and `FUME_DATA_DIR` (clients) move it. Settings live in the client's `fume.db` (`app_settings` table) and in the server's `data\config.json`. Game paths and install folders are stored as absolute paths, so moving the client folder does not move games. Full layout and every setting key: [docs/configuration.md](docs/configuration.md).

| Setting | Where | Notes |
| --- | --- | --- |
| Server URL, language, theme, install folders, save sync, emulator defaults | client **Settings** | stored in the client database |
| `registration`, `lanChat` | client **Admin** page | stored in `config.json` |
| `discovery_port`, `log_level`, `server_name`, `save_max_*_mb` | server `data\config.json` | edit with the server stopped |
| `PORT`, `DATA_DIR`, `DISCOVERY_PORT` | server environment | override the defaults |

**Server window.** The server logs to its window and to `data\logs\server.log`. Type commands into the window: `help` lists them (`status`, `games`, `users`, `approve`, `reject`, `ban`, `unban`, `admin`, `delete`, `import`, `storage`, `say`, `loglevel`, `stop`).

**Locked out?** On the server PC, in the server folder (works while the server runs; creates the account if it does not exist; with a password of at least 8 characters it also signs the account out everywhere):

    node.exe server.js --make-admin <username> [new-password]
    FumeServer.exe --make-admin <username> [new-password]

## Windows firewall

Run in an elevated prompt; adjust the ports if you changed them.

On the server:

    netsh advfirewall firewall add rule name="FUME server TCP 7070" dir=in action=allow protocol=TCP localport=7070
    netsh advfirewall firewall add rule name="FUME server discovery UDP 47586" dir=in action=allow protocol=UDP localport=47586

On each client (LAN presence and chat on 47585, optional emulator on 47584):

    netsh advfirewall firewall add rule name="FUME LAN UDP" dir=in action=allow protocol=UDP localport=47584,47585

The client opens no TCP port.

## Reaching the server from the internet

A VPN (Tailscale, Radmin, Hamachi, WireGuard) is the safe way: the server treats it as LAN. If you forward a port instead:

- Forward **TCP 7070 only**, never UDP 47586.
- The server speaks plain HTTP, so passwords and sign-ins can be read on the way. Put an HTTPS reverse proxy in front of it and give players the `https://` address. The proxy must forward WebSocket upgrades on `/ws` and add `X-Forwarded-For`; if it runs on another machine, list it in `trusted_proxy`.
- Make your admin account first: nobody outside the LAN can claim a new server.
- Callers from outside must sign in. Registration (`open`, `approval`, `closed`) applies to them as to the LAN, and a new server is `open`: set `approval` or `closed` before forwarding the port unless anyone may join. LAN means loopback, the private ranges, Tailscale (100.64/10), Hamachi (25/8) and Radmin (26/8).
- Connect once from mobile data and type `players` at the server: it must show a public address. If it shows a LAN address, your router or tunnel hides who is calling; set `"anonymous": "none"`. The same applies to any tunnel or proxy that does not send `X-Forwarded-For`. With `none`, make the first admin with `--make-admin`.
- Do not run the server as Administrator. A high port number only reduces noise.

## Administration

Everything is in the client's **Admin** page: Overview, Games, News, Players, Chat and Storage. Publishing a newer version of a game, and backing up and restoring depots: [docs/UPDATING-GAMES.md](docs/UPDATING-GAMES.md).

**Games.** **Add game** takes a game folder or a `.rar`, `.zip` or `.7z` file; an existing game gets new files in its editor. The admin PC splits the game into 8 MiB chunks, compresses them and sends only those the server lacks; an archive is first unpacked into the client's data folder, which needs room for it. Uploads run in the background, retry after connection problems and continue if you pick the same folder or file again after cancelling or restarting FUME. A new build flags an update on clients that installed the game from a build; clients that installed it from an archive are flagged only when the game's **Version** changes. Deleting a game removes its files from the server. A depot folder (`data\depots\<appid>\`) copied to a server is imported at start, by the console command `import` or by **Import depot folders**.

**Install steps** (*Install & Saves* tab) are a JSON array of at most 50 entries, run in order after install:

```json
[
  {"exe": "redist/vc_redist.x64.exe", "args": "/install /quiet /norestart", "elevate": true},
  {"exe": "redist/extra.msi", "args": "/qn", "optional": true}
]
```

- `exe`: relative path to an `.exe`, `.com`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.reg`, `.crt` or `.sh` inside the game folder; no `..`. `.ps1` runs with PowerShell (execution policy bypassed), `.reg` is imported with `reg import`, `.crt` goes to the current user's trusted root certificates (Windows asks the player; declining fails the step unless it is `optional`), `.sh` needs a program on the player's PC that opens it, such as Git Bash.
- `args`: passed as written (ignored for `.crt`); no silent switch is added. For `.bat` and `.cmd` they must not contain `& | < > ^ %` or line breaks.
- `optional`: a failure does not stop the install. `elevate`: ask for administrator rights; a `.reg` with `HKEY_LOCAL_MACHINE` keys needs it.
- Exit codes 0, 1638 and 3010 count as success; a step times out after 30 minutes. A retried install runs every step again, so steps must be safe to re-run.

**Save paths** are rows in the game editor. Tokens: `{install}`, `%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%`, `%DOCUMENTS%` and `%SAVEDGAMES%` (the player's real Documents and Saved Games folders, also when redirected). At most 50 paths per game; `*` and `?` are allowed within a name. The client refuses patterns that cover a whole root or a broad user folder. Stored as a JSON array:

```json
["%APPDATA%/MyGame/Saves", "%DOCUMENTS%/My Games/MyGame", "{install}/profiles/*.sav"]
```

**Saves.** Installing, updating and verifying never overwrite a save file the player changed. **Settings > Game Saves** chooses where backups go: on this PC (default), on the server, or both. The server keeps the newest and the one before for each account and game, within `save_max_upload_mb` (256), `save_max_account_mb` (1024) and `save_max_total_mb` (20480).

**Players.** Registration is `open`, `approval` or `closed`. Admins approve, reject, ban, unban and change roles; changes apply to open sessions at once. The last active admin cannot be banned or demoted. The server keeps the last 10,000 chat messages.

**Console.** The server window takes commands; type `help`. A signed-in admin runs the same commands from the client's **Console** page with `remote <command>`, such as `remote players` or `remote maintenance on Back at 8`. The client has commands of its own for games, downloads, friends, logs, updates and network checks. The remote console needs a running server: with the server down, use the server machine.

**Depth pictures (optional).** Covers tilt with a depth effect guessed from their colours. For a much better one, made by the Depth Anything V2 Small model (Apache-2.0) that comes with both servers, type `depth all` in the console or `remote depth all` in the client. It runs in the background on the CPU, about 1.5 s per game; `depth status` shows how far it is (the client's console follows it by itself while you stay on that page). Games that have a depth picture are skipped, also after their cover is replaced; `depth <appid> force` redoes one.

**Checking and repairing depots.** `fume-verify` (`list`, `scan`, `repair`), `fume-extract` and the window `FumeDepotTools.exe` sit in `tools\` of the server folders. `fume-verify repair` changes nothing on an extra depot location unless it is named with `--allow-location <path>`; the window asks instead. See [docs/depot-tools.md](docs/depot-tools.md).

### Depot locations

Games are stored in `data\depots` (location `main`). **Admin > Storage** adds folders on other drives of the server, and the server serves from all of them. **Add location** browses the server's drives or takes a typed path; a folder that does not exist is created if its drive exists, and a whole drive `E:\` becomes `E:\FUME-depots`. Depot folders already in it are imported. When two or more locations are available, **Add game** asks which one to use. A game stays there with all its later builds and images; there is no moving.

- One location per drive (two partitions count as two), and the drive of `data\depots` is taken.
- Refused: network drives and UNC paths; `Windows`, `Program Files`, `Program Files (x86)`, `ProgramData`, `Users`, `$Recycle.Bin` and `System Volume Information` on any drive, and everything inside them (Linux: the system folders and `/home`).
- `main` cannot be removed. Another location can be removed only when no game uses it; only its marker file is deleted.
- Each location holds a marker, `.fume-depot.json`, so another disk that takes the same drive letter is not mistaken for it. If a drive letter changed, add the folder again under its new path; the folder browser may show that drive as already taken, but typing the path works. If a disk was replaced, type the recorded path: the folder browser shows that drive as already taken. Its games are then listed again without their files: run `fume-verify scan`, and upload them again or restore the files.
- A folder with the marker of a server that is not this one (for example after a reinstall) can be added. Do not add a folder that another running server uses: that server loses it until it is added there again.

The server checks the drives every 30 seconds (`storage check` does it at once). While a drive is missing:

| Where | Its games |
| --- | --- |
| Black Market, and the Library of a player who has not installed them | hidden |
| Library, installed | listed and launch as usual |
| Admin game list | marked **Drive unavailable** |
| Download, verify, update | stop with "Game storage is unavailable"; downloaded data is kept and **Retry** continues |
| Upload, image change | refused with the same message; upload again once the drive is back |
| Delete game | refused, or an import would bring the game back with the drive |
| Metadata edit | saved to the database; `depot.<appid>.json` is rewritten when the drive returns |

Back up the extra locations together with `data\`.

Console commands, at the server window or with `remote` from the client (in the client's console `storage ...` is short for `remote storage ...`):

| Command | Does |
| --- | --- |
| `storage` | the locations with id, path, free space, state and number of games |
| `storage add <path>` | add a location; the rest of the line is the path, quotes optional |
| `storage remove <id>` | forget an unused location |
| `storage check` | check the drives now |

`depots` and `info` show the location of a game and whether it is unavailable, `delete` refuses an unavailable game and `depth` skips it.

**Upgrading.** Back up `data\fume.db` before upgrading to a server with depot locations. Never run an older `fume-verify`, `fume-extract` or `FumeDepotTools.exe` against an upgraded server: it looks for every game in `data\depots`, and its repair would hide the games on other drives. Never start a server on a copy of `data\` while its extra drives are connected: it would change the game files of the original server there.

## Updating FUME itself

Updates are never mandatory. On startup each program checks GitHub Releases according to its update mode: `off` (never by itself; **Check now** still works), `ignore` (checks silently, shows the version in Settings), `ask` (default: notifies and installs only when you agree) or `auto` (installs at startup and relaunches). Clients choose in **Settings > Updates** (Auto / Ask / Ignore / Off, plus **Include pre-releases**); servers read `update_mode` and `update_prerelease` from `config.json` or `FUME_UPDATE_MODE` and `FUME_UPDATE_PRERELEASE`. User data is never touched. Rules and the exact procedure: [docs/updates.md](docs/updates.md). Releases are made with [docs/releasing.md](docs/releasing.md).

## Building from source

A source checkout does not contain binaries. You need to supply `UnRAR.exe`, `7za.exe` and the optional emulator files yourself and put them where [docs/building.md](docs/building.md) says. Then:

    cd server-node && npm install
    cd ../client-electron && npm install && npm run rebuild
    cd .. && powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package.ps1

This produces `dist\server`, `dist\client`, `dist\server-dotnet` and `dist\client-dotnet`. Tests are described in [docs/testing.md](docs/testing.md).

## Documentation

| Page | Content |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | how the programs fit together |
| [docs/depots.md](docs/depots.md) | chunked depot format, archive games, quarantine layout |
| [docs/depot-tools.md](docs/depot-tools.md) | verify and extract tools, exit codes, NDJSON protocol |
| [docs/api.md](docs/api.md) | server, admin and client endpoints |
| [docs/configuration.md](docs/configuration.md) | settings, environment variables, data layout |
| [docs/building.md](docs/building.md) | building and packaging |
| [docs/testing.md](docs/testing.md) | test suites |
| [docs/releasing.md](docs/releasing.md) | versions, release assets, GitHub sync |
| [docs/updates.md](docs/updates.md) | updater contract |
| [docs/UPDATING-GAMES.md](docs/UPDATING-GAMES.md) | publishing a new game version, backing up depots |

## Known limitations

- Windows only.
- Server and client talk plain HTTP, so server passwords and sign-ins can be read by anyone who can sniff the network. Use a trusted LAN or a VPN.
- A failed extraction of an archive game can leave a partly filled game folder.
- Play time and automatic save backup only cover games started from FUME.
- The Electron client's `FUME.exe` is the unsigned Electron runtime, renamed; its icon and file properties are Electron's.

## License

GNU General Public License v3.0; see `LICENSE`.

## Disclaimer

FUME is software for distributing files between computers on a network you control. You supply your own game files; no game content, keys or protection-removal tools are included or distributed with this project, and nothing here is endorsed by or affiliated with any game publisher or storefront. You are responsible for having the right to copy and share every game you add to a server, and for complying with the licenses of the third-party components you supply (the archive tools and the optional emulator). The software is provided as is, without warranty.
