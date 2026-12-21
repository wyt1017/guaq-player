@echo off
rem 用 936(GBK) 而不是 65001(UTF-8)：本文件按 GBK 保存。cmd 在 UTF-8 代码页下
rem 解析中文批处理时，会在 rem / echo 行上按字节偏移切断多字节字符，
rem 表现为「'开备份目录' is not recognized as an internal or external command」
rem —— 中文注释的后半截被当成命令执行。GBK + 936 没有这个问题。
chcp 936 >nul
setlocal enabledelayedexpansion
title GUAQ 用户数据 备份 / 恢复
cd /d "%~dp0.."

rem ============================================================
rem  GUAQ 用户数据 备份 / 恢复
rem
rem  用途：改代码前把「听歌历史 / 收藏 / 歌单 / 播放队列 / 偏好」单独存一份，
rem        改完再导入回去，避免实验性改动把用户数据写坏。
rem
rem  两类数据位置（main.ts 里 dev 期把 userData / sessionData 都改到了项目内）：
rem    · 打包版：%APPDATA%\GUAQ
rem    · 开发版：<项目>\.electron-data
rem        └─ localStorage 实际落在 .electron-data\session\Local Storage
rem           （sessionData 被单独指到 .electron-data\session）
rem        所以备份是「整目录镜像」，恢复时按同样的相对层级写回，
rem        不需要在脚本里区分 Local Storage 到底在哪一层。
rem
rem  故意不备份的东西（都能重新生成，且体积巨大）：
rem    audio-cache（音频缓存）、Cache / Code Cache / GPUCache / Dawn* / ShaderCache
rem    （Chromium 缓存，打包版实测 523MB）、blob_storage、logs
rem
rem  原则：本脚本**不删除任何文件**。恢复前把要被覆盖的项改名成
rem        *.before-restore-^<时间戳^> 留着，随时可以手工退回。
rem ============================================================

rem 取项目根的全路径：%~dp0.. 里带 ..，拼出来的路径既难读也不好复制
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
set "BACKUP_ROOT=%ROOT%\.userdata-backup"
set "APP_DATA=%APPDATA%\GUAQ"
set "DEV_DATA=%ROOT%\.electron-data"
rem 三个路径都允许用环境变量覆盖，只为「在沙盒里验证本脚本」和「多份用户数据
rem 分别备份」这两种场景存在；日常双击运行不需要设任何环境变量。
if defined GUAQ_BACKUP_ROOT set "BACKUP_ROOT=%GUAQ_BACKUP_ROOT%"
if defined GUAQ_APP_DATA set "APP_DATA=%GUAQ_APP_DATA%"
if defined GUAQ_DEV_DATA set "DEV_DATA=%GUAQ_DEV_DATA%"
rem 用 %SKIP_DIRS% 展开到 robocopy 的 /XD 后面（不加外层引号，值里自带引号）
set SKIP_DIRS=/XD "Cache" "Code Cache" "GPUCache" "DawnCache" "DawnGraphiteCache" "DawnWebGPUCache" "ShaderCache" "GrShaderCache" "audio-cache" "blob_storage" "logs"

:menu
cls
echo.
echo ==========================================================
echo    GUAQ 用户数据  备份 / 恢复
echo ==========================================================
echo.
echo   打包版数据 : %APP_DATA%
if exist "%APP_DATA%" echo                 [已找到]
if not exist "%APP_DATA%" echo                 [不存在]
echo   开发版数据 : %DEV_DATA%
if exist "%DEV_DATA%" echo                 [已找到]
if not exist "%DEV_DATA%" echo                 [不存在]
echo.
echo   备份目录   : %BACKUP_ROOT%
echo.
echo ----------------------------------------------------------
echo   1  备份当前用户数据
echo   2  从备份恢复用户数据
echo   3  打开备份目录
echo   0  退出
echo ----------------------------------------------------------
echo.
set "CH="
set /p "CH=请输入编号后回车: "
rem 收不到输入（管道/EOF）时直接退出，否则会空转刷屏；交互下按回车仍回菜单
if not defined CH exit /b 0
if "%CH%"=="1" goto :do_backup
if "%CH%"=="2" goto :pick_restore
if "%CH%"=="3" goto :open_dir
if "%CH%"=="0" exit /b 0
goto :menu

rem ============================================================
rem  备份
rem ============================================================
:do_backup
cls
echo.
echo [1/4] 检查 GUAQ 是否正在运行...
call :check_running
if defined RUNNING (
  echo.
  echo   [!] 检测到 GUAQ 正在运行。
  echo       localStorage 的 leveldb 在运行时是打开状态，此时复制可能拿到
  echo       不含最后几条记录的半成品快照。
  echo       建议先完全退出 GUAQ（含托盘图标右键退出）再备份。
  echo.
  set "GO="
  set /p "GO=仍要继续备份吗？(y/N): "
  if /I not "%GO%"=="y" (
    echo 已取消。
    pause
    goto :menu
  )
)

