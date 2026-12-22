# Updater contract

This document is the authoritative description of how FUME programs find, download and install their own updates. The Electron client, the C# client, the Node server and the C# server all implement it, and a compatible updater can be written from this page alone.

## Source

- Updates come from the GitHub Releases of `0P3N50URC3-F0R3V3R/FUME`.
- List releases with `GET <api>/repos/0P3N50URC3-F0R3V3R/FUME/releases?per_page=30`.
  - `api` is `https://api.github.com` unless the environment variable `FUME_UPDATE_API` is set (tests point it at a local fake).
  - Send `Accept: application/vnd.github+json` and `User-Agent: FUME-updater/<version>` (the running version).
  - The request is anonymous; the repository is public.
- On HTTP 403 or 429 (rate limit) report `rate limited, try later` and stop. Never retry in a loop.
- Skip releases with `draft: true`. Skip releases with `prerelease: true` unless the setting `update_prerelease` is `1`.

## Versions

- A release tag is `v<semver 2.0>`, for example `v0.2.0` or `v0.3.0-rc.1`. Ignore tags that are not valid semver (after removing the leading `v`).
- Comparison follows semver 2.0.0:
  - Compare major, minor and patch as numbers.
  - A pre-release is lower than the same core version without one (`0.2.0-rc.1 < 0.2.0`).
  - Pre-release identifiers are compared one by one, split at dots. Numeric identifiers compare by value and are lower than alphanumeric ones. Alphanumeric identifiers compare in ASCII order. When all shared identifiers are equal, the shorter list is lower.
  - Build metadata (`+...`) is ignored.
- The winner is the newest eligible release whose version is strictly greater than the running version.
- The running version comes from the program itself: the `version` of `package.json` for the Electron client and the Node server, the assembly `InformationalVersion` for the C# programs. A development checkout reports its version too. `VERSION` in the repository root is the source of those values (see [releasing.md](releasing.md)).

## Products and assets

| Product key | Program | Main file checked after staging |
| --- | --- | --- |
| `client-electron` | Electron client | `FUME.exe` |
| `client-dotnet` | C# client | `FUME.exe` |
| `server-node` | Node server | `server.js` |
| `server-dotnet` | C# server | `FumeServer.exe` |

