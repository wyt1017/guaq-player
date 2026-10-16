@echo off
chcp 65001 >nul
title GUAQ 播放链路诊断
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [未检测到 Node.js] 请先安装 Node.js 后再运行本脚本。
  echo 下载地址：https://nodejs.org/
  pause
  exit /b 1
)
echo 正在运行播放链路诊断，请稍候（约 1 分钟）...
echo.
node ..\scripts\diagnose-playback.mjs %*
echo.
echo 诊断结束。请将上方完整输出截图或复制，发回开发者协助定位。
pause