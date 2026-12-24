@echo off
setlocal
title FUME depth setup

rem One time: a Python environment and the model for the server's `depth` command, both in tools\depth.
rem No parenthesized blocks: the folder path may contain spaces and parentheses.
set "HOME_DIR=%~dp0depth"
set "MODEL=%HOME_DIR%\model.onnx"
set "URL=https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/4472b7362082ad9968fee890ca0f1e5aca36b93d/onnx/model.onnx"
set "SHA256=afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c"

set "PY=py -3"
%PY% -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 goto venv
set "PY=python"
%PY% -c "import sys; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 goto venv
echo Python 3.10 or newer is needed: https://www.python.org/downloads/
goto fail

:venv
echo Installing onnxruntime, pillow and numpy into "%HOME_DIR%\venv" ...
%PY% -m venv "%HOME_DIR%\venv"
if errorlevel 1 goto fail
"%HOME_DIR%\venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q onnxruntime pillow numpy
if errorlevel 1 goto fail

if exist "%MODEL%" goto done
echo Downloading the model, 99 MB (Depth Anything V2 Small, Apache-2.0) ...
curl.exe -fL -o "%MODEL%.part" "%URL%"
if errorlevel 1 goto fail
certutil -hashfile "%MODEL%.part" SHA256 | findstr /i /x "%SHA256%" >nul
if errorlevel 1 goto badhash
move /y "%MODEL%.part" "%MODEL%" >nul
if errorlevel 1 goto fail

:done
echo.
echo Ready. In the server console: depth all
if not "%~1"=="nopause" pause
exit /b 0

:badhash
echo The downloaded model is not the expected file.
del "%MODEL%.part"
:fail
echo Setup failed.
if not "%~1"=="nopause" pause
exit /b 1
