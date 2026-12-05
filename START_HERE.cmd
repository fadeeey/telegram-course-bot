@echo off
setlocal
if not exist "%~dp0START_HERE.md" (
  echo START_HERE.md was not found next to this file.
  pause
  exit /b 1
)
start "" "%~dp0START_HERE.md"
endlocal
