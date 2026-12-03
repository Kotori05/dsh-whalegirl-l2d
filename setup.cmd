@echo off
rem DeepFish desktop pet - setup wizard (double-click or run in a terminal)
rem
rem   setup.cmd             interactive
rem   setup.cmd --check     check only
rem   setup.cmd --json      machine readable
rem   setup.cmd --native    also walk the native-runtime steps
rem
rem NOTE: keep this file ASCII-only (cmd.exe parses .cmd in the OEM code page).
rem The Chinese text lives in src/setup-wizard.js.
setlocal
chcp 65001 >nul 2>nul
cd /d "%~dp0"

set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if defined DSH_NODE_EXECUTABLE set "NODE_EXE=%DSH_NODE_EXECUTABLE%"
if not defined NODE_EXE if exist "%~dp0..\..\runtime\node\node.exe" set "NODE_EXE=%~dp0..\..\runtime\node\node.exe"
if not defined NODE_EXE (
  echo [error] node.exe not found. Install Node 18+ or put DSH's node on PATH.
  pause
  exit /b 2
)

"%NODE_EXE%" "%~dp0src\setup-wizard.js" %*
set "CODE=%ERRORLEVEL%"
echo.
if "%~1"=="" pause
exit /b %CODE%
