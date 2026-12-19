@echo off
rem Usage: verify-depots.bat <command> [flags]   (commands: list, scan, repair; run it without arguments for the flags)
rem Uses fume-verify.exe beside this file when there is one, else the server's node.exe, else Node on PATH.
if exist "%~dp0out\fume-verify.exe" ( "%~dp0out\fume-verify.exe" %* ) else if exist "%~dp0fume-verify.exe" ( "%~dp0fume-verify.exe" %* ) else if exist "%~dp0..\node.exe" ( "%~dp0..\node.exe" "%~dp0verify-depots.js" %* ) else ( node "%~dp0verify-depots.js" %* )
exit /b %errorlevel%
