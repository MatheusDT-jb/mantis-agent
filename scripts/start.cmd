@echo off
rem Launcher that works regardless of the PowerShell execution policy. Arguments are passed to start.ps1.
rem Usage: scripts\start.cmd                  (asks Dev or Prod; for Dev, then the models and the data)
rem        scripts\start.cmd Dev | Prod
rem        scripts\start.cmd Dev Clean | Initial
rem        scripts\start.cmd Dev Initial Copilot                 (models: Local | Copilot)
rem        scripts\start.cmd Dev Initial -Yes -CheckUpdates     (also: -SkipUpdates, -SetupOnly)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
