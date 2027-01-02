# Depots

A depot is the server's stored copy of one game. This page describes the on-disk format, which the Node server and the C# server both write and both read, and which the depot tools, the clients and the admin upload rely on.

## Kinds

| Kind | What the server holds | How a player installs |
| --- | --- | --- |
| Chunked build (current) | A build list plus compressed, hashed chunks. | Chunks are downloaded straight into the game folder; nothing is unpacked and no archive copy is kept on the player PC. |
| Archive game (legacy) | One `.rar`, `.zip` or `.7z` named by `rar_filename`. | The archive is downloaded and extracted. |
| None | Only the database row. | Not downloadable. |

A game uploaded as an archive by an earlier version stays downloadable until the admin uploads a build for it. Uploading a build removes the old archive after the new build is live.

## Chunked build

- Each file is cut into 8 MiB chunks (the last one is shorter). Each chunk is compressed with zstd, or stored raw when that is not smaller.
- A chunk's name is the SHA-256 (lowercase hex) of its **uncompressed** bytes.
- The **build list** records, for every file, its relative path, size and ordered chunks `[hash, stored size, zstd flag]`, plus empty folders. The SHA-256 of the list's exact bytes is the **build id**.
- The server only stores. It never unpacks an uploaded game and never compresses.

### Build list

```json
{
  "v": 1,
  "chunk_size": 8388608,
  "dirs": ["saves", "mods/empty"],
  "files": [
    { "path": "game.exe", "size": 123456, "chunks": [["<sha256>", 98765, 1]] }
  ]
}
```

Rules the server enforces (and a client must treat as untrusted input):

- `v` is `1`; `chunk_size` is exactly 8388608; `dirs` and `files` are arrays, at most 200,000 entries each; the list is at most 64 MiB.
- Paths use `/`, are relative, at most 64 segments deep and contain none of `\ < > " | ? * :` or control characters. No segment is empty, `..`, a Windows device name (`aux`, `con`, `nul`, `com1` ...) or ends in a dot or space.
- A path may not be both a file and a folder, and may not appear twice (names compare case-insensitively).
- `chunks.length` equals `ceil(size / 8 MiB)`. Each stored size is 1 to 8 MiB and the zstd flag is `0` or `1`.
- Every listed chunk must exist on the server, with matching stored size and flag, and the lengths of a file's chunks must add up to its size.

### Folder layout

```
data\depots\<appid>\
    depot.<appid>.json            database record of the game, rewritten after every change
    build.<build id>.json         the current build list
    chunks\<first 2 hex>\<hash>.z     zstd chunk
    chunks\<first 2 hex>\<hash>.r     raw chunk
    chunks\<first 2 hex>\<hash>.n     uncompressed length of a .z chunk, as decimal text
    images\                       cover, icon, screenshots, trailer.mp4 ...
    <rar_filename>                the archive, for an archive game
    quarantine\<UTC yyyymmdd-hhmmss>\...   files moved aside by the depot tools
```

