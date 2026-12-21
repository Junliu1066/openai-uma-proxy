@echo off
setlocal
cd /d "%~dp0.." || exit /b 1
node.exe windows\start.mjs
if errorlevel 1 (pause & exit /b 1)
