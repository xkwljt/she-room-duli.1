@echo off
chcp 936 >nul
rem 可选宿主：用 Edge/Chrome 的 --app 模式开一个没有地址栏和标签栏的窗口，不装任何依赖。
rem 默认形态不变 —— 双击「2 打开她的房间.bat」仍然是普通标签页。
rem 用独立配置目录，保证下面几个「别把我节流」的参数真的生效（复用已开的浏览器会被忽略）。
rem 想改窗口大小/位置，直接改下面四行。
setlocal
set "URL=http://127.0.0.1:8790/player-v9.html"
set "W=1000"
set "H=640"
set "X=60"
set "Y=60"
set "EXE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EXE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EXE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EXE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined EXE if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined EXE if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined EXE if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "EXE=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined EXE (
  echo [i] 没找到 Edge/Chrome，退回普通标签页打开。
  start "" "%URL%"
  exit /b 0
)
echo [OK] 无边框窗口打开她的房间；关掉这个窗口不影响服务。
start "" "%EXE%" --app="%URL%" --user-data-dir="%TEMP%\she-room-app" --window-size=%W%,%H% --window-position=%X%,%Y% --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=CalculateNativeWinOcclusion --no-first-run --no-default-browser-check
exit /b 0