echo.
echo [2/4] 生成时间戳...
call :stamp
set "DEST=%BACKUP_ROOT%\%STAMP%"
echo       目标: %DEST%

echo.
echo [3/4] 复制数据（已排除音频缓存与 Chromium 缓存）...
if exist "%APP_DATA%" (
  echo       - 打包版 %APP_DATA%
  robocopy "%APP_DATA%" "%DEST%\app" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP %SKIP_DIRS% >nul
  if errorlevel 8 (
    echo       [失败] 打包版数据复制出错，详见上方 robocopy 输出。
    echo              常见原因：GUAQ 未退出，文件被占用。
    goto :backup_fail
  )
) else (
  echo       - 打包版：目录不存在，跳过
)
if exist "%DEV_DATA%" (
  echo       - 开发版 %DEV_DATA%
  robocopy "%DEV_DATA%" "%DEST%\dev" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP %SKIP_DIRS% >nul
  if errorlevel 8 (
    echo       [失败] 开发版数据复制出错。
    goto :backup_fail
  )
) else (
  echo       - 开发版：目录不存在，跳过
)

echo.
echo [4/4] 校验备份内容...
set "OK=1"
if exist "%APP_DATA%" if not exist "%DEST%\app\Local Storage" (
  echo       [警告] 备份里没有 app\Local Storage —— 打包版历史可能没存下来。
  set "OK=0"
)
if exist "%DEV_DATA%" if not exist "%DEST%\dev\session\Local Storage" (
  echo       [警告] 备份里没有 dev\session\Local Storage —— 开发版历史可能没存下来。
  echo              若你从未在 dev 版播放过，这是正常的。
)
if exist "%DEST%\app\Local Storage" echo       [OK] app\Local Storage
if exist "%DEST%\dev\session\Local Storage" echo       [OK] dev\session\Local Storage

echo.
echo ----------------------------------------------------------
echo   备份完成：%DEST%
echo ----------------------------------------------------------
call :show_size "%DEST%"
echo.
echo   接下来可以放心改代码。改完运行本脚本选「2」把数据导回来。
echo.
pause
goto :menu

:backup_fail
echo.
echo 备份未完成。已有的部分文件保留在：%DEST%
echo 本脚本没有删除任何东西。
echo.
pause
goto :menu

rem ============================================================
rem  恢复：先选备份
rem ============================================================
:pick_restore
cls
echo.
if not exist "%BACKUP_ROOT%" (
  echo   还没有任何备份。请先选「1」做一次备份。
  echo.
  pause
  goto :menu
)

rem 列表先落到临时文件再解析，不要用 for /f in ('dir ...')：
rem 那种写法会起一个子 cmd 执行 dir，子进程继承 stdin 并可能把用户后续
rem 输入的备份编号吃掉，导致 set /p 读空、永远落回默认值。
rem /o-d 按修改时间倒序（最新在上），不要用 /o-n 按名称：中文命名的旧备份
rem 会排到数字命名的备份前面，把「1 = 最新」这个默认值弄错。
set "LISTF=%TEMP%\guaq-backup-list.txt"
dir /b /ad /o-d "%BACKUP_ROOT%" > "%LISTF%" 2>nul
set "CNT=0"
for /f "usebackq delims=" %%D in ("%LISTF%") do (
  set /a CNT+=1
  set "B!CNT!=%%D"
)
del "%LISTF%" >nul 2>nul
if "%CNT%"=="0" (
  echo   备份目录是空的。
  echo.
  pause
  goto :menu
)

echo   可用备份（新的在上面）：
echo.
for /l %%I in (1,1,%CNT%) do (
  set "NAME=!B%%I!"
  set "MARK="
  if not exist "%BACKUP_ROOT%\!NAME!\app" if not exist "%BACKUP_ROOT%\!NAME!\dev" set "MARK=   [非本脚本格式]"
  echo     %%I.  !NAME!!MARK!
)
echo.
echo     0.  返回
echo.
set "PICK="
set /p "PICK=选择要导入的备份编号（回车 = 1，最新）: "
if "%PICK%"=="0" goto :menu
if "%PICK%"=="" set "PICK=1"
call set "SEL=%%B%PICK%%%"
if not defined SEL (
  echo   编号无效。
  pause
  goto :pick_restore
)
if not exist "%BACKUP_ROOT%\%SEL%" (
  echo   找不到备份 %SEL%。
  pause
  goto :pick_restore
)
set "SRC=%BACKUP_ROOT%\%SEL%"

