# Testing

All suites run on Windows. Use a throwaway data folder; the test runners do this for you where noted. Never point a test at a real `data\` folder.

| Suite | Command | Needs |
| --- | --- | --- |
| Electron client | `cd client-electron && npm test` | `npm install` and `npm run rebuild` (tests run under Electron-as-node, because `better-sqlite3` is built for Electron's ABI) |
| Node server | `cd server-node && npm test` | `npm install`, Node 22.15+ (23.8+ on 23.x) |
| Release scripts | `node --test scripts/test/*.test.js` | Node |
| GitHub sync | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test\sync-github.test.ps1` | PowerShell 5.1, git |
| Depot tools GUI protocol | `dotnet test tools-cs.Tests` | .NET 10 SDK |

On a GitHub checkout the emulator tests (`gbe.test.js`, `gbe-settings.test.js`, `gbe-events.test.js` and the gbe fixtures and goldens) fail until you supply those files, so `npm test` is not fully green there.

## Electron client

`npm test` runs `scripts/run-tests.js`, which finds every `test/**/*.test.js` and runs `electron --test` with `ELECTRON_RUN_AS_NODE=1`, `TZ=UTC`, `FUME_ANY_APPID=1` and a temporary `FUME_DATA_DIR`. Do not run plain `node --test` there. Run single files with `npm test -- test/saves.test.js`.

Smoke test of the real app against a throwaway data folder:

```
set FUME_DATA_DIR=%TEMP%\fume-smoke
npx electron scripts/smoke-app.js
```

`SMOKE_BROKEN=1` corrupts the temporary database first and checks that the failed start is shown and the app quits.

## Node server

`npm test` runs `node --require ./test/helpers/any-appid.js --test`. The depot tool tests that build executables need `npm i --no-save postject` and skip without it. A test of depots written by the C# server builds `server-cs` and skips when `dotnet` is missing.

## C# programs

The C# client and server have no unit-test project of their own. `server-node/test/verify-cs-depot.test.js` checks that a depot written by `server-cs` is read cleanly by the depot tools. Beyond that they are checked by running them against the Node server and the Electron client, which are meant to behave identically. `tools-cs.Tests` covers the depot tools window's protocol parsing, using recorded NDJSON in `tools-cs.Tests/fixtures`.

## Known flaky tests

- Electron client `test/remote.test.js`, "setUrl reconnects": failed once in a full run and passed on rerun. It depends on timing of a local WebSocket reconnect. Rerun the file before investigating.
- The depot tool GUI has no automated UI test; it is checked by launching it against fixture data folders.