- Each release carries `fume-<product>-<version>.zip` for every product, and `SHA256SUMS.txt`. `<version>` is the tag without the `v`.
- `SHA256SUMS.txt` has one line per file: `<lowercase hex sha-256>`, two spaces, `<file name>`, LF line endings.
- A program only considers its own product's asset. A release without that asset is skipped, not an error.
- The zip root is the contents of the application folder, with no wrapping folder. A zip never contains `data\`, `config.json`, databases or logs.

## Settings

Updates are never mandatory: `ignore` and `off` bypass everything. There is no periodic timer; the check happens on startup and by the manual button.

| Key | Values | Meaning |
| --- | --- | --- |
| `update_mode` | `ask` (default), `auto`, `ignore`, `off` | See below. |
| `update_prerelease` | `0` (default), `1` | Also offer pre-releases. |

| `update_mode` | Behaviour |
| --- | --- |
| `off` | Never checks by itself. The manual **Check now** button still works. |
| `ignore` | Checks at start but stays silent: no notification, no prompt. The available version is only shown in Settings (and written to the server log). |
| `ask` | Checks at start, creates the `update_available` notification and shows a prompt or toast with **Install** / **Later**. Installs only when the user agrees. |
| `auto` | Checks at start and, when a newer version exists, downloads, verifies the SHA-256 from `SHA256SUMS.txt`, stages and applies it immediately at startup, before the app does any work, then relaunches. |

Where the settings are stored:

| Program | Store |
| --- | --- |
| Electron client, C# client | `app_settings` table of the client database (`fume.db`), edited in **Settings**: a select "Updates: Auto / Ask / Ignore / Off" and the "Include pre-releases" checkbox |
| Node server, C# server | `data\config.json` keys `update_mode` and `update_prerelease` (`update_prerelease` as `0`/`1`); the environment variables `FUME_UPDATE_MODE` and `FUME_UPDATE_PRERELEASE` override the file |

## Flow

### 1. Check

A check produces:

```json
{
  "current": "0.9.0",
  "available": {
    "version": "0.9.1",
    "prerelease": false,
    "notes": "release body text",
    "size": 123456789,
    "assetUrl": "https://github.com/.../fume-client-electron-0.9.1.zip",
    "sha256": "<lowercase hex>"
  },
  "checkedAt": 1766140000,
  "error": null
}
```

- `available` is `null` when nothing newer is eligible. `error` is a message or `null`. `checkedAt` is Unix seconds. `size` is the zip's size from the release asset.
- `sha256` is read from the release's `SHA256SUMS.txt` (download it from its asset URL and find the line for the zip). 

### 2. Install

1. Download `assetUrl` into `<app>\update\<version>\package.zip`, streamed, with progress events.
2. Verify the SHA-256 of the file against `SHA256SUMS.txt`. On a mismatch delete the download, report an error and never apply it.
3. Extract to `<app>\update\<version>\staged`. Extraction must be zip-slip safe: reject any entry whose resolved path is outside `staged`.
4. Sanity check: the staged folder contains the program's main file (table above).
5. Write `<app>\update\apply.cmd` and start it detached and hidden. The app then exits itself.

### 3. `apply.cmd`

Per product:

| Product | Exe to wait on (in the app folder) | Relaunch | Window |
| --- | --- | --- | --- |
| `client-electron` | `FUME.exe` | `FUME.exe` | none |
| `client-dotnet` | `FUME.exe` | `FUME.exe` | none |
| `server-node` | `node.exe` | `start.bat` with the arguments of the running instance (the port is kept) | console window of `start.bat` |
| `server-dotnet` | `FumeServer.exe` | `FumeServer.exe` with the arguments of the running instance | console window |

Steps:

1. Wait until that exe is no longer running, by trying to rename or open it for writing. Give up after 60 seconds.
2. Copy the staged folder over the app folder with `robocopy /E /XD data update /XF config.json *.db *.db-wal *.db-shm`. A robocopy exit code below 8 is success.
3. Relaunch the app.
4. Remove `update\<version>`.
5. Append the outcome to `update\update.log`.

On failure `apply.cmd` writes the error to `update.log` and relaunches the old files untouched when nothing was copied yet. User data (`data\`) is never touched.

## Notification

In mode `ask`, when a check finds a newer version, the client creates exactly one notification of type `update_available` per version, with data `{"version": "<version>", "prerelease": <bool>}`. Mode `ignore` creates none, and `auto` installs instead. The server logs one line in `ask`, `ignore` and `auto`.

## HTTP endpoints

Client endpoints, identical in the Electron and the C# client:

| Endpoint | Behaviour |
| --- | --- |
| `GET /api/update_status.php` | The last check result. No network access. |
| `POST /api/update_check.php` | Runs a check (network) and returns the result. |
| `POST /api/update_install.php` | Downloads and applies the update. Progress is pushed as events of type `update` with data `{"state": "downloading|verifying|staging|applying|error", "pct": <0-100>, "error": <string or null>}`. |

Server endpoints (admin only, under the admin API; see [api.md](api.md)):

| Endpoint | Behaviour |
| --- | --- |
| `GET /admin/api/update` | Last result. |
| `POST /admin/api/update/check` | Runs a check. |
| `POST /admin/api/update/install` | Downloads and applies. |

## User interface

- The client's Settings page has an **Updates** card: current version, the **Updates** select (Auto / Ask / Ignore / Off), **Include pre-releases**, **Check now**, **Install and restart**.
- The client's admin page has a **Server updates** card with the same controls for the server.

## Clarifications

Not part of the original contract text; derived while writing it.

- `checkedAt` is Unix seconds; `size` is the asset size from the release.
- A release whose `SHA256SUMS.txt` is missing or has no line for the zip is treated like one without the program's asset and skipped.
- The `apply.cmd` table above (what to wait on and relaunch) is a clarification.
- `FUME_UPDATE_API` replaces the API base, so a test can serve the releases list and asset URLs from a local fake.

## Test hooks

- `FUME_UPDATE_API` replaces the API base, so a test can serve `/repos/0P3N50URC3-F0R3V3R/FUME/releases` and the asset URLs from a local fake.