rem 兼容性检查：本脚本只认自己生成的 app\ / dev\ 结构。
rem 目录里可能还有早先手工复制的备份（把 Local Storage 直接平铺成
rem packaged-localstorage / dev-localstorage 那种），硬走后面的 robocopy
rem 会「一个文件都没复制却提示导入完成」，比报错更坑。
if not exist "%SRC%\app" if not exist "%SRC%\dev" (
  echo.
  echo   这份备份里既没有 app\ 也没有 dev\ 子目录，不是本脚本生成的格式。
  echo   它多半是早先手工复制的备份，请手工把里面的 Local Storage 放回原位置。
  echo.
  pause
  goto :pick_restore
)

rem ── 恢复前确认 ──
cls
echo.
echo   即将把下面这份备份导入回去：
echo       %SRC%
echo.
if exist "%APP_DATA%"  echo   覆盖目标（打包版）: %APP_DATA%
if exist "%DEV_DATA%"  echo   覆盖目标（开发版）: %DEV_DATA%
echo.
echo   注意：被覆盖的旧数据不会删除，会改名成
echo         ^<名称^>.before-restore-^<时间戳^> 留在原目录，可手工退回。
echo.
set "GO="
set /p "GO=确认导入？(y/N): "
if /I not "%GO%"=="y" goto :menu

echo.
echo [1/3] 检查 GUAQ 是否正在运行...
set "RUNNING="
call :check_running
if defined RUNNING (
  echo.
  echo   [X] GUAQ 仍在运行，无法覆盖 Local Storage（文件被占用）。
  echo       请完全退出 GUAQ（含托盘图标右键退出）后重试。
  echo.
  pause
  goto :menu
)

echo.
echo [2/3] 为将被覆盖的旧数据改名（不删除）...
call :stamp
rem 任何一项改名失败都必须中止，绝不能在旧文件仍占位时直接 robocopy 覆盖
set "STASH_FAIL="
if exist "%SRC%\app"  call :stash "%APP_DATA%" "app" "%SRC%\app"
if defined STASH_FAIL goto :restore_fail
if exist "%SRC%\dev"  call :stash "%DEV_DATA%" "dev" "%SRC%\dev"
if defined STASH_FAIL goto :restore_fail
if exist "%SRC%\dev"  call :stash "%DEV_DATA%\session" "dev-session" "%SRC%\dev\session"
if defined STASH_FAIL goto :restore_fail

echo.
echo [3/3] 写入备份数据...
if exist "%SRC%\app" (
  echo       - 打包版
  robocopy "%SRC%\app" "%APP_DATA%" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP >nul
  if errorlevel 8 (
    echo       [失败] 打包版写入出错（robocopy 退出码 8 及以上）。
    goto :restore_fail
  )
) else (
  echo       - 打包版：这份备份里没有，跳过
)
if exist "%SRC%\dev" (
  echo       - 开发版
  robocopy "%SRC%\dev" "%DEV_DATA%" /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP >nul
  if errorlevel 8 (
    echo       [失败] 开发版写入出错（robocopy 退出码 8 及以上）。
    goto :restore_fail
  )
) else (
  echo       - 开发版：这份备份里没有，跳过
)

echo.
echo ----------------------------------------------------------
echo   导入完成：%SEL%
echo ----------------------------------------------------------
echo   请启动 GUAQ 确认：听歌统计、我的收藏、歌单、播放队列是否都在。
echo.
echo   如果数据不对，把原目录里 *.before-restore-%STAMP% 改回原名即可退回。
echo.
pause
goto :menu

:restore_fail
echo.
echo 导入未完成。已改名的旧数据保留在原目录，不会被脚本删除。
echo 本次改名后缀：.before-restore-%STAMP%
echo.
echo 回退方法（先关闭 GUAQ，再按下面做）：
echo   1. 打开本次实际改过名的目录：
if exist "%APP_DATA%" echo        打包版 %APP_DATA%
if exist "%DEV_DATA%" echo        开发版 %DEV_DATA%
if exist "%DEV_DATA%\session" echo        开发版会话 %DEV_DATA%\session
echo   2. 把带 .before-restore-%STAMP% 后缀的文件或文件夹改回原名，去掉后缀。
echo   3. 若打包版已写入而开发版失败，两边都要检查并按需回退。
echo.
echo   查看待回退项示例（PowerShell，把路径换成上面实际目录）：
echo     Get-ChildItem -LiteralPath '实际目录' -Filter '*.before-restore-%STAMP%'
echo.
pause
exit /b 1

rem ============================================================
rem  子过程
rem ============================================================