A game on another depot location has the same folder at `<location>\<appid>\`, and the location's `.trash-*` folders are beside it ([Depot locations](../README.md#depot-locations)).

A zstd frame need not state its content length, so the length measured on upload is kept in the `.n` file. Temporary files end in `.tmp`. A `.trash-*` folder under `data\depots` is a deletion in progress and is removed at the next start. The `<appid>` is a Steam App ID, or `PREFIX_number` (`noid_1`, `GOG_123`) for games without one.

`depot.<appid>.json` holds everything the database knows about the game (name, version, launch commands, install steps, save paths, edited files, image list and the current build), so copying a depot folder is a complete backup. A folder with such a file but no database row is imported at server start, by the console command `import` or by **Import depot folders** in the admin page; the import re-checks every chunk of the build and treats the file as untrusted.

## Upload protocol

The admin client (not the server) builds the chunks and talks to these admin endpoints ([api.md](api.md)):

1. `POST /admin/api/depots/<appid>/chunks/missing` with `{"hashes": [...]}` (at most 5000) returns the hashes the server lacks.
2. `PUT /admin/api/depots/<appid>/chunks/<hash>?zstd=0|1` stores one chunk. The server decompresses it once, checks it hashes to its name and is at most 8 MiB, then writes it.
3. `POST /admin/api/depots/<appid>/build` sends the build list. The server checks the list and that every chunk exists, then switches the game to the new build in one step. Until then the previous build stays downloadable, and a failed upload never leaves a half-uploaded game visible. Afterwards unused chunks and the old archive are deleted.

An interrupted upload continues from what the server already has; only missing chunks are sent. Sending the same game again produces the same build id. The game is shown to players only when `is_active` is 1.

## Upload ignore lists

A folder upload (not an archive) can leave files and folders out. The admin client applies the rules before the scan and the upload; the server only stores the lists, in `data\depots\<appid>\ignorelist\<name>_ignore_filelist.json` as `{"v":1,"rules":[...]}`: at most 50 lists per game, 2000 rules per list, 500 characters per rule.

| Rule | Leaves out |
| --- | --- |
| `*.log` | a file or folder with such a name at any depth |
| `mods/my_*` | only at that place under the picked folder |
| `/config.dll` | only in the picked folder itself |
| `saves/` | folders only |

Matching ignores case, `\` counts as `/`, and `*` and `?` do not cross a `/`. An ignored folder takes everything inside with it. The global upload rules still apply to what remains. A file that was in the previous build and is now ignored leaves players' installs on update, like any removed file.

## Download and update

Players use `GET /api.php?action=filelist&appid=<appid>` (the build list) and `action=chunk&appid=<appid>&hash=<hash>` (one stored chunk), plus `action=manifest` for launch data. A client:

- downloads chunks in parallel, decompresses them, checks each against its hash and writes it at its place in the game folder;
- keeps the list it installed. On an update, a chunk whose file, position and hash are unchanged is not rewritten, so local changes to unchanged files survive;
- deletes files that were in the old list and are not in the new one, only when FUME wrote them and nobody changed them since, and never inside the game's save paths. Files never in a list (saves, logs, player-made files) are never touched;
- for a game installed from an archive, compares the files on disk with the new list on its first update and downloads only the differences.

Paths and sizes from the server are untrusted: each path must stay inside the game folder and a chunk may not decompress past 8 MiB. Archive games are served by `action=download`, with `Range` support.

## Game record

| Field | Meaning |
| --- | --- |
| `appid`, `name`, `version`, `description`, `dev`, `genre`, `release_year`, `creators`, `collection`, `engine` | catalogue data; genres are separated by `;` |
| `launch_commands_json` | launch commands (exe, arguments, label) |
| `install_steps_json` | steps run after extraction: `exe`, `args`, `optional`, `elevate`; at most 50; relative paths without `..`; exit codes 0, 1638 and 3010 count as success; a step times out after 30 minutes |
| `save_paths_json` | JSON array of save locations; tokens `{install}`, `%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%`, `%DOCUMENTS%`, `%SAVEDGAMES%`; at most 50; `*` and `?` allowed within a name |
| `gbe_*`, `multiplayer`, `multiplayer_type`, `nemir_settings_path` | optional emulator settings applied at launch |
| edited files (`depot_files`) | small text files (`.ini`, `.json`, `.txt`, `.cfg`, `.bat`, `.cmd`) the admin edited; written into the game after install |
| `build_id`, `install_size`, `file_size`, `rar_filename`, `sha256` | the current build or archive |
| `is_active` | 1: visible and downloadable; 0: hidden |

Images are `icon`, `cover`, `background`, `logo`, `banner`, `depth`, `screenshot1` to `screenshot6` and `trailer` (`.mp4`). One image per type and game; image files are `png`, `jpg`, `jpeg`, `gif`, `webp`, `bmp` or `ico`.

## Damage and repair

The depot tools ([depot-tools.md](depot-tools.md)) check this format. A damaged chunk is moved to `quarantine\<UTC time>\<original relative path>` and the game is hidden (`is_active = 0`). To restore it, upload the same game folder again from the admin client and publish: the quarantined chunks are reported missing, only those are sent, and the build id comes out the same.

For publishing a newer version and for backing up and restoring depots by hand, see [UPDATING-GAMES.md](UPDATING-GAMES.md).
