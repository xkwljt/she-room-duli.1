@echo off
rem 公共环境：由「镜头」根目录的启动脚本 call，不用单独双击。
set "SHE=%~dp0"
set "SHE=%SHE:~0,-1%"
rem 下面这些路径都能被 she\_local-env.bat 覆盖（不存在就按默认值）。
if exist "%~dp0_local-env.bat" call "%~dp0_local-env.bat"
rem QQ 桥接目录：_local-env.bat 没写的话，等下面找到 node 之后再问 she\paths.mjs
rem  （它会看「安装.bat」记下的 local-paths.json，再退到官方安装位置，最后是发布包自带的那份）。
rem 画板服务（ComfyUI）是可选的：不填她就画不出图（会如实说），其他都正常。
rem 装了的话在 _local-env.bat 里 set "COMFY=<ComfyUI 目录>"。
if not defined COMFY set "COMFY="
set "COMFY_PY=%COMFY%\venv\Scripts\python.exe"
set "COMFY_PORT=8188"
set "NODE_EXE="
for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%N"
if not defined NODE_EXE for /d %%V in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%V\node.exe" set "NODE_EXE=%%V\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE_EXE if exist "%BRIDGE%\node-path.txt" set /p NODE_EXE=<"%BRIDGE%\node-path.txt"
if defined NODE_EXE set "NODE_EXE=%NODE_EXE:"=%"
if not defined BRIDGE if defined NODE_EXE call :bridge_dir
if not defined BRIDGE set "BRIDGE=%USERPROFILE%\Documents\deepseek-harness\default-workspace\qq-bridge"
exit /b 0
:bridge_dir
set "SHE_BRIDGE_DIR_FILE=%TEMP%\she-bridge-dir.txt"
del "%SHE_BRIDGE_DIR_FILE%" >nul 2>nul
"%NODE_EXE%" "%SHE%\bridge-dir.mjs" "%SHE_BRIDGE_DIR_FILE%" >nul 2>nul
if not exist "%SHE_BRIDGE_DIR_FILE%" exit /b
set /p BRIDGE=<"%SHE_BRIDGE_DIR_FILE%"
del "%SHE_BRIDGE_DIR_FILE%" >nul 2>nul
exit /b
