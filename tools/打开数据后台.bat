@echo off
rem GUAQ admin dashboard launcher.
rem Starts a local 127.0.0.1 static server and opens the browser.
rem ASCII only on purpose: cmd.exe mangles UTF-8 Chinese in .bat files.
chcp 65001 >nul 2>nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Node.js not found. Install Node.js first, then run this again.
  echo.
  pause
  exit /b 1
)

node serve-admin.mjs
if errorlevel 1 pause
