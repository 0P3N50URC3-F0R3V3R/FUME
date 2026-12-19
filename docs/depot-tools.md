# Depot tools

Three programs work on a server's data folder. They sit in `tools\` of `dist\server` and `dist\server-dotnet`, use only the on-disk format ([depots.md](depots.md)) and the database, and work for the Node and the C# server alike.

| Program | Kind | Purpose |
| --- | --- | --- |
| `fume-verify.exe` | console | `list`, `scan` and `repair` the depot collection |
| `fume-extract.exe` | console | rebuild a game's files from a depot folder; `--check` only tests that it can |
| `FumeDepotTools.exe` | Windows GUI | a window with a **Verify** and an **Extract** tab that runs the two exes; it contains no depot logic and needs both exes in its own folder |

Where Node is installed, `verify-depots.bat` / `node verify-depots.js` and `extract-depot.bat` / `node extract-depot.js` do the same without the exes.

The data folder is `--data <folder>`, else `DATA_DIR`, else the server's `data` folder (the parent of `tools\`). The window remembers the folder it was last given in `FumeDepotTools.json` beside the exe.

## fume-verify

```
fume-verify list   [--data <folder>] [--ndjson]
fume-verify scan   [--data <folder>] [--app <appid>...] [--quick] [--json <file>] [--workers <n>] [--ndjson]
fume-verify repair [same flags] [--prune] [--yes]
```

| Flag | Meaning |
| --- | --- |
| `--app <appid>` | Only this game (not case sensitive); may be repeated. |
| `--quick` | Do not unpack and hash chunks and archives: presence, sizes, lists and rows only. |
| `--json <file>` | Also write the report as JSON. |
| `--workers <n>` | Chunks checked at the same time, 1 to 64 (default: CPU cores, at most 8). |
| `--prune` | Repair also deletes what the current build does not use: chunks, old build lists, temporary files. |
| `--yes` | Repair does not ask before changing anything; required with `--ndjson`. |
| `--ndjson` | Machine-readable output (below). |

- `scan` hashes every chunk and archive and writes nothing except a report, `data\logs\verify-<time>.txt`. It may run beside a live server; it can report a chunk of an upload in progress as `unused`.
- `repair` runs the same scan, shows its plan and asks before it changes anything. Run it with the server stopped: it refuses, with nothing changed, while a server holds the database. Bad files are moved, never deleted, to `data\depots\<appid>\quarantine\<UTC yyyymmdd-hhmmss>\<path in the depot>`. Only empty files and, with `--prune`, unused ones are deleted. A game with damage only a new upload can fix is hidden (`is_active = 0`) and the report names the files affected. Every step can be repeated, so an interrupted `repair` is finished by running it again.
- `list` shows each game's kind (`chunks`, `archive`, `none`), active flag and size.

Delete a quarantine folder by hand when you are sure. Explorer cannot open a file named like a Windows device, such as `aux.rar`; use `rd` on the command line.

### Findings

| Code | Meaning | Repair |
| --- | --- | --- |
| `row-no-folder` | row exists, folder missing | hide |
| `folder-no-row` | folder with no row | reported only |
| `appid-bad` | App ID is not a valid folder name | reported only |
| `list-missing`, `list-bad` | build list missing, differs from its build id, or invalid | quarantine the list, hide |
| `chunk-missing` | listed chunk absent or empty | hide |
| `chunk-size` | stored size or flag differs from the list | quarantine, hide |
| `chunk-corrupt` | unpack fails or the hash differs from the name (not with `--quick`) | quarantine, hide |
| `chunk-unreadable` | the machine could not read the chunk | reported only; never hides |
| `length-bad` | `.n` file missing or wrong | rewritten |
| `sizes` | `install_size` or `file_size` differ from the list | set |
| `archive-missing`, `archive-size`, `archive-corrupt` | the archive is absent, has the wrong size or hash | quarantine, clear the archive fields, hide |
| `image-missing` | image row whose file is gone | row deleted |
| `image-extra` | image file without a row | reported only |
| `meta-bad` | `depot.<appid>.json` missing, unreadable or stale | rewritten |
| `unused` | chunk, `.n`, old build list or `.tmp` not used by the current build | reported; deleted with `--prune` |
| `empty` | zero-byte file in `chunks\` | deleted |

Depots whose App IDs differ only in case share one folder on Windows; their `unused` findings are never pruned.

### Re-upload

Upload the same game folder again from the admin client and press Publish. The server reports the quarantined chunks as missing, receives only those and writes the same build; a hidden game stays hidden until you publish. A damaged archive game loses its archive reference and becomes an empty hidden game; upload it again as a build or an archive. A second `repair` then exits 0.

## fume-extract

```
fume-extract <depot folder> <target folder> [--build <id>] [--check] [--ndjson]
```

Rebuilds a game's files from `data\depots\<appid>` without a server. `--build` picks a build list (default: the build the game currently uses, per its `depot.<appid>.json`); `--check` verifies every part and writes nothing. A game stored as one archive is not chunked: copy the archive and unpack it yourself.

## Exit codes

| Program | 0 | 1 | 2 |
| --- | --- | --- | --- |
| `fume-verify` | nothing wrong, or all repaired | problems found by `scan`, or left after `repair` | cannot run: bad arguments, no database, server running (nothing changed) |
| `fume-extract` | all files rebuilt | usage error or fatal error | some files could not be rebuilt |

## NDJSON protocol

With `--ndjson` stdout carries only JSON objects, one per line, each with a `t` field naming its type. Human text goes to stderr. Version 1 is announced by the first line:

| `t` | Fields | Sent by |
| --- | --- | --- |
| `start` | `v` (1), `tool` (`verify` or `extract`), `total` | all |
| `game` | `appid`, `name`, `kind`, `active`, `size` | `list` |
| `depot` | `i`, `n`, `appid`, `name` | `scan`, `repair` |
| `progress` | `appid`, `done`, `total` (chunks for a chunked build, bytes for an archive); for extract `done`, `total` (files), `bytes` | all |
| `finding` | `code`, `appid`, `detail`, optional `path`, `hash`, `fix`, `hides` | `scan`, `repair` |
| `plan` | `appid`, `name`, `actions`, `bytes`, `hide` | `repair` |
| `fixed` | `appid`, `kind` (`quarantine`, `hide`, ...), optional `path` | `repair` |
| `error` | `message`, optional `path` | all |
| `done` | `code` (the exit code); `checked`, `clean`, `problems`, `report` for `scan`; `files`, `bad`, `bytes` for extract | all |

`done` is always the last line and its `code` equals the process exit code. A consumer that finds neither a `start` nor a `done` line (an older exe prints plain text) should refuse the exe, and should refuse a `v` it does not know.

## The window

`FumeDepotTools.exe` has a data-folder box and two tabs.

- **Verify:** the game list (`list`, then `scan` results as they stream in) with Scan, Quick scan, Repair selected, Repair all, Open quarantine and Save report. Repair shows the plan first and asks to confirm.
- **Extract:** one game, a build, a target folder, a "check only" box. An archive game offers to open its archive folder instead.

A tool is never started twice from the window; Cancel ends it and the status says "cancelled".

## Building the exes

```
cd server-node
npm i --no-save postject
node tools/build-verify-exe.js
node tools/build-extract-exe.js
```

Outputs are in `server-node\tools\out\` (not in git). `scripts\package.ps1` rebuilds both when they are missing or older than any file under `server-node\tools`, and fails if it cannot, so a stale exe is never shipped.
