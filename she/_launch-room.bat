@echo off
rem 启动房间服务，等它真的能回话了再打开页面。由根目录脚本 call。
setlocal
set "SHE_PORT=8790"
set "SHE_MIRROR_PORT=8780"
call "%~dp0_env.bat"
if not defined NODE_EXE goto no_node
"%NODE_EXE%" -e "const fs=require('fs');const s=fs.readFileSync(process.argv[1],'utf8');const m=s.match(/const VERSION\s*=\s*'([^']+)'/);const want=m?m[1]:null;fetch('http://127.0.0.1:8790/api/health').then(r=>r.json()).then(j=>process.exit(want&&j&&j.version===want?0:1)).catch(()=>process.exit(1))" "%SHE%\serve.mjs" >nul 2>&1
if not errorlevel 1 goto already
echo  [i] 房间服务没起，或跑的不是磁盘上这一版：先停掉旧实例，再用新代码起一次 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%SHE%\stop-room.ps1" >nul 2>&1
ping -n 2 127.0.0.1 >nul 2>&1
echo  正在启动 8790 主口 + 8780 只读镜像 ...
del "%SHE%\.room-stop" >nul 2>&1
start "she-room" /D "%SHE%" /MIN "%SHE%\_supervise-room.bat"
set /a TRY=0
:wait
ping -n 2 127.0.0.1 >nul 2>&1
"%NODE_EXE%" -e "fetch('http://127.0.0.1:8790/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>&1
if not errorlevel 1 goto ready
set /a TRY+=1
if %TRY% GEQ 20 goto failed
goto wait
:already
echo  [OK] 房间服务已经在线，不重复启动
goto ready
:ready
rem 画板服务顺手带起来，已经在跑就不管它；没装就不管。
netstat -an | findstr ":8188" | findstr "LISTENING" >nul
if not errorlevel 1 goto easel_ok
if not exist "%COMFY_PY%" goto easel_ok
start "画板服务-请勿关闭" /D "%COMFY%" /MIN "%COMFY_PY%" "%COMFY%\main.py" --port 8188 --listen 127.0.0.1
echo  [..] 画板服务在后台起，第一次要 20 到 40 秒，页面先不等它
goto easel_done
:easel_ok
if exist "%COMFY_PY%" echo  [OK] 画板服务已经在后台
:easel_done
echo  [OK] 房间服务已就绪，正在打开页面
"%NODE_EXE%" "%SHE%\open-page.mjs" "http://127.0.0.1:8790/player-v9.html"
exit /b 0
:no_node
echo [X] 找不到 node.exe，没法启动房间服务。
echo     确认 WorkBuddy 或 DeepSeek Harness 的 node 在运行，或先开一次它们。
pause
exit /b 1
:failed
echo  [X] 等了 20 秒服务还没起来，请看那个最小化的服务窗口报了什么错
echo      也可以双击根目录「3 检查连接状态.bat」看哪一段不通。
exit /b 1
