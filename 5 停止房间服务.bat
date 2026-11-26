@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
echo.
echo  正在停止房间服务（8790 主口 + 8780 只读镜像）...
echo stop > "%SHE%\.room-stop"
powershell -NoProfile -ExecutionPolicy Bypass -File "%SHE%\stop-room.ps1"
echo.
echo  正在停止画板服务（8188）...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 8188 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }"
echo  [OK] 画板服务已停，显存还给你了。
echo.
echo  停止后想再开，双击「2 打开她的房间.bat」。
pause
