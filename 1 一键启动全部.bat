@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
if defined NODE_EXE goto node_ok
echo [X] 找不到 node.exe，无法启动。
echo     请先打开一次 DeepSeek Harness 桌面端（或单独安装 Node.js 22 以上），再重试。
pause
exit /b 1
:node_ok
echo.
echo ============================================
echo    她的房间 - 一键启动全部
echo ============================================
echo.
echo  需要你自己先做好的两件事：
echo    1. QQ 已登录你让她说消息用的那个号
echo    2. DeepSeek Harness 桌面端已经开着
echo  下面两步由本脚本完成。
echo.
netstat -an | findstr ":3100" | findstr "LISTENING" >nul
if not errorlevel 1 goto bridge_ok
if not exist "%BRIDGE%\start.bat" (
  echo [1/2] 没找到 QQ 桥接：%BRIDGE%
  echo       还没装桥接的话先看 README；装在别处就在 she\_local-env.bat 里写明。
  echo       这次只启动房间。
  goto bridge_done
)
echo [1/2] 桥接 3100 未在线，正在打开桥接启动窗口
start "QQ 桥接" /D "%BRIDGE%" "%BRIDGE%\start.bat"
echo       请看新弹出的窗口；若提示 QQ 未登录，先登录再重试。
goto bridge_done
:bridge_ok
echo [1/2] 桥接 3100 已在线，跳过
:bridge_done
echo.
echo [2/2] 房间服务
call "%SHE%\_launch-room.bat"
if errorlevel 1 goto boom
echo.
echo ============================================
"%NODE_EXE%" "%SHE%\status.mjs"
echo.
echo  最小化的「她的房间服务-不要关闭」窗口别关，关了房间就没了。
echo  页面地址: http://127.0.0.1:8790/player-v9.html
echo.
pause
exit /b 0
:boom
echo.
echo  启动没成功，按任意键关闭。
pause
exit /b 1
