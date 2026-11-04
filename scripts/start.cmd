@echo off
rem Launcher that works regardless of the PowerShell execution policy.
rem Usage: scripts\start.cmd                  (asks Dev or Prod, then the data for Dev)
rem        scripts\start.cmd Dev | Prod
rem        scripts\start.cmd Dev Clean | Initial
if "%~1"=="" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
) else if "%~2"=="" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mode %1
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Mode %1 -Data %2
)
