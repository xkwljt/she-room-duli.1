@echo off
chcp 936 >nul
setlocal
call "%~dp0she\_env.bat"
echo.
echo  正在重启 QQ 桥接，会新开一个守护窗口。
echo  重启期间她会短暂断线，房间服务不受影响。
echo.
cd /d "%BRIDGE%"
call "restart.bat"
echo.
echo  如果上面提示「仍有桥接进程存活」，按它列出的 PID 手动结束再点一次。
pause
