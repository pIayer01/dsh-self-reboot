@echo off
REM dsh-reboot.bat - restart the DeepSeek Harness host from inside dsh.
REM Usage: dsh-reboot.bat [delaySeconds] [--dry-run]
setlocal
set SCRIPT=%~dp0scripts\dsh-reboot.ps1
set DELAY=%~1
if "%DELAY%"=="" set DELAY=10
set EXTRA=
if /I "%~2"=="--dry-run" set EXTRA=-DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -DelaySeconds %DELAY% %EXTRA%
endlocal
