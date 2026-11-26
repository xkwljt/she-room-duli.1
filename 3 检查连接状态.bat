@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
if defined NODE_EXE goto node_ok
echo [X] 找不到 node.exe，无法自检。
pause
exit /b 1
:node_ok
"%NODE_EXE%" "%SHE%\status.mjs"
echo.
pause
