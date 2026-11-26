@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
if defined NODE_EXE goto node_ok
echo [X] 找不到 node.exe，没法安装。
echo     请先打开一次 DeepSeek Harness 桌面端（或单独安装 Node.js 22 以上），再重试。
pause
exit /b 1
:node_ok
"%NODE_EXE%" "%~dp0setup\install.mjs"
echo.
pause
