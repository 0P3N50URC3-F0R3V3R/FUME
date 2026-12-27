# Building from source

## Requirements

| Tool | For |
| --- | --- |
| Windows 10 or 11 (x64) | everything |
| Node.js 22.15 or later (23.8 or later on 23.x) | the Node server, the depot tools, the Electron client's build |
| npm | dependencies |
| .NET 10 SDK | C# client, C# server, depot tools window |
| PowerShell 5.1 | `scripts/package.ps1`, `scripts/release.ps1`, `scripts/sync-github.ps1` |
| Evergreen WebView2 runtime | running the C# client (preinstalled on current Windows) |

The Node server needs Node's built-in zstd, which is why the minimum is 22.15.

## Files that are not in the repository

A source checkout from GitHub contains no binaries. Packaging and the C# client build need these files in place; the application does not work without the first two groups.

| Path | What it is | Needed by |
| --- | --- | --- |
| `client-electron/tools/UnRAR.exe` | RAR extraction of uploaded archives | both clients (the C# client embeds it) |
| `client-electron/tools/7za.exe`, `client-electron/tools/7-Zip-License.txt` | `.zip` and `.7z` extraction, and the 7-Zip license that must accompany it | both clients |
| `client-electron/gbe/win32/steam_api.dll`, `steamclient.dll`, `client-electron/gbe/win64/steam_api64.dll`, `steamclient64.dll` | the optional LAN emulator files FUME copies next to a game that uses them | `package.ps1` and the C# client embed this folder |
| `client-electron/gbe/steam_settings_template/` (`configs.main.ini`, `configs.overlay.ini`, `account_avatar.jpg`, `controller/`, `fonts/`, `sounds/`) | the emulator's settings template | same |
| `client-electron/tools/Rar.exe` and `RarExt*.dll` | creating game archives; never packaged | optional, for the admin's own use |
| `server-node/tools/out/ffmpeg.exe` | saving game trailers on the server | optional; `node server-node/tools/fetch-ffmpeg.js` downloads a GPL build with its license |

You supply the emulator files yourself from the Goldberg Steam Emulator project (a GPL-licensed fork, `gbe_fork`); FUME does not ship or require a particular version. UnRAR is RARLAB's freeware command-line tool (`https://www.rarlab.com/rar_add.htm`, "UnRAR command line freeware"), and 7za is the standalone console build of 7-Zip. Without the emulator files the clients still run; `package.ps1` fails because it asserts that the folder is complete.

## Running from source

Server:

```
cd server-node
npm install
node server.js 7070
```

Electron client:

```
cd client-electron
npm install
npm run rebuild
npm start
```

`npm run rebuild` builds `better-sqlite3` for Electron; repeat it after every `npm install`.

C# server and client:

```
dotnet run --project server-cs
dotnet run --project client-cs
```

Use `DATA_DIR` (servers) and `FUME_DATA_DIR` (clients) to keep test data away from real data; see [configuration.md](configuration.md).

## Portable folders

From the repository root, after `npm install` in `server-node` and `client-electron` and `npm run rebuild` in `client-electron`:

```
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package.ps1
```

It builds `dist\server`, `dist\client`, `dist\server-dotnet` and `dist\client-dotnet`. Each is a folder you can copy anywhere writable, containing no `data\`. It replaces everything in those folders except an existing `data\`, so stop any running copy first. It refuses to run when a program is running from `dist\`.

| Folder | Content |
| --- | --- |
| `dist\server` | `node.exe` of the build machine, `server.js`, `src`, production `node_modules`, `start.bat`, `tools\` |
| `dist\client` | Electron runtime renamed to `FUME.exe`, the app in `resources\app` |
| `dist\server-dotnet` | self-contained single-file `FumeServer.exe`, `tools\` |
| `dist\client-dotnet` | self-contained single-file `FUME.exe` |

`tools\` of both servers holds the depot tools ([depot-tools.md](depot-tools.md)): `fume-verify.exe`, `fume-extract.exe`, `FumeDepotTools.exe`, and for the Node server the `.js` and `.bat` entry points. The two command-line exes are Node single-executable builds: `package.ps1` rebuilds them when missing or older than any file under `server-node\tools`, which needs `npm i --no-save postject` in `server-node`. Build them by hand with `node tools/build-verify-exe.js` and `node tools/build-extract-exe.js` (output in `server-node/tools/out/`).

`tools\` also holds `fume-depth.exe` ([depth-cs](../depth-cs)), its native libraries, the Visual C++ runtime DLLs and `depth-model.onnx`. Fetch the model once before packaging: `node server-node/tools/fetch-depth-model.js`. The runtime DLLs are copied from this PC's `System32` (14.40 or newer). For a Node checkout, build the tool beside the model with `dotnet publish depth-cs\FumeDepth.csproj -c Release -o server-node\tools\out`; `server-node/test/depth-exe.test.js` is skipped until both are there.

`package.ps1` finishes with a check that no `config.json`, database, log or `Rar.exe` ended up in an output folder and that `better-sqlite3` loads in the packaged `node.exe` and `FUME.exe`.

## Release builds of single programs

```
dotnet publish server-cs\FumeServer.csproj -c Release -o out
dotnet publish client-cs\FumeClient.csproj -c Release -o out
dotnet publish tools-cs\FumeDepotTools.csproj -c Release -o out
dotnet publish depth-cs\FumeDepth.csproj -c Release -o out
```

Release configuration is self-contained, single-file, win-x64.

For versioned release assets see [releasing.md](releasing.md).
