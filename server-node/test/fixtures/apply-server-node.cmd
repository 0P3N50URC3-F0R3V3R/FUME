@echo off
setlocal
set "APP=C:\Fume Test (x86)\100%"
set "WORK=%APP%\update\0.9.1"
set "LOG=%APP%\update\update.log"
set "EXE=%APP%\node.exe"
set "WAITSEC=60"
powershell -NoProfile -NonInteractive -Command "$end = (Get-Date).AddSeconds([int]$env:WAITSEC); do { try { [IO.File]::Open($env:EXE, 'Open', 'ReadWrite', 'None').Close(); exit 0 } catch [IO.FileNotFoundException] { exit 0 } catch { Start-Sleep -Milliseconds 500 } } while ((Get-Date) -lt $end); exit 1"
if not errorlevel 1 goto copy
:giveup
set "OUTCOME=update 0.9.1 not applied: the program was still running after 60 seconds"
goto relaunch
:copy
robocopy "%WORK%\staged" "%APP%" /E /R:3 /W:2 /NFL /NDL /NJH /NJS /NP /XD "%APP%\data" "%APP%\update" "%WORK%\staged\data" "%WORK%\staged\update" /XF "%APP%\config.json" "%WORK%\staged\config.json" *.db *.db-wal *.db-shm >nul
set "RC=%ERRORLEVEL%"
if %RC% geq 8 goto failed
set "OUTCOME=updated to 0.9.1 (robocopy exit code %RC%)"
goto relaunch
:failed
set "OUTCOME=update 0.9.1 failed: robocopy exit code %RC%"
:relaunch
start "FUME Server" "%APP%\start.bat" 7071 8080
rmdir /s /q "%WORK%"
>>"%LOG%" echo %date% %time% %OUTCOME%
exit /b 0