rem 把 <base> 下即将被覆盖的项改名成 *.before-restore-<STAMP>
rem 只处理固定几项，其余文件由 robocopy /E 覆盖（/E 不会删除多余文件）
:stash
set "BASE=%~1"
set "TAG=%~2"
set "SBASE=%~3"
if not exist "%BASE%" exit /b 0
rem 只改名「备份里确实有、会被 robocopy 覆盖」的项：
rem 旧备份不含 cloud/backgrounds/新 JSON 时，当前目录里的这些数据必须留在原位，
rem 不能因为「先改名」把它们从生效位置挪走（虽然仍在 .before-restore-* 里可手工退回）。
rem 先做冲突预检，任何一项已有同名保留项就整组中止，避免同一次恢复里半改半不改。
for %%N in ("Local Storage" "Session Storage" "Preferences" "Local State" "Network" "cloud" "backgrounds" "mini-taskbar.json" "close-behavior.json") do (
  if exist "%BASE%\%%~N" if exist "%SBASE%\%%~N" (
    if exist "%BASE%\%%~N.before-restore-%STAMP%" (
      echo       - [%TAG%] %%~N 已有同名保留项，无法安全改名
      set "STASH_FAIL=1"
    )
  )
)
if defined STASH_FAIL exit /b 1
for %%N in ("Local Storage" "Session Storage" "Preferences" "Local State" "Network" "cloud" "backgrounds" "mini-taskbar.json" "close-behavior.json") do (
  if exist "%BASE%\%%~N" if exist "%SBASE%\%%~N" (
    move "%BASE%\%%~N" "%BASE%\%%~N.before-restore-%STAMP%" >nul 2>nul
    if errorlevel 1 (
      echo       - [%TAG%] %%~N 改名失败（可能仍被占用）
      set "STASH_FAIL=1"
    ) else (
      echo       - [%TAG%] %%~N -^> %%~N.before-restore-%STAMP%
    )
  )
)
if defined STASH_FAIL exit /b 1
exit /b 0

rem 检测 GUAQ / electron 是否在运行，命中则置 RUNNING=1
rem
rem find.exe 必须写绝对路径：Git Bash / MSYS / 部分开发环境会把自带的
rem POSIX find 塞进 PATH 前面，裸 `find /I "xxx"` 会变成 POSIX find，
rem 报 "find: '/I': No such file or directory" 且永远判定为「未运行」——
rem 于是备份/恢复会在应用还开着的时候照做，拿到被占用或半截的 leveldb。
:check_running
set "RUNNING="
"%SystemRoot%\System32\tasklist.exe" /NH /FI "IMAGENAME eq GUAQ.exe" 2>nul | "%SystemRoot%\System32\find.exe" /I "GUAQ.exe" >nul
if not errorlevel 1 set "RUNNING=1"
"%SystemRoot%\System32\tasklist.exe" /NH /FI "IMAGENAME eq electron.exe" 2>nul | "%SystemRoot%\System32\find.exe" /I "electron.exe" >nul
if not errorlevel 1 set "RUNNING=1"
if defined RUNNING (
  echo       [!] 检测到正在运行的进程。
) else (
  echo       [OK] 未发现运行中的 GUAQ。
)
exit /b 0

rem 生成 STAMP=YYYYMMDD-HHMMSS。
rem 三级兜底（按可用性从快到慢）：wmic → PowerShell → 随机数。
rem Win11 已把 wmic 移出默认安装，只靠它会永远落到随机数分支，
rem 备份目录名就变成 manual-12345，没法按时间排序。
:stamp
set "STAMP="
for /f "tokens=2 delims==" %%I in ('wmic os get localdatetime /value 2^>nul') do (
  if not defined STAMP set "STAMP=%%I"
)
if not defined STAMP (
  for /f "delims=" %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss" 2^>nul') do (
    if not defined STAMP set "STAMP=%%I"
  )
)
if defined STAMP if not "%STAMP:~8,1%"=="-" (
  set "STAMP=%STAMP:~0,8%-%STAMP:~8,2%%STAMP:~10,2%%STAMP:~12,2%"
)
if not defined STAMP set "STAMP=manual-%RANDOM%"
exit /b 0

:show_size
set "SZ=0"
for /f "usebackq" %%S in (`powershell -NoProfile -Command "(Get-ChildItem -LiteralPath '%~1' -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum" 2^>nul`) do set "SZ=%%S"
if "%SZ%"=="" set "SZ=0"
if "%SZ%"=="0" (
  echo   体积: 无法统计
) else (
  set /a MB=%SZ%/1048576
  echo   体积: 约 !MB! MB
)
exit /b 0

:open_dir
if not exist "%BACKUP_ROOT%" mkdir "%BACKUP_ROOT%" >nul 2>nul
start "" "%BACKUP_ROOT%"
goto :menu
