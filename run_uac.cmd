@echo off
fltmc >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  goto :EOF
)

pushd "%~dp0"

node src\server.js

popd
pause
