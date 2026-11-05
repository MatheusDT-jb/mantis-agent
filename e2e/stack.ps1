# Starts an isolated Mantis stack for the e2e suites: AI worker, backend and Vite on their own ports, with their own
# data folder and CLI discovery file, so a test run never touches an environment started with scripts\start.ps1.
#   .\stack.ps1 -Data Clean -Models Local           # starts (waits until the three answer), writes .stack\stack.json
#   .\stack.ps1 -Stop                               # stops the processes it started
# The suites read BASE_URL (frontend) and API_URL (backend) from the environment: .\stack.ps1 prints them.
[CmdletBinding()]
param(
    [ValidateSet('Clean', 'Initial')] [string]$Data = 'Clean',
    [ValidateSet('Local', 'Copilot')] [string]$Models = 'Local',
    [int]$BackendPort = 5391,
    [int]$WorkerPort = 8391,
    [int]$FrontendPort = 5399,
    [switch]$Stop
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$state = Join-Path $PSScriptRoot '.stack'
$stateFile = Join-Path $state 'stack.json'

function Stop-Stack {
    if (-not (Test-Path $stateFile)) { return }
    $s = Get-Content $stateFile -Raw | ConvertFrom-Json
    foreach ($id in $s.pids) {
        # the process tree: dotnet run / npm start their own children
        Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" -ErrorAction SilentlyContinue |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    }
    Remove-Item $stateFile -Force
    Write-Host 'e2e stack stopped'
}

if ($Stop) { Stop-Stack; return }
Stop-Stack
foreach ($p in $BackendPort, $WorkerPort, $FrontendPort) {
    if (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue) { throw "Port $p is in use: pick other ports" }
}

New-Item -ItemType Directory -Force $state | Out-Null
$dataDir = Join-Path $env:TEMP "mantis-e2e-stack\$Data"
if ($Data -eq 'Clean' -and (Test-Path $dataDir)) { Remove-Item -Recurse -Force $dataDir }
New-Item -ItemType Directory -Force $dataDir, (Join-Path $state 'mantis-home') | Out-Null
$keyFile = Join-Path $state 'master-key.txt'
if (-not (Test-Path $keyFile)) { -join ((48..57) + (97..122) | Get-Random -Count 64 | ForEach-Object { [char]$_ }) | Set-Content $keyFile -NoNewline }
$internalKey = [guid]::NewGuid().ToString('N')
$api = "http://localhost:$BackendPort"
$web = "http://localhost:$FrontendPort"

# environment inherited by the three processes
$env:CAE_INTERNAL_KEY = $internalKey
$env:CAE_BACKEND_URL = $api
$env:CAE_LOCAL_MODELS = if ($Models -eq 'Copilot') { '0' } else { '1' }
$env:CAE_LAYA = if ($Models -eq 'Copilot') { '0' } else { '1' }
$env:PYTHONIOENCODING = 'utf-8'
$env:ASPNETCORE_URLS = $api
$env:ASPNETCORE_ENVIRONMENT = 'Development'
$env:Cae__Mode = 'Dev'
$env:Cae__DataProfile = $Data
$env:Cae__ModelsProfile = $Models
$env:Cae__DataDirectory = $dataDir
$env:Cae__InternalKey = $internalKey
$env:Cae__InternalBaseUrl = $api
$env:Cae__PublicUrl = $web
$env:Cae__Mcp__Url = "$api/mcp"
$env:Cae__SeedGoldenRecords = if ($Data -eq 'Initial') { 'true' } else { 'false' }
$env:Cae__SeedSampleDocuments = if ($Data -eq 'Initial') { 'true' } else { 'false' }
$env:Cae__Encryption__MasterKey = (Get-Content $keyFile -Raw).Trim()
$env:Worker__BaseUrl = "http://127.0.0.1:$WorkerPort"
$env:MANTIS_HOME = Join-Path $state 'mantis-home'
$env:BACKEND_URL = $api

$logs = @{ worker = Join-Path $state 'worker.log'; backend = Join-Path $state 'backend.log'; frontend = Join-Path $state 'frontend.log' }
$py = Join-Path $root 'ai-worker\.venv\Scripts\python.exe'
$procs = @(
    Start-Process -FilePath $py -ArgumentList '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', $WorkerPort `
        -WorkingDirectory (Join-Path $root 'ai-worker') -RedirectStandardOutput $logs.worker -RedirectStandardError "$($logs.worker).err" -WindowStyle Hidden -PassThru
    Start-Process -FilePath 'dotnet' -ArgumentList 'run', '--no-launch-profile' `
        -WorkingDirectory (Join-Path $root 'backend\Cae.Backend') -RedirectStandardOutput $logs.backend -RedirectStandardError "$($logs.backend).err" -WindowStyle Hidden -PassThru
    Start-Process -FilePath 'node' -ArgumentList 'node_modules/vite/bin/vite.js', '--port', $FrontendPort, '--strictPort' `
        -WorkingDirectory (Join-Path $root 'frontend') -RedirectStandardOutput $logs.frontend -RedirectStandardError "$($logs.frontend).err" -WindowStyle Hidden -PassThru
)
@{ pids = @($procs | ForEach-Object Id); api = $api; web = $web; data = $Data; models = $Models; dataDir = $dataDir; logs = $logs } |
    ConvertTo-Json | Set-Content $stateFile

function Wait-Url($url, $what) {
    for ($i = 0; $i -lt 180; $i++) {
        try { if ((Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200) { return } } catch { }
        Start-Sleep -Seconds 2
    }
    throw "$what did not start (see $state)"
}
Wait-Url "http://127.0.0.1:$WorkerPort/alive" 'AI worker'
Wait-Url "$api/alive" 'backend'
Wait-Url "$web/" 'frontend'
Write-Host "e2e stack ready ($Data data, $Models models)"
Write-Host "  `$env:BASE_URL = '$web'; `$env:API_URL = '$api'"
