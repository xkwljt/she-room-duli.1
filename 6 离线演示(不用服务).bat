@echo off
chcp 936 >nul
echo  打开离线演示页，不需要任何服务，也不占网络端口。
call "%~dp0she\_env.bat"
if not defined NODE_EXE goto fallback
"%NODE_EXE%" "%~dp0she\open-page.mjs" "%~dp0she\她-离线演示.html"
exit /b 0
:fallback
echo  [X] 找不到 node.exe，只能用系统默认浏览器打开（可能进夸克）。
start "" "%~dp0she\她-离线演示.html"
pause
exit /b 1
