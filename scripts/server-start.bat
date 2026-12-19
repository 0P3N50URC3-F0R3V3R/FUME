@echo off
setlocal
title FUME Server

rem No parenthesized blocks: the folder path may contain spaces and parentheses.
if "%~1"=="" goto defaultport
"%~dp0node.exe" "%~dp0server.js" %*
goto done

:defaultport
"%~dp0node.exe" "%~dp0server.js" 7070

:done
set "FUME_EXIT=%ERRORLEVEL%"
if not "%FUME_EXIT%"=="0" pause
exit /b %FUME_EXIT%
