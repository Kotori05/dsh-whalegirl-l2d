@echo off
rem DeepFish desktop pet - one-click self test (double-click or run in a terminal)
rem
rem   test.cmd                    full: env -> doctor -> unit -> no-exe smoke -> SDK/renderer
rem   test.cmd --quick            doctor + unit only (~10s)
rem   test.cmd --electron         also run the Electron window smoke (downloads ~130 MB)
rem   test.cmd --clean            remove reports and temp dirs (restore)
rem   test.cmd --dry-run          only list the steps
rem   test.cmd --acceptance       also run the runtime acceptance check (processes + logs)
rem
rem NOTE: keep this file ASCII-only and CRLF. cmd.exe parses .cmd in the OEM code
rem page and only treats CRLF as a line break. Chinese messages live in the Node
rem script (selftest.mjs), which writes proper UTF-8 / console Unicode.
setlocal
chcp 65001 >nul 2>nul
cd /d "%~dp0"

set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if defined DSH_NODE_EXECUTABLE set "NODE_EXE=%DSH_NODE_EXECUTABLE%"
if not defined NODE_EXE if exist "%~dp0..\..\runtime\node\node.exe" set "NODE_EXE=%~dp0..\..\runtime\node\node.exe"
if not defined NODE_EXE (
  echo [error] node.exe not found. Install Node 18+ or put DSH's node on PATH.
  echo         You can also set DSH_NODE_EXECUTABLE to the full path of node.exe.
  pause
  exit /b 2
)

set "ACCEPT="
for %%A in (%*) do if /i "%%A"=="--acceptance" set "ACCEPT=1"

"%NODE_EXE%" "%~dp0scripts\selftest.mjs" %*
set "CODE=%ERRORLEVEL%"

if defined ACCEPT call :acceptance
if errorlevel 1 set "CODE=1"

echo.
if "%~1"=="" pause
exit /b %CODE%

:acceptance
echo.
echo === Runtime acceptance ===
if not exist "%~dp0scripts\acceptance-check.ps1" (
  echo   skipped: scripts\acceptance-check.ps1 not found
  exit /b 0
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\acceptance-check.ps1"
if errorlevel 1 (
  echo   note: runtime acceptance reported a problem
  exit /b 1
)
exit /b 0
