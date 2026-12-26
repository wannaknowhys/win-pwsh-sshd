@echo off
pushd "%~dp0"

if not exist "node_modules" (
  call npm install --no-package-lock
  if errorlevel 1 goto :fail
)

if not exist "config.json" (
  copy "config.example.json" "config.json"
  if errorlevel 1 goto :fail
)

node src\init-keys.js

:fail
popd
pause
