@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Downloading ffmpeg

rem ASCII-only with CRLF line endings on purpose - see start.bat for why.

echo.
echo   Downloading ffmpeg (about 148 MB). Needed only once.
echo.

if exist "bin\ffmpeg.exe" if exist "bin\ffprobe.exe" (
    echo   ffmpeg is already in place. Nothing to do.
    echo.
    pause
    exit /b 0
)

set "URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip"
set "ALT=https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"

if not exist "bin" mkdir "bin"

echo   Source: GitHub (BtbN)
curl.exe -L --fail --retry 5 --retry-all-errors -C - --connect-timeout 20 -o ffmpeg.zip "%URL%"
if errorlevel 1 (
    echo.
    echo   Failed. Trying fallback gyan.dev - much slower...
    del /f /q ffmpeg.zip >nul 2>&1
    curl.exe -L --fail --retry 5 --retry-all-errors -C - --connect-timeout 20 -o ffmpeg.zip "%ALT%"
    if errorlevel 1 goto dl_failed
)

echo.
echo   Extracting...
tar.exe -xf ffmpeg.zip --strip-components=2 -C bin "*/bin/ffmpeg.exe" "*/bin/ffprobe.exe" >nul 2>&1

rem Fall back to a full extract if pattern matching did not work.
if not exist "bin\ffmpeg.exe" (
    echo   Trying full extract...
    if exist "_unz" rd /s /q "_unz"
    mkdir "_unz"
    tar.exe -xf ffmpeg.zip -C "_unz"
    if errorlevel 1 goto bad_zip
    for /r "_unz" %%F in (ffmpeg.exe ffprobe.exe) do copy /y "%%F" "bin\" >nul
    rd /s /q "_unz"
)

del /f /q ffmpeg.zip >nul 2>&1

if not exist "bin\ffmpeg.exe" goto no_exe

echo.
bin\ffmpeg.exe -version 2>&1 | findstr /b "ffmpeg version"
echo.
echo   Done. Now run start.bat
echo.
pause
exit /b 0

:dl_failed
echo.
echo   Download failed. Check your connection and run setup.bat again -
echo   an interrupted download resumes where it stopped.
echo.
pause
exit /b 1

:bad_zip
echo.
echo   Archive is corrupted. Delete ffmpeg.zip and run setup.bat again.
echo.
pause
exit /b 1

:no_exe
echo.
echo   ffmpeg.exe did not appear. Setup failed.
echo.
pause
exit /b 1
