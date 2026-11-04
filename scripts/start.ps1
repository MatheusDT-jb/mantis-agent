<#
.SYNOPSIS
  Starts the Corporate Actions Agent with .NET Aspire.
  Asks for the environment (Development or Production-style) and, for Development, which data to start with
  (no data / initial data). Then checks prerequisites, stops any environment of this repo that is already running
  (processes and containers; data is kept), and runs the AppHost.
.EXAMPLE
  .\scripts\start.ps1                        # interactive
  .\scripts\start.ps1 -Mode Dev -Data Clean  # empty environment (recreated at every start)
  .\scripts\start.ps1 -Mode Dev -Data Initial
  .\scripts\start.ps1 -Mode Prod
#>
param(
    [ValidateSet("Dev", "Prod", "")][string]$Mode = "",
    [ValidateSet("Clean", "Initial", "")][string]$Data = ""
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

function Check($name, [scriptblock]$test, $fix) {
    try { $ok = & $test } catch { $ok = $false }
    if ($ok) { Write-Host "  [ok]  $name" -ForegroundColor Green; return $true }
    Write-Host "  [x]   $name  ->  $fix" -ForegroundColor Red; return $false
}

# Stops an environment of this repository that is already running (Development processes and/or Production-style
# containers), so the new one starts on free ports. Data is kept: Docker volumes and data/ are never touched.
function Stop-RunningEnvironment {
    $ErrorActionPreference = "Continue"
    $all = @(Get-CimInstance Win32_Process)
    $byId = @{}; $children = @{}
    foreach ($p in $all) {
        $byId[[int]$p.ProcessId] = $p
        $children[[int]$p.ParentProcessId] = @($children[[int]$p.ParentProcessId]) + [int]$p.ProcessId
    }
    # Never touch this script or its ancestors (e.g. the cmd.exe running start.cmd).
    $protected = @{}
    $cur = [int]$PID
    while ($cur -and -not $protected.ContainsKey($cur)) {
        $protected[$cur] = $true
        $cur = if ($byId.ContainsKey($cur)) { [int]$byId[$cur].ParentProcessId } else { 0 }
    }

    $repo = [regex]::Escape($root)
    $appHostIds = @($all | Where-Object {
            $_.Name -eq 'Cae.AppHost.exe' -or ($_.Name -in 'dotnet.exe', 'aspire.exe' -and $_.CommandLine -match 'Cae\.AppHost') } |
        ForEach-Object { [int]$_.ProcessId })
    # Aspire's orchestrator (DCP) watches the AppHost with --monitor <pid> and owns the dashboard and every service.
    $dcpIds = @($all | Where-Object { $_.Name -eq 'dcp.exe' -and $_.CommandLine -match '--monitor (\d+)' -and $appHostIds -contains [int]$Matches[1] } |
        ForEach-Object { [int]$_.ProcessId })
    # Services orphaned by an earlier crash (no AppHost/DCP parent anymore).
    $strayIds = @($all | Where-Object {
            $c = $_.CommandLine
            $_.Name -eq 'Cae.Backend.exe' -or
            ($_.Name -eq 'dotnet.exe' -and $c -match 'Cae\.Backend\.csproj') -or
            ($_.Name -in 'uvicorn.exe', 'python.exe' -and $c -match $repo -and $c -match 'uvicorn') -or
            ($_.Name -eq 'node.exe' -and $c -match $repo -and $c -match 'vite') } |
        ForEach-Object { [int]$_.ProcessId })

    $targets = New-Object System.Collections.Generic.List[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    foreach ($id in $appHostIds + $dcpIds + $strayIds) { $queue.Enqueue($id) }
    while ($queue.Count) {
        $id = $queue.Dequeue()
        if ($protected.ContainsKey($id) -or $targets.Contains($id)) { continue }
        $targets.Add($id)
        foreach ($c in @($children[$id])) { if ($c) { $queue.Enqueue([int]$c) } }
    }

    $containers = @()
    if (Get-Command docker -ErrorAction SilentlyContinue) {
        $containers = @(docker ps -aq --filter "label=cae.app=corporate-actions-agent" 2>$null | Where-Object { $_ })
    }
    if ($targets.Count -eq 0 -and $containers.Count -eq 0) {
        Write-Host "`nNo running environment found." -ForegroundColor DarkGray
        return
    }

    Write-Host "`nStopping the running environment ($($targets.Count) process(es), $($containers.Count) container(s))..." -ForegroundColor Cyan
    # 1) Stop the AppHost first: DCP notices and shuts its resources down cleanly (containers included).
    foreach ($id in $appHostIds) { if (-not $protected.ContainsKey($id)) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } }
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and @($dcpIds | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count) {
        Start-Sleep -Milliseconds 500
    }
    # 2) Force-stop whatever is left (children first is not required on Windows).
    foreach ($id in $targets) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
    # 3) Remove leftover Production-style containers (named volumes, i.e. the data, are kept).
    if (Get-Command docker -ErrorAction SilentlyContinue) {
        $left = @(docker ps -aq --filter "label=cae.app=corporate-actions-agent" 2>$null | Where-Object { $_ })
        if ($left.Count) { docker rm -f $left 2>$null | Out-Null }
    }
    Start-Sleep -Seconds 2
    Write-Host "  [ok]  previous environment stopped" -ForegroundColor Green
}

if (-not $Mode) {
    Write-Host ""
    Write-Host "Which environment do you want to start?" -ForegroundColor Cyan
    Write-Host "  [1] Development       - SQLite, services run natively (dotnet / uv / npm), host Ollama"
    Write-Host "  [2] Production-style  - everything in Docker containers (WSL2), PostgreSQL, SeaweedFS (S3), Ollama container"
    $answer = Read-Host "Choose 1 or 2 [1]"
    $Mode = if ($answer -eq "2") { "Prod" } else { "Dev" }
}
if ($Mode -eq "Dev" -and -not $Data) {
    Write-Host ""
    Write-Host "Which data do you want to start with?" -ForegroundColor Cyan
    Write-Host "  [1] No data       - empty environment: no documents, no golden records, no runs (recreated at every start)"
    Write-Host "  [2] Initial data  - the 8 sample notices + default golden records (persistent, keeps your previous work)"
    $answer = Read-Host "Choose 1 or 2 [2]"
    $Data = if ($answer -eq "1") { "Clean" } else { "Initial" }
}

Write-Host "`nChecking prerequisites for $Mode mode..." -ForegroundColor Cyan
$ok = $true
$ok = (Check ".NET 10 SDK" { (dotnet --list-sdks) -match "^10\." } "winget install Microsoft.DotNet.SDK.10") -and $ok
if ($Mode -eq "Dev") {
    $ok = (Check "uv (Python 3.12)" { uv --version } "winget install astral-sh.uv; uv python install 3.12") -and $ok
    $ok = (Check "Node.js / npm" { npm.cmd --version } "winget install OpenJS.NodeJS.LTS") -and $ok
    $ok = (Check "Ollama running on :11434" { (Invoke-RestMethod http://localhost:11434/api/tags -TimeoutSec 3) -ne $null } "winget install Ollama.Ollama; start the Ollama app") -and $ok
    $ok = (Check "Model llama3.1:8b pulled" { ((Invoke-RestMethod http://localhost:11434/api/tags -TimeoutSec 3).models.name) -contains "llama3.1:8b" } "ollama pull llama3.1:8b") -and $ok
} else {
    $ok = (Check "WSL2" { (wsl --status) -ne $null } "wsl --install") -and $ok
    $ok = (Check "Docker engine (WSL2 backend)" { docker info --format "{{.ServerVersion}}" } "Install/start Docker Desktop with the WSL2 backend") -and $ok
}
if (-not $ok) { Write-Host "`nFix the items above and run again." -ForegroundColor Yellow; exit 1 }

Stop-RunningEnvironment

Write-Host "`nStarting Aspire AppHost ($Mode$(if ($Mode -eq 'Dev') { ", $Data data" })). The dashboard URL (with login token) is printed below." -ForegroundColor Cyan
if ($Mode -eq "Prod") { Write-Host "First run builds 4 images and pulls the Llama model into the Ollama container: this takes a while." -ForegroundColor Yellow }
$appArgs = @("--mode", $Mode)
if ($Mode -eq "Dev") { $appArgs += @("--data", $Data) }
Push-Location $root
try { dotnet run --project aspire/AppHost/Cae.AppHost.csproj --launch-profile http -- @appArgs }
finally { Pop-Location }
