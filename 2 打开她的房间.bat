@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
if defined NODE_EXE goto node_ok
echo [X] 找不到 node.exe，无法启动。
pause
exit /b 1
:node_ok
echo.
echo   打开她的房间（只启动房间服务，不碰桥接）
echo.
call "%SHE%\_launch-room.bat"
if errorlevel 1 goto boom
echo.
"%NODE_EXE%" "%SHE%\status.mjs"
echo.
echo  最小化的「她的房间服务-请勿关闭」窗口别关，关了端口就没了。
pause
exit /b 0
:boom
echo.
echo  启动没成功，按任意键关闭。
pause
exit /b 1
