# Releasing

FUME lives in two repositories. The private Gitea repository keeps everything. The public GitHub repository `0P3N50URC3-F0R3V3R/FUME` gets clean source only, and its Releases carry the binaries. Programs update themselves from those Releases ([updates.md](updates.md)).

## Version number

- The first release is `v0.9.0`. `VERSION` in the repository root holds one line, the version, and is the single source of truth. It must be semver 2.0: `MAJOR.MINOR.PATCH`, optionally followed by a pre-release part such as `-rc.1` or `-beta.2`. Build metadata (`+...`) is not used.
- `node scripts/set-version.js [<version>]` writes the version (default: the content of `VERSION`) into:
  - `client-electron/package.json` and `server-node/package.json`, and the root `version` fields of their `package-lock.json`;
  - `<Version>` and `<InformationalVersion>` in `client-cs/FumeClient.csproj`, `server-cs/FumeServer.csproj`, `tools-cs/FumeDepotTools.csproj` and `depth-cs/FumeDepth.csproj` (plus `IncludeSourceRevisionInInformationalVersion=false`, so the assembly version is exactly the release version);
  - `VERSION` itself.
- It rejects an invalid version and leaves everything untouched. Running it again changes nothing.
- Pre-release rules, which the updater relies on: `0.2.0-rc.1` is lower than `0.2.0`; identifiers compare one by one, numbers before words. A release whose version has a pre-release part is published as a GitHub pre-release and is only offered to programs with **Include pre-releases** turned on.

Before releasing, rename **Unreleased** in `CHANGELOG.md` to the version and date and commit it.

## Release assets

Each release has five assets, all built from the `dist\` folders that `scripts/package.ps1` produces:

| Asset | Content (zip root) |
| --- | --- |
| `fume-client-electron-<version>.zip` | contents of `dist\client` |
| `fume-client-dotnet-<version>.zip` | contents of `dist\client-dotnet` |
| `fume-server-node-<version>.zip` | contents of `dist\server` |
| `fume-server-dotnet-<version>.zip` | contents of `dist\server-dotnet` |
| `SHA256SUMS.txt` | `<lowercase hex>  <file>` per zip, LF line endings |

The zips are complete portable archives of the `dist\` folders: every file the folder needs, including the emulator files, `UnRAR.exe`, `7za.exe` and every runtime. Only the GitHub *repository* is filtered to source; the releases contain everything. `SHA256SUMS.txt` is uploaded with every release. A zip has no wrapping folder and never contains a `data\` folder, `config.json`, `*.db*` files, logs or an `update\` folder.

## Making a release

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 0.2.0 [-Prerelease] [-Notes <file or text>] [-Publish]
```

Without `-Publish` it is a dry run: it checks the tree and prints every step, including the `gh release create` command, and writes and sends nothing.

With `-Publish` it:

1. Requires a clean working tree. If `VERSION` differs from `-Version`, it runs `set-version.js` and commits `chore: version <version>`.
2. Runs `scripts/package.ps1` (skip with `-SkipPackage` to reuse the current `dist\`).
3. Builds the four zips with the Windows `tar.exe` (bsdtar) from an explicit file list and writes `dist\release\<version>\SHA256SUMS.txt`.
4. Runs `scripts/sync-github.ps1` into the GitHub working tree (default `F:\claude\FUME-GH\FUME`, parameter `-GhRepo`) and commits `Release <version>`, then pushes `origin main`.
5. Tags `v<version>` in that repository, pushes the tag and runs `gh release create v<version> --repo 0P3N50URC3-F0R3V3R/FUME [--prerelease] --title "FUME <version>" --notes ...`, uploading the four zips and `SHA256SUMS.txt`.

`-Prerelease` is required exactly when the version has a pre-release part. `-AssetsOnly` stops after step 3 (clean tree and `VERSION` already equal to `-Version` needed). The `gh` executable is read from `$env:FUME_GH`, falling back to `F:\claude\FUME-GH\tools\gh\bin\gh.exe`; it must already be logged in.

## Keeping the GitHub repository in sync

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sync-github.ps1 -Target <dir> [-Commit "<message>"] [-Push] [-AllowDirty] [-DryRun] [-Quiet]
```

- The file list is `git ls-files` of this repository, so ignored and untracked files never travel, minus the patterns in `scripts/github-exclude.txt`.
- Files in the target that are no longer in the list are removed. The target's `.git`, `LICENSE` and `.github` are never touched.
- It refuses a file over 50 MB, a target that is not the root of a git repository, and a source tree with uncommitted changes to tracked files (unless `-AllowDirty`).
- `-Commit` uses the target repository's own configured identity and never changes git config. `-Push` pushes `origin main`.
- It is idempotent: a second run reports nothing to change.
- `scripts/test/sync-github.test.ps1` runs it against a temporary repository and checks the result.

Run it after any main FUME work that should appear on GitHub.

## What never goes to GitHub

The exclude list keeps these on Gitea only:

- the Goldberg emulator: `gbe_fork` (submodule), `sampleemus/`, `client-electron/gbe/`, `client-electron/test/fixtures/gbe/`, `client-electron/test/golden/gbe/`;
- binaries and archives: `*.exe`, `*.dll`, `*.rar`, `*.pak`, `dist/`;
- tool and editor state: `.omc/`, `.remember/`, `.superpowers/`, `graphify-out/`, `.graphifyignore`, `.gitmodules`, `claude-full.bat`, `project.txt`;
- internal notes and plans: `HANDOFF.md`, `TODO.md`, `docs/superpowers/`;
- data and secrets: `node_modules/`, `data/`, `logs/`, `*.log`, `*.db*`, `config.json`, `.env`.

Binaries reach users only through GitHub Releases, where the zips do contain them.
