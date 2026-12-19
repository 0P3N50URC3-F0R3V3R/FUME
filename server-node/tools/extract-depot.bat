@echo off
rem Usage: extract-depot.bat <depot folder> <target folder> [--build <id>] [--check] [--ndjson]
rem Uses fume-extract.exe beside this file when there is one, else the server's node.exe, else Node on PATH.
if exist "%~dp0out\fume-extract.exe" ( "%~dp0out\fume-extract.exe" %* ) else if exist "%~dp0fume-extract.exe" ( "%~dp0fume-extract.exe" %* ) else if exist "%~dp0..\node.exe" ( "%~dp0..\node.exe" "%~dp0extract-depot.js" %* ) else ( node "%~dp0extract-depot.js" %* )
exit /b %errorlevel%
