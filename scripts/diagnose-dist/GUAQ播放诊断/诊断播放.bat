@echo off
chcp 65001 >nul
title GUAQ 播放链路诊断
cd /d "%~dp0"

rem 优先用已安装的 GUAQ 桌面端内置 Node 运行（用户无需安装 Node.js）
set "GUAQ_EXE="
if exist "%LOCALAPPDATA%\Programs\GUAQ\GUAQ.exe" set "GUAQ_EXE=%LOCALAPPDATA%\Programs\GUAQ\GUAQ.exe"
if not defined GUAQ_EXE if exist "%ProgramFiles%\GUAQ\GUAQ.exe" set "GUAQ_EXE=%ProgramFiles%\GUAQ\GUAQ.exe"

if defined GUAQ_EXE (
  echo 使用 GUAQ 桌面端内置运行时，请稍候（约 1~5 分钟）...
  set "ELECTRON_RUN_AS_NODE=1"
  "%GUAQ_EXE%" diagnose.mjs %*
  set "ELECTRON_RUN_AS_NODE="
  goto done
)

where node >nul 2>nul
if errorlevel 1 (
  echo [未找到运行环境] 本工具需要以下任一项：
  echo   1. 已安装 GUAQ 桌面版（默认安装路径即可）
  echo   2. Node.js 18 或更高版本  下载：https://nodejs.org/
  pause
  exit /b 1
)
echo 正在运行播放链路诊断，请稍候（约 1~5 分钟）...
node diagnose.mjs %*

:done
echo.
echo 诊断结束。请将上方完整输出截图或复制，发回开发者。
pause