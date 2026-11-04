@echo off
rem Destroys this repo's environment (processes, containers, volumes, images, data, dependencies); see destroy.ps1.
rem Works regardless of the PowerShell execution policy. Arguments are passed to destroy.ps1.
rem Usage: scripts\destroy.cmd                 (shows the plan, asks to type "destroy")
rem        scripts\destroy.cmd -DryRun         (only shows the plan)
rem        scripts\destroy.cmd -KeepData -KeepDeps -KeepVolumes -KeepImages -KeepOllama -Yes
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0destroy.ps1" %*
