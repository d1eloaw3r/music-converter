@echo off
chcp 65001 >nul
cd /d "%~dp0"
title MP3 to FLAC / WAV

rem Keep this file ASCII-only with CRLF line endings: cmd.exe parses batch
rem files in the OEM codepage, so Cyrillic text here breaks control flow.
rem All Russian messages live in server.js, which prints proper UTF-8.

where node >nul 2>&1
if errorlevel 1 goto no_node

node server.js --open
echo.
pause
exit /b 0

:no_node
echo.
echo   Node.js not found / Node.js ne naiden.
echo   Install from https://nodejs.org and run start.bat again.
echo.
pause
exit /b 1
