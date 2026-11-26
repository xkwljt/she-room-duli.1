@echo off
chcp 936 >nul
rem 全套回归：跑 she 目录下所有 test-*.mjs，最后报总项数与失败数。
rem 只读、不碰真机状态；verify-p1 / verify-timeline 不进全套（理由见 接口清单.md 第 8 节）。
setlocal
call "%~dp0she\_env.bat"
if not defined NODE_EXE (
  echo [X] 找不到 node.exe，跑不了测试。
  pause
  exit /b 1
)
"%NODE_EXE%" "%SHE%\run-all-tests.mjs"
echo.
pause
