@echo off
chcp 936 >nul
rem 守护她的房间服务：进程没了 3 秒后自己拉起来；进程还在但 /api/health 不回话也拉起来。
rem 逻辑都在 supervise.mjs（Node），这个 bat 只是入口，编码和另外几个一键脚本保持一致。
rem 想彻底停掉，双击根目录的「5 停止房间服务.bat」——它会放一个 .room-stop 标记。
rem 想让守护「只报告、不自动重启」，在 she 目录下放一个 .room-no-auto-restart 空文件。
setlocal
call "%~dp0_env.bat"
if not defined NODE_EXE (
  echo [X] 找不到 node.exe，没法守护房间服务。
  pause
  exit /b 1
)
title 她的房间服务-不要关闭
"%NODE_EXE%" "%SHE%\supervise.mjs"
exit /b 0
