@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
echo.
echo ============================================
echo    她画画的画板服务（ComfyUI + NoobAI-XL）
echo ============================================
echo.
if exist "%COMFY_PY%" goto py_ok
echo [X] 找不到画板服务：
echo     %COMFY_PY%
echo     可能装在别的盘，或者还没装。装好后再双击本脚本。
pause
exit /b 1

:py_ok
netstat -an | findstr ":8188" | findstr "LISTENING" >nul
if not errorlevel 1 goto online
echo [1/2] 8188 没起，正在后台拉起（窗口会最小化，别关它）
start "画板服务-请勿关闭" /D "%COMFY%" /MIN "%COMFY_PY%" "%COMFY%\main.py" --port 8188 --listen 127.0.0.1
goto wait
:online
echo [1/2] 画板服务已经在线，不重复启动

:wait
echo [2/2] 等它就绪 ...
set /a TRY=0
:loop
ping -n 2 127.0.0.1 >nul
"%NODE_EXE%" -e "fetch('http://127.0.0.1:8188/system_stats').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >nul 2>&1
if not errorlevel 1 goto ready
set /a TRY+=1
if %TRY% GEQ 45 goto slow
goto loop

:slow
echo.
echo [X] 等了 90 秒还没就绪。请看那个最小化的「画板服务-请勿关闭」窗口报了什么错。
echo     常见原因：显卡驱动太旧、显存被别的程序占满。
pause
exit /b 1

:ready
echo.
echo   [OK] 画板服务就绪：http://127.0.0.1:8188
echo.
echo        她下次坐到画板前，画出来就是真的 AI 图（一只小鲸鱼，768x768，约 12 秒）。
echo        模型 NoobAI-XL-v1.1，第一次出图要从磁盘读 7G，会多等十几秒，正常。
echo.
echo        这个最小化的窗口别关，关了画就退回简笔画。
echo        要停就双击「5 停止房间服务.bat」，会连画板一起停、把显存还你。
echo.
pause
exit /b 0
