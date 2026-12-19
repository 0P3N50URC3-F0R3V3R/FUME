@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js not found. Install from https://nodejs.org/
    pause & exit /b 1
)

rem Builds need Node's zstd: 22.15 or later, 23.8 or later on 23.x.
node -e "process.exit(typeof require('zlib').zstdDecompress === 'function' ? 0 : 1)"
if errorlevel 1 (
    for /f %%v in ('node -p process.versions.node') do echo ERROR: Node.js %%v is too old for the FUME server. Install Node.js 22.15 or later from https://nodejs.org/
    pause & exit /b 1
)

if not exist node_modules (
    echo Installing dependencies...
    call npm install
)

echo Starting FUME Server on port 7070...
echo Admin: sign in on the Server page of the FUME client.
echo Press Ctrl+C to stop.
node server.js 7070
set "FUME_EXIT=%ERRORLEVEL%"
if not "%FUME_EXIT%"=="0" pause
exit /b %FUME_EXIT%
