@echo off
setlocal
cd /d "%~dp0"

:: Check Node.js
where node >nul 2>&1
if errorlevel 1 (
    echo ERROR: Node.js not found. Install from https://nodejs.org/
    pause
    exit /b 1
)

:: Install Electron if missing
if not exist node_modules\electron (
    echo Installing Electron ^(first run^)...
    call npm install
    if errorlevel 1 (
        echo npm install failed.
        pause
        exit /b 1
    )
)

:: Start FUME (Electron)
echo Starting FUME...
call npm start
if errorlevel 1 pause
endlocal
