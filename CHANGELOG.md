# Changelog

All four programs (Electron client, C# client, Node server, C# server) share one version number.

## 0.19.1 - 2027-01-02

Both clients.

### Fixed

- A download that keeps retrying (auto resume on) no longer shows a count past its maximum, such as "16/8"; it shows the attempt number.

## 0.19.0 - 2027-01-02

Both clients.

### Added

- Tray: orange while something is downloading or uploading, green and blue in turn when it finished, red when it failed or the server cannot be reached, with a Windows notification for finished and failed jobs.
- Tray tooltip with current progress and queue; progress bars in the right-click menu.
- "Clear all" in the bell panel.

### Changed

- Unread chat messages and invites are a red dot on the tray icon. The red flash for unread notifications and the green icon for a hidden window are gone.

## 0.18.0 - 2027-01-02

Back up the server's `data\fume.db` before upgrading. Never run a `fume-verify`, `fume-extract` or `FumeDepotTools.exe` older than this release against an upgraded server: it looks for every game in the main depot folder, and its repair would hide the games on other drives.

### Added

- Depot locations: game depots can be kept on other drives of the server. Admin, Storage tab lists, adds (with a browser of the server's drives) and removes them; Add game asks for the location when two or more are available. Both servers and both clients.
- A game on a missing drive is hidden from the Black Market, and from the Library unless it is installed; downloads of it stop with "Game storage is unavailable" and continue with Retry once the drive is back; uploads and image changes are refused.
- Console: `storage`, `storage add`, `storage remove`, `storage check`.
- Depot tools work across the locations. `fume-verify repair` changes an extra location only with `--allow-location` (the window asks); new finding `storage-unavailable`.

## 0.17.9 - 2026-12-30

### Added

- Exiting while an upload or a download is running or waiting asks first. Closing to the tray does not ask: both keep running. "Exit FUME" on game start hides to the tray instead while either runs.
- The bottom bar shows the running upload on every page, for a signed-in admin. It opens Admin, Uploads.

## 0.17.8 - 2026-12-30

### Added

- Black Market and library search also find games by App ID.

## 0.17.7 - 2026-12-30

### Added

- Admin: Collections tab. Create, rename, merge and delete collections; drag games in, out and between them.
- Black Market: Collection dropdown. A picked collection replaces the search and genre filters until it is set back to Off.

### Changed

- Black Market: the genre buttons are now a Genre dropdown.

## 0.17.6 - 2026-12-30

### Added

- Admin game list: Name, Genre and Collection can be edited in place. Each row has Save; Save all saves the changed rows of the current page, or of all filtered results while searching. Unsaved edits are kept while the program runs.
- Admin game list: Collection column, also searched.

## 0.17.5 - 2026-12-30

### Changed

- Game page: with no screenshots or trailers, the description fills the column left of the cover instead of starting below it. Both clients.

## 0.17.4 - 2026-12-29

### Added

- Console: the up and down arrow keys recall the last 15 commands. Commands with a password are not kept. Both clients.

## 0.17.3 - 2026-12-28

### Fixed

- Config files that are not UTF-8 (ANSI files such as some `codex.ini`, and UTF-16 with a byte order mark) can be edited in the admin scan. On install they are written back in their own encoding. Admins and players need this version; servers need no update.

## 0.17.2 - 2026-12-28

### Changed

- The **Registration** setting applies to callers from outside the LAN too. With **Open** their accounts work at once; before, they always waited for an admin. A server reachable from the internet that is **Open** now lets anyone join: choose **Requires approval** or **Closed** if that is not wanted. Servers must be updated; clients need no update.

## 0.17.1 - 2026-12-28

### Fixed

- A player profile address (`fume://player?sid=…`), and every link that opens a profile in the main window, showed the library in the Electron client.
- Console commands keep running when you switch to another page, and their output is there when you come back. Before, the output was lost and a followed `depth` or `verify` job was no longer followed.

## 0.17.0 - 2026-12-27

### Changed

- `depth all` works on a new server install with nothing to set up: the model and the program that runs it (`tools\fume-depth.exe`) come with both servers. No Python, no download. The pictures are the same as before.
- The server download is larger, mostly the 99 MB model.
- `tools\depth-setup.bat` is gone. A server upgraded from an older version keeps `tools\fume-depth.py`, `tools\depth-setup.bat` and `tools\depth\`; all can be deleted.

## 0.16.0 - 2026-12-27

### Added

- Game scan lists `.ps1`, `.reg`, `.crt` and `.sh` files next to `.exe`, `.bat` and `.cmd`. They start as **Ignore** and can be picked as Launch or Install step.
  - `.ps1` runs with PowerShell (execution policy bypassed), `.reg` is imported with `reg import`, `.crt` is added to the current user's trusted root certificates (Windows asks the player to confirm).
  - `.sh` is opened with whatever the player's PC associates with it, such as Git Bash. Windows has no interpreter of its own.
  - Players need this version: older clients fail install steps of the new types.

### Fixed

- Uninstalling a game with many files no longer freezes the client. The files are deleted in the background, several at a time; meanwhile that game cannot be started or downloaded.

## 0.15.4 - 2026-12-27

### Changed

- Downloads fetch 8 chunks at a time instead of 4. Games with many small files download about twice as fast over a connection with latency.

## 0.15.3 - 2026-12-27

### Added

- Uploads page: **Auto remove finished from list**. Takes off uploads that were published automatically and without errors; everything else stays.

### Changed

- Folder uploads: **Scan** (and in Edit game the upload and rescan buttons) are above the ignore list, so a long list does not have to be scrolled past.

### Fixed

- Console: `remote depth` and `remote verify` only showed that the job started. The console now follows the job and prints its progress and final summary.

## 0.15.2 - 2026-12-26

### Added

- Ignore list for folder uploads: leave files and folders out with `*` and `?` rules or by ticking them, when adding a game and when uploading a new build. Lists are saved per game on the server (several named lists per game). Needs client and server updated to save lists.

### Changed

- Add game wizard: after picking a folder, press **Scan** (the ignore list comes first).

## 0.15.1 - 2026-12-26

### Fixed

- Add game wizard: scan results and the notes under each program were English in the Hungarian interface.

## 0.15.0 - 2026-12-26

### Added

- Windows taskbar: the FUME icon shows a progress bar for the download in progress (per game, not the whole queue).

### Changed

- Download, update and verify add to the queue and leave you on the current page.

### Fixed

- Sign-in and first-start pages were never translated.
- Many texts that stayed English in the Hungarian interface (downloads, notifications, game properties, saves, settings dialogs, admin, error messages, tray Profile entry).

## 0.14.2 - 2026-12-26

### Fixed

- Profile tab: Appearance, Notifications and their Save button line up with the profile's right column.

## 0.14.1 - 2026-12-26

### Changed

- Settings tabs are now ordered General, Profile, Emulator, Network, Updates.
- Settings opens on the General tab; Profile opens on the Profile tab.
- The tray menu has a Profile entry.

## 0.14.0 - 2026-12-26

### Changed

- Settings and Profile are one page with tabs down the left: Profile, Emulator, Network, General, Updates.

### Added

- The client checks a new account's name against the server. A name that is already taken there needs its password or another name; if the server is added later, a warning offers to sign in.
- A game's Properties can override the emulator settings for that game alone: persona (names, Steam ID, Epic IDs, language), network, Goldberg and overlay options. A field left on "Global" or empty follows Settings and the profile. Nemirtingas and SmartSteamEmu are given the same player.
- Upload rules (Server admin > Upload rules): folders and file names that the admin clients refuse to upload or scan. Windows and system folders are listed by default; a drive root and the Windows folder are always refused. Needs a server of this version; with an older one only those two apply.
- Client console: a server admin types server commands (`depth`, `users`, `maintenance`, ...) without `remote`, and `help` lists them. Where a name is also a client command, `remote` still picks the server one. `stop` and `exit` always need `remote`.

## 0.13.3 - 2026-12-25

### Added

- Settings: choose the start page (Library, Black Market, Community, Friends, Chat or Downloads) shown when the client opens and after signing in.

## 0.13.2 - 2026-12-25

### Fixed

- The cover on a game's page now uses the game's depth picture, as the covers in the grids do. Installed games with no cached depth picture use the server's.

## 0.13.1 - 2026-12-24

### Fixed

- The tilt effect read depth pictures the wrong way round. Black is now near, white is far; hand-made depth pictures follow the same rule.

## 0.13.0 - 2026-12-24

### Added

- Server console: `depth all` makes a depth picture from every cover that has none, for a better tilt effect (`depth <appid> force` redoes one). Optional: run `tools\depth-setup.bat` on the server once; it needs Python 3.10 or newer and downloads a 99 MB model.

### Fixed

- Wrong passwords from one outside network no longer lock the account for players signing in from others.
- `passwd` takes a user name with spaces in quotes.
- Client: from outside the server's network, the Store says that the server needs a sign-in instead of showing it as offline.
- Client: **Create a new account** on first start also makes the account on a server that wants a sign-in, where it waits for an admin's approval.
- Client: a server address typed with backslashes works.

## 0.12.0 - 2026-12-24

### Added

- **Remote console:** a signed-in admin runs any server command from the client's Console page with `remote <command>`.
- Server console: `list`, `depots`, `info`, `hide`, `show`, `passwd`, `news`, `update`, `netdiag`, `players`, `kick`, `maintenance` and `verify`.
- Client console: `list`, `verify`, `downloads`, `friends`, `logs`, `update`, `ping` and `netdiag`.
- **Maintenance mode** pauses game downloads and shows players the reason.

### Changed

- A signed-in client identifies itself on its live connection to the server, so `players` can name it.
- **A server reached from outside the LAN asks for a sign-in**, also for the store and downloads; `anonymous` in `config.json` changes this. Accounts registered from outside wait for an admin. Read-only clients can no longer download over the internet by default.
- Stopping a server remotely needs `stop yes`.

### Security

- Anonymous callers from the internet could read the store, download games, post chat and upload attachments, and register the first (admin) account on a new server.
- User names can no longer hold control characters, and console replies strip them.
- Only uploaded attachments are served; live connections are capped and dead ones dropped; discovery answers the LAN only.
- Failed sign-ins are logged with the address; strangers can no longer lock an account for LAN users.
- Outsiders get few registrations, half the approval queue, a limited share of connections and of game images.
- A banned or signed-out account loses its live connection.
- A client whose session has ended signs in again by itself also when only the store, downloads or the live connection notice.

## 0.11.0 - 2026-12-22

### Added

- Read-only mode, chosen on first start: a local profile downloads games without a server account. Friends, chat, community and cloud saves are off; LAN play works as before. **Connect to server** on the Profile page ends it.

### Fixed

- Admin, Uploads: clearing the queue now also removes failed, cancelled and checked uploads. The button is now **Clear finished**.

## 0.10.3 - 2026-12-22

### Fixed

- Sample news a server admin had deleted no longer comes back after a server restart.

## 0.10.2 - 2026-12-22

### Fixed

- A client talking to an older server says so plainly on the player list and tool type.
- A game marked as a tool is listed as one in the library after a sync.
- C# client: the **Automatic** language follows the Windows language.

## 0.10.1 - 2026-12-22

### Changed

- The update check at start runs at most once every four hours. A manual check still asks at once.

## 0.10.0 - 2026-12-22

### Added

- Built-in updater for all four programs (Auto, Ask, Ignore, Off).
- Check for updates from the profile page.
- Sign in to an existing server account on first start; remembered sign-in.
- Avatars and profiles on the server account, a player viewer and playtime per game.
- Editable Epic account and product user IDs in the profile.
- Tools category, listed apart from games in the Black Market and the library.
- Up to five videos per game.
- Pagers above and below the covers, with page numbers and a jump box.
- Save path variables listed in the game editor; a pasted path may start with one.
- Limit on the number of kept log files; optional effects when Windows animations are off.

### Changed

- The appid is read from any `steam_appid.txt` of a game.

### Fixed

- Picking a folder with very many files no longer freezes the window.
- An installation stops with a message when the game drive fills up.
- The remembered password is kept when the server cannot answer a new sign-in.
- A game hidden after it was published is removed from the server profile.
- The Add game wizard accepts a picked trailer.
- C# client: pictures from a server named by host name are shown.

## 0.9.0 - 2026-12-19

First public release: store and library, chunked depot downloads, save backup and cloud saves, chat, friends and LAN presence, server accounts and administration, depot verify and extract tools, Electron and C# clients, Node and C# servers.
