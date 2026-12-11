@echo off
title GymSync
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo GymSync needs Node.js, but it was not found on this computer.
  echo Install the LTS version from https://nodejs.org then double-click this file again.
  echo.
  pause
  exit /b 1
)

echo.
echo Starting GymSync...
echo Keep this window open while you and your gym buddy use the app.
echo Press Ctrl+C to stop.
echo.

node server.js

echo.
echo GymSync stopped.
pause
