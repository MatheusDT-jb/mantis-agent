<#
.SYNOPSIS
  Sets up and starts Mantis with .NET Aspire.
.DESCRIPTION
  1. Asks for the environment (Development or Production-style) and, for Development, which AI models to use
     (local models + Copilot, or Copilot only for machines that cannot run local models) and which data to start with.
  2. Checks every prerequisite of that mode and offers to install/start what is missing:
       both modes  .NET 10 SDK, Aspire CLI (pinned to the AppHost SDK version: the AppHost runs DCP from it)
       Development uv + Python 3.12, Node.js >= 22.12, Visual C++ runtime; with local models also Ollama (running)
                   + the LLM model; with Copilot only, that the GitHub Copilot API is reachable
       Production  WSL2, Docker Desktop (running, Linux containers)
  3. Checks the toolchain for updates (.NET SDK, Aspire CLI, uv, Python, Node.js, Ollama + model, Docker Desktop)
     and offers to apply them.
  4. Stops any environment of this repo that is already running (processes and containers; data is kept).
  5. Development: sets up the project (dotnet local tools, Python packages, npm packages) and pre-downloads the
     RapidOCR models, the Laya model (local models only) and the Copilot runtime so the first run does not wait.
     Both modes: (re)installs the global `mantis` command from this checkout, so it always runs the current code.
  6. Runs the AppHost (Development also gets "--models Local|Copilot").
.PARAMETER Models
  Development only: Local (Llama via Ollama + Laya on this machine, Copilot for investigation/chat) or Copilot (no
  local models). Asked when omitted.
.PARAMETER Yes
  Answer yes to every install/start/update prompt (unattended setup).
.PARAMETER SkipUpdates
  Skip the toolchain update check (offline or faster start).
.PARAMETER CheckUpdates
  Also report outdated project packages (Aspire, NuGet, dotnet-ef, Python, npm). Report only: nothing is changed.
.PARAMETER SetupOnly
  Check and set up the environment, then exit without stopping or starting anything.
.EXAMPLE
  .\scripts\start.ps1                        # interactive
  .\scripts\start.ps1 -Mode Dev -Data Clean  # empty environment (recreated at every start)
  .\scripts\start.ps1 -Mode Dev -Data Initial -Yes
  .\scripts\start.ps1 -Mode Dev -Data Initial -Models Copilot   # no local models
  .\scripts\start.ps1 -Mode Prod
  .\scripts\start.ps1 -Mode Dev -SetupOnly -CheckUpdates
#>
param(
    [ValidateSet("Dev", "Prod", "")][string]$Mode = "",
    [ValidateSet("Clean", "Initial", "")][string]$Data = "",
    [ValidateSet("Local", "Copilot", "")][string]$Models = "",
    [switch]$Yes,
    [switch]$SkipUpdates,
    [switch]$CheckUpdates,
    [switch]$SetupOnly
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"  # the Invoke-WebRequest progress bar is very slow on Windows PowerShell 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$root = Split-Path -Parent $PSScriptRoot

function Update-SessionPath {
    $parts = @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'),
        (Join-Path $env:USERPROFILE '.dotnet\tools'))
    $env:Path = ($parts | Where-Object { $_ }) -join ';'
}
Update-SessionPath

# ---- Project facts (read from the repo so the checks follow the code) -------------------------------------------
$aspireSdkVersion = $null
if ((Get-Content (Join-Path $root 'aspire\AppHost\Cae.AppHost.csproj') -Raw) -match 'Aspire\.AppHost\.Sdk/([\d.]+)') { $aspireSdkVersion = $Matches[1] }
$pythonVersion = '3.12'
if ((Get-Content (Join-Path $root 'ai-worker\pyproject.toml') -Raw) -match 'requires-python\s*=\s*">=\s*(\d+\.\d+)') { $pythonVersion = $Matches[1] }
$nodeMinimum = [version]'22.12.0'  # Vite 8 needs ^20.19 || >=22.12; the project targets Node.js 22
$llmModel = 'llama3.1:8b'          # same default and overrides as the AppHost (LlmModel setting)
foreach ($f in 'appsettings.json', 'appsettings.Development.json') {
    try { $j = Get-Content (Join-Path $root "aspire\AppHost\$f") -Raw | ConvertFrom-Json; if ($j.LlmModel) { $llmModel = $j.LlmModel } } catch { }
}
if ($env:LlmModel) { $llmModel = $env:LlmModel }
$llmModelTag = if ($llmModel -match ':') { $llmModel } else { "${llmModel}:latest" }
$script:offline = $false

# ---- Generic helpers ----------------------------------------------------------------------------------------------
function Write-Status([string]$Tag, [string]$Text, [string]$Color) { Write-Host ("  {0,-6}{1}" -f $Tag, $Text) -ForegroundColor $Color }

function Write-Ok([string]$Name, $Detail) {
    $suffix = if ($Detail -is [string] -and $Detail) { "  ($Detail)" } else { "" }
    Write-Status '[ok]' "$Name$suffix" Green
}

function Confirm-Action([string]$Question) {
    if ($Yes) { Write-Host "        $Question [Y/n] y (-Yes)" -ForegroundColor DarkGray; return $true }
    $a = Read-Host "        $Question [Y/n]"
    return ($a -match '^\s*$|^\s*(y|yes|s|sim)\s*$')
}

# Runs a native command showing its output; returns $true when it exits with 0.
function Invoke-Native([scriptblock]$Command) {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    try { & $Command | Out-Host } catch { Write-Host "        $($_.Exception.Message)" -ForegroundColor Red; return $false }
    return ($LASTEXITCODE -eq 0)
}

# Runs a native command silently; returns @{ Ok; Output } so the output can be shown on failure.
function Invoke-Captured([scriptblock]$Command) {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    try { $out = @(& $Command 2>&1 | ForEach-Object { "$_" }) } catch { return [pscustomobject]@{ Ok = $false; Output = @("$_") } }
    return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Output = $out }
}

function Write-Failure([string]$Name, $Result) {
    Write-Status '[x]' $Name Red
    $Result.Output | Select-Object -Last 15 | ForEach-Object { Write-Host "        $_" -ForegroundColor DarkGray }
}

# Evaluates a check; a truthy result means OK (a string result is shown next to the name).
function Test-Quiet([scriptblock]$Test) {
    $ErrorActionPreference = 'Continue'
    try { $r = & $Test } catch { $r = $null }
    if ($r -is [array]) { $r = if ($r.Count) { $r[-1] } else { $null } }
    return $r
}

function Wait-Until([scriptblock]$Condition, [int]$Seconds, [string]$What) {
    Write-Host "        waiting for $What " -NoNewline -ForegroundColor DarkGray
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-Quiet $Condition) { Write-Host " ready" -ForegroundColor DarkGray; return $true }
        Write-Host "." -NoNewline -ForegroundColor DarkGray
        Start-Sleep -Seconds 2
    }
    Write-Host " timed out" -ForegroundColor Yellow
    return $false
}

# Checks a prerequisite; when it fails, offers to fix it (install/start) and checks again.
function Confirm-Requirement {
    param([string]$Name, [scriptblock]$Test, [string]$FixText, [scriptblock]$Fix, [string]$Question)
    $r = Test-Quiet $Test
    if ($r) { Write-Ok $Name $r; return $true }
    Write-Status '[x]' $Name Red
    if ($Fix) {
        if (-not $Question) { $Question = "Install now? ($FixText)" }
        if (Confirm-Action $Question) {
            $ErrorActionPreference = 'Continue'
            try { $null = & $Fix } catch { Write-Host "        $($_.Exception.Message)" -ForegroundColor Red }
            Update-SessionPath
            $r = Test-Quiet $Test
            if ($r) { Write-Ok $Name $r; return $true }
            Write-Status '[x]' "$Name - still not available (a new terminal or a restart may be needed)" Red
        }
    }
    Write-Host "        Fix: $FixText" -ForegroundColor Yellow
    return $false
}

function ConvertTo-Version([string]$Text) {
    if ($Text -match '(\d+)\.(\d+)\.(\d+)') { return [version]"$($Matches[1]).$($Matches[2]).$($Matches[3])" }
    if ($Text -match '(\d+)\.(\d+)') { return [version]"$($Matches[1]).$($Matches[2])" }
    return $null
}

function Test-Winget { return [bool](Get-Command winget -ErrorAction SilentlyContinue) }

function Install-WingetPackage([string]$Id) {
    if (-not (Test-Winget)) { Write-Host "        winget is not available: install '$Id' manually." -ForegroundColor Yellow; return $false }
    return Invoke-Native { winget install --id $Id -e --source winget --accept-package-agreements --accept-source-agreements --disable-interactivity }
}

function Test-WingetPackage([string]$Id) {
    if (-not (Test-Winget)) { return $false }
    $ErrorActionPreference = 'Continue'
    $out = @(winget list --id $Id -e --accept-source-agreements --disable-interactivity 2>$null)
    return [bool]($out -match "(^|\s)$([regex]::Escape($Id))(\s|$)")
}

# Upgrades the first of $Ids that winget manages; tools installed another way get a hint instead.
function Update-WingetPackage([string[]]$Ids, [string]$Where) {
    foreach ($wingetId in $Ids) {
        if (Test-WingetPackage $wingetId) {
            return Invoke-Native { winget upgrade --id $wingetId -e --source winget --accept-package-agreements --accept-source-agreements --disable-interactivity }
        }
    }
    Write-Host "        Not installed through winget ($Where): update it with the tool that installed it." -ForegroundColor Yellow
    return $false
}

# GET with a short timeout; after a network failure (no response at all) the remaining checks are skipped.
function Get-Remote([string]$Url, [switch]$Raw, [hashtable]$Headers = @{}) {
    if ($script:offline) { return $null }
    try {
        if ($Raw) { return Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 8 -Headers $Headers }
        return Invoke-RestMethod -Uri $Url -UseBasicParsing -TimeoutSec 8 -Headers $Headers
    } catch {
        if (-not $_.Exception.Response) { $script:offline = $true }
        return $null
    }
}

# Any HTTP answer (even 401/404) means the host is reachable; returns the status code, or $null without an answer.
function Test-HttpReachable([string]$Url) {
    try { return [int](Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 8 -Method Head).StatusCode }
    catch { if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }; return $null }
}

function Get-NuGetLatest([string]$Id, [int]$Major = 0) {
    $index = Get-Remote "https://api.nuget.org/v3-flatcontainer/$($Id.ToLowerInvariant())/index.json"
    if (-not $index) { return $null }
    return $index.versions | Where-Object { $_ -notmatch '-' } | ForEach-Object { [version]$_ } |
        Where-Object { -not $Major -or $_.Major -eq $Major } | Sort-Object -Descending | Select-Object -First 1
}

# ---- Tool helpers -------------------------------------------------------------------------------------------------
function Get-OllamaApi([string]$Path) { return Invoke-RestMethod "http://localhost:11434$Path" -TimeoutSec 3 -UseBasicParsing }

function Start-Ollama {
    $app = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama app.exe'
    if (Test-Path $app) { Start-Process $app } else { Start-Process ollama -ArgumentList 'serve' -WindowStyle Hidden }
    return Wait-Until { (Get-OllamaApi '/api/version').version } 60 'Ollama'
}

# Digest of the model manifest in the Ollama registry (same value as "digest" in /api/tags).
function Get-OllamaRemoteDigest([string]$Model) {
    if ($Model -notmatch '^(?:(?<ns>[^/:]+)/)?(?<name>[^/:]+)(?::(?<tag>[^/:]+))?$') { return $null }
    $ns = if ($Matches.ns) { $Matches.ns } else { 'library' }
    $tag = if ($Matches.tag) { $Matches.tag } else { 'latest' }
    $resp = Get-Remote "https://registry.ollama.ai/v2/$ns/$($Matches.name)/manifests/$tag" -Raw `
        -Headers @{ Accept = 'application/vnd.docker.distribution.manifest.v2+json' }
    if (-not $resp) { return $null }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($resp.RawContentStream.ToArray())) -replace '-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Get-DockerEngineOs {
    $ErrorActionPreference = 'Continue'
    $os = docker info --format '{{.OSType}}' 2>$null
    if ($LASTEXITCODE -eq 0 -and $os) { return "$os".Trim() }
    return $null
}

function Start-DockerDesktop {
    $exe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (-not (Test-Path $exe)) { Write-Host "        $exe not found" -ForegroundColor Yellow; return $false }
    Start-Process $exe
    return Wait-Until { (Get-DockerEngineOs) -eq 'linux' } 240 'the Docker engine'
}

# Aspire CLI version: global dotnet tool first, then a standalone install on PATH.
function Get-AspireCliVersion {
    $ErrorActionPreference = 'Continue'
    foreach ($line in @(dotnet tool list -g 2>$null)) { if ($line -match '^\s*aspire\.cli\s+(\S+)') { return $Matches[1] } }
    if (Get-Command aspire -ErrorAction SilentlyContinue) {
        $v = (@(aspire --version 2>$null) -join ' ')
        if ($v -match '(\d+\.\d+\.\d+)') { return $Matches[1] }
    }
    return $null
}

function Test-AspireCliIsDotnetTool {
    $ErrorActionPreference = 'Continue'
    return [bool](@(dotnet tool list -g 2>$null) -match '^\s*aspire\.cli\s')
}

# ---- Toolchain updates --------------------------------------------------------------------------------------------
# Several copies of a tool on PATH (e.g. one from winget and one from another installer) make updates look like they
# did nothing, because only the first copy is used.
function Write-ShadowNote([string]$Command) {
    $copies = @(Get-Command $Command -All -CommandType Application -ErrorAction SilentlyContinue |
            Where-Object { $_.Source -match '\.exe$' } | ForEach-Object { $_.Source } | Sort-Object -Unique)
    if ($copies.Count -lt 2) { return }
    $first = (Get-Command $Command -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    Write-Host "        note: $($copies.Count) copies of $Command on PATH; only the first one is used:" -ForegroundColor DarkGray
    foreach ($c in @($first) + @($copies | Where-Object { $_ -ne $first })) {
        $ErrorActionPreference = 'Continue'
        $v = ConvertTo-Version "$(@(& $c --version 2>$null) -join ' ')"
        Write-Host "          $c  ($v)" -ForegroundColor DarkGray
    }
}

# Returns the updates the user chose to apply (applied later, after the running environment is stopped).
function Get-ToolchainUpdates {
    Write-Host "`nChecking for updates..." -ForegroundColor Cyan
    $found = New-Object System.Collections.Generic.List[object]
    $add = {
        param([string]$Name, $Current, $Latest, [scriptblock]$Apply, $IsNewer = $null, [scriptblock]$Check = $null)
        if (-not $Current) { return }
        if ($null -eq $IsNewer -and $Latest) { $IsNewer = ([version]"$Latest" -gt [version]"$Current") }
        if ($null -eq $Latest -or $null -eq $IsNewer) {
            $why = if ($script:offline) { 'offline?' } else { 'no answer' }
            Write-Status '[??]' "$Name $Current - could not check for updates ($why)" DarkYellow
        } elseif ($IsNewer) {
            Write-Status '[up]' "$Name $Current -> $Latest" Yellow
            $found.Add([pscustomobject]@{ Name = $Name; Current = "$Current"; Latest = "$Latest"; Apply = $Apply; Check = $Check })
        } else {
            Write-Status '[ok]' "$Name $Current is up to date" Green
        }
    }
    $ErrorActionPreference = 'Continue'

    $sdk = @(dotnet --list-sdks 2>$null) | ForEach-Object { ConvertTo-Version $_ } | Where-Object { $_ -and $_.Major -eq 10 } |
        Sort-Object -Descending | Select-Object -First 1
    $rel = Get-Remote 'https://builds.dotnet.microsoft.com/dotnet/release-metadata/10.0/releases.json'
    & $add '.NET 10 SDK' $sdk $(if ($rel) { ConvertTo-Version $rel.'latest-sdk' }) {
        $null = Update-WingetPackage @('Microsoft.DotNet.SDK.10') 'dotnet' } -Check {
        @(dotnet --list-sdks 2>$null) | ForEach-Object { ConvertTo-Version $_ } | Where-Object { $_ -and $_.Major -eq 10 } |
            Sort-Object -Descending | Select-Object -First 1 }
    Write-ShadowNote 'dotnet'

    # The Aspire CLI is pinned to the AppHost SDK; newer Aspire releases are a project update (-CheckUpdates).
    $cli = Get-AspireCliVersion
    if ($cli -and $aspireSdkVersion) {
        if ($cli -eq $aspireSdkVersion) {
            Write-Status '[ok]' "Aspire CLI $cli matches the AppHost SDK" Green
        } elseif (Test-AspireCliIsDotnetTool) {
            Write-Status '[up]' "Aspire CLI $cli -> $aspireSdkVersion (AppHost SDK version)" Yellow
            $found.Add([pscustomobject]@{ Name = 'Aspire CLI'; Current = $cli; Latest = $aspireSdkVersion; Apply = {
                        $null = Invoke-Native { dotnet tool update -g Aspire.Cli --version $script:aspireSdkVersion --allow-downgrade } } })
        } else {
            Write-Status '[!]' "Aspire CLI $cli differs from the AppHost SDK $aspireSdkVersion (standalone install: run 'aspire update --self')" Yellow
        }
    }

    if ($Mode -eq 'Dev') {
        $uv = ConvertTo-Version "$(uv --version 2>$null)"
        $pypi = Get-Remote 'https://pypi.org/pypi/uv/json'
        & $add 'uv' $uv $(if ($pypi) { ConvertTo-Version $pypi.info.version }) {
            if (-not (Invoke-Native { uv self update })) { $null = Update-WingetPackage @('astral-sh.uv') (Get-Command uv).Source } } -Check {
            ConvertTo-Version "$(uv --version 2>$null)" }
        Write-ShadowNote 'uv'

        # Patch releases of the uv-managed Python (the project venv follows them through uv's minor-version link).
        $uvPythonDir = "$(uv python dir 2>$null)".Trim()
        $pys = @((@(uv python list $pythonVersion --output-format json 2>$null) -join "`n" | ConvertFrom-Json) | ForEach-Object { $_ }) |
            Where-Object { $_.implementation -eq 'cpython' -and $_.variant -eq 'default' }
        $managed = $pys | Where-Object { $_.path -and $uvPythonDir -and $_.path.StartsWith($uvPythonDir, [StringComparison]::OrdinalIgnoreCase) } |
            ForEach-Object { [version]$_.version } | Sort-Object -Descending | Select-Object -First 1
        $newestPy = $pys | ForEach-Object { [version]$_.version } | Sort-Object -Descending | Select-Object -First 1
        & $add "Python $pythonVersion (uv-managed)" $managed $newestPy { $null = Invoke-Native { uv python upgrade $script:pythonVersion } }

        $node = ConvertTo-Version "$(node --version 2>$null)"
        if ($node) {
            $dist = Get-Remote 'https://nodejs.org/dist/index.json'
            $sameLine = $dist | ForEach-Object { ConvertTo-Version $_.version } | Where-Object { $_ -and $_.Major -eq $node.Major } |
                Sort-Object -Descending | Select-Object -First 1
            & $add "Node.js $($node.Major).x" $node $sameLine {
                $major = (ConvertTo-Version "$(node --version 2>$null)").Major
                $null = Update-WingetPackage @("OpenJS.NodeJS.$major", 'OpenJS.NodeJS.LTS', 'OpenJS.NodeJS') (Get-Command node).Source } -Check {
                ConvertTo-Version "$(node --version 2>$null)" }
            Write-ShadowNote 'node'
            $lts = $dist | Where-Object { $_.lts } | Select-Object -First 1
            if ($lts -and (ConvertTo-Version $lts.version).Major -gt $node.Major) {
                Write-Host "        note: Node.js $($lts.version) ($($lts.lts)) is the newest LTS line; the project targets Node.js 22" -ForegroundColor DarkGray
            }
        }

        if (-not $localModels) { Write-Status '[--]' 'Ollama + model: not used (Copilot only)' DarkGray }
        $ollamaVersion = $null
        if ($localModels) { try { $ollamaVersion = ConvertTo-Version (Get-OllamaApi '/api/version').version } catch { } }
        $gh = if ($ollamaVersion) { Get-Remote 'https://api.github.com/repos/ollama/ollama/releases/latest' }
        & $add 'Ollama' $ollamaVersion $(if ($gh) { ConvertTo-Version $gh.tag_name }) {
            $null = Update-WingetPackage @('Ollama.Ollama') (Get-Command ollama).Source
            if (-not (Test-Quiet { (Get-OllamaApi '/api/version').version })) { $null = Start-Ollama } } -Check {
            ConvertTo-Version (Get-OllamaApi '/api/version').version }
        if ($localModels) { Write-ShadowNote 'ollama' }

        $local = $null
        if ($localModels) { try { $local = (Get-OllamaApi '/api/tags').models | Where-Object { $_.name -eq $llmModelTag } | Select-Object -First 1 } catch { } }
        if ($local) {
            $remote = Get-OllamaRemoteDigest $llmModel
            $isNewer = if ($remote) { $remote -ne $local.digest } else { $null }
            & $add "Model $llmModel" $local.digest.Substring(0, 12) $(if ($remote) { $remote.Substring(0, 12) }) {
                if (-not (Test-Quiet { (Get-OllamaApi '/api/version').version })) { $null = Start-Ollama }
                $null = Invoke-Native { ollama pull $script:llmModel } } $isNewer
        }
    } else {
        $docker = ConvertTo-Version "$(docker version --format '{{.Server.Platform.Name}}' 2>$null)"
        $cast = Get-Remote 'https://desktop.docker.com/win/main/amd64/appcast.xml' -Raw
        $latestDocker = $null
        if ($cast) {
            try { $latestDocker = ([xml]$cast.Content).rss.channel.item | ForEach-Object { ConvertTo-Version $_.enclosure.shortVersionString } |
                    Sort-Object -Descending | Select-Object -First 1 } catch { }
        }
        & $add 'Docker Desktop' $docker $latestDocker {
            $null = Update-WingetPackage @('Docker.DockerDesktop') 'Docker Desktop'
            if ((Get-DockerEngineOs) -ne 'linux') { $null = Start-DockerDesktop } } -Check {
            ConvertTo-Version "$(docker version --format '{{.Server.Platform.Name}}' 2>$null)" }
        Write-ShadowNote 'docker'
    }

    if ($found.Count -eq 0) { return @() }
    $when = if ($SetupOnly) { 'now (a running environment of this repo may lock files: stop it first)' } else { 'after stopping the running environment' }
    if (Confirm-Action "Apply $($found.Count) update(s) $when?") { return $found.ToArray() }
    Write-Host "        Skipped. Run with -SkipUpdates to skip this check." -ForegroundColor DarkGray
    return @()
}

function Install-Updates($Items) {
    Write-Host "`nApplying updates..." -ForegroundColor Cyan
    foreach ($u in $Items) {
        Write-Host "  ->    $($u.Name) $($u.Current) -> $($u.Latest)" -ForegroundColor Cyan
        $ErrorActionPreference = 'Continue'
        try { $null = & $u.Apply } catch { Write-Status '[!]' "$($u.Name): $($_.Exception.Message)" Yellow }
        Update-SessionPath
        if (-not $u.Check) { continue }
        $now = Test-Quiet $u.Check
        if ($now -and [version]"$now" -gt [version]$u.Current) { Write-Status '[ok]' "$($u.Name) is now $now" Green }
        else { Write-Status '[!]' "$($u.Name) is still $now on PATH: the copy in use was not updated (see the notes above)" Yellow }
    }
}

# ---- Project setup (Development) ----------------------------------------------------------------------------------
# Returns $false when a required step fails; model pre-downloads only warn (the worker also fetches them lazily).
function Initialize-DevProject {
    Write-Host "`nSetting up the project..." -ForegroundColor Cyan
    $ok = $true
    $worker = Join-Path $root 'ai-worker'
    $frontend = Join-Path $root 'frontend'

    Push-Location $root
    try {
        $r = Invoke-Captured { dotnet tool restore }
        if ($r.Ok) { Write-Ok '.NET local tools (dotnet-ef)' $null } else { Write-Failure '.NET local tools (dotnet tool restore)' $r; $ok = $false }
    } finally { Pop-Location }

    Push-Location $worker
    try {
        if ((Invoke-Captured { uv sync --check }).Ok) {
            Write-Ok 'Python packages' 'ai-worker/.venv in sync with uv.lock'
        } else {
            Write-Host "  ->    Python packages: uv sync (first run downloads torch and friends, a few minutes)" -ForegroundColor Cyan
            if (Invoke-Native { uv sync }) { Write-Ok 'Python packages' 'ai-worker/.venv' }
            else { Write-Status '[x]' 'Python packages (uv sync failed; if the worker is running elsewhere, stop it and retry)' Red; $ok = $false }
        }

        if ($ok) {
            $ocr = Join-Path $worker '.venv\Lib\site-packages\rapidocr\models'
            if (@(Get-ChildItem $ocr -Filter *.onnx -ErrorAction SilentlyContinue).Count) {
                Write-Ok 'OCR models (RapidOCR)' $null
            } else {
                Write-Host "  ->    OCR models (RapidOCR): downloading" -ForegroundColor Cyan
                if (Invoke-Native { uv run --no-sync python -c "from rapidocr import RapidOCR; RapidOCR()" }) { Write-Ok 'OCR models (RapidOCR)' $null }
                else { Write-Status '[!]' 'OCR models could not be downloaded now; the worker retries on the first scanned page' Yellow }
            }

            if (-not $localModels) {
                Write-Status '[--]' 'Laya model (not used: Copilot only)' DarkGray
            } elseif ("$env:CAE_LAYA" -match '^(0|false|no|off)$') {
                Write-Status '[--]' 'Laya model (disabled by CAE_LAYA)' DarkGray
            } else {
                $hfHub = if ($env:HF_HUB_CACHE) { $env:HF_HUB_CACHE } elseif ($env:HF_HOME) { Join-Path $env:HF_HOME 'hub' } else { Join-Path $env:USERPROFILE '.cache\huggingface\hub' }
                $laya = @(Get-ChildItem $hfHub -Directory -Filter 'models--convaiinnovations--laya*' -ErrorAction SilentlyContinue |
                        Where-Object { @(Get-ChildItem (Join-Path $_.FullName 'snapshots') -ErrorAction SilentlyContinue).Count })
                if ($laya.Count) {
                    Write-Ok 'Laya model' 'Hugging Face cache'
                } else {
                    Write-Host "  ->    Laya model: downloading (~650 MB, once)" -ForegroundColor Cyan
                    if (Invoke-Native { uv run --no-sync python -c "from core.llm import laya_client; assert laya_client.preload(), laya_client.status()" }) { Write-Ok 'Laya model' $null }
                    else { Write-Status '[!]' 'Laya model could not be loaded now; classification falls back to keyword markers until it is' Yellow }
                }
            }

            # Idempotent: returns at once (no network) when the runtime pinned by the SDK is already cached.
            $r = Invoke-Captured { uv run --no-sync python -m copilot download-runtime }
            if ($r.Ok) { Write-Ok 'Copilot runtime' $null }
            else {
                $r.Output | Select-Object -Last 5 | ForEach-Object { Write-Host "        $_" -ForegroundColor DarkGray }
                Write-Status '[!]' 'Copilot runtime could not be downloaded now; the SDK downloads it on first use' Yellow
            }
        }
    } finally { Pop-Location }

    # Aspire also runs "npm install" at every start; doing it here surfaces problems before anything starts.
    $marker = Join-Path $frontend 'node_modules\.package-lock.json'
    $lock = Join-Path $frontend 'package-lock.json'
    $stale = -not (Test-Path $marker) -or ((Test-Path $lock) -and (Get-Item $lock).LastWriteTimeUtc -gt (Get-Item $marker).LastWriteTimeUtc)
    if (-not $stale) {
        Write-Ok 'Frontend packages' 'frontend/node_modules'
    } else {
        Write-Host "  ->    Frontend packages: npm install" -ForegroundColor Cyan
        Push-Location $frontend
        try {
            if (Invoke-Native { npm.cmd install --no-fund --no-audit }) { Write-Ok 'Frontend packages' 'frontend/node_modules' }
            else { Write-Status '[x]' 'Frontend packages (npm install failed)' Red; $ok = $false }
        } finally { Pop-Location }
    }
    return $ok
}

# ---- The global `mantis` command ----------------------------------------------------------------------------------
# An editable uv tool install of ai-worker: `mantis` works from any folder and runs this checkout's code. Reinstalled
# at every start (with its dependencies), so a pulled update is always what runs; destroy.ps1 uninstalls it. A
# failure only prints a warning.
function Install-MantisCli {
    if (-not (Get-Command uv -ErrorAction SilentlyContinue)) { return }
    $ErrorActionPreference = 'Continue'
    $worker = Join-Path $root 'ai-worker'
    $toolDir = "$(uv tool dir 2>$null)".Trim()
    $receipt = if ($toolDir) { Join-Path $toolDir 'mantis\uv-receipt.toml' } else { '' }
    $here = ($worker -replace '\\', '/').TrimEnd('/')
    # ReadAllText reads UTF-8 (the receipt may hold non-ASCII folder names); Get-Content would use the ANSI code page.
    $text = if ($receipt -and (Test-Path $receipt)) { [IO.File]::ReadAllText($receipt) } else { '' }
    $other = if ($text -and $text -notmatch ('(?i)editable = "' + [regex]::Escape($here) + '"') -and $text -match 'editable = "([^"]+)"') { $Matches[1] } else { $null }
    $r = Invoke-Captured { uv tool install --editable $worker --force --reinstall }
    if (-not $r.Ok) {
        # On Windows a `mantis` that is still running locks mantis.exe: close it and start again.
        Write-Failure 'mantis command could not be (re)installed (is a mantis command still running?)' $r
        Write-Host "        Later: uv tool install --editable `"$worker`" --force --reinstall" -ForegroundColor DarkGray
        return
    }
    Update-SessionPath
    $note = if ($other) { "reinstalled from this checkout (was $other)" } elseif ($text) { 'reinstalled from this checkout' } else { 'installed from this checkout' }
    if (Get-Command mantis -ErrorAction SilentlyContinue) { Write-Ok 'mantis command' "$note; type mantis -help in any folder" }
    else {
        $null = Invoke-Native { uv tool update-shell }
        Write-Ok 'mantis command' "$note; open a new terminal so $(uv tool dir --bin 2>$null) is on PATH"
    }
}

# ---- Project package updates (-CheckUpdates, report only) ---------------------------------------------------------
function Show-ProjectUpdates {
    Write-Host "`nChecking project packages for updates (report only, nothing is changed)..." -ForegroundColor Cyan
    $ErrorActionPreference = 'Continue'
    $count = 0

    $aspire = Get-NuGetLatest 'Aspire.AppHost.Sdk'
    if ($aspire -and $aspireSdkVersion -and $aspire -gt [version]$aspireSdkVersion) {
        Write-Status '[up]' "Aspire $aspireSdkVersion -> $aspire  (Aspire.AppHost.Sdk + Aspire.* packages in aspire/AppHost; this script then re-pins the CLI)" Yellow
        $count++
    }

    try {
        $efManifest = (Get-Content (Join-Path $root 'dotnet-tools.json') -Raw | ConvertFrom-Json).tools.'dotnet-ef'.version
        $ef = Get-NuGetLatest 'dotnet-ef' ([version]$efManifest).Major
        if ($ef -and $ef -gt [version]$efManifest) { Write-Status '[up]' "dotnet-ef $efManifest -> $ef  (dotnet-tools.json)" Yellow; $count++ }
    } catch { }

    $r = Invoke-Captured { dotnet list (Join-Path $root 'CorporateActions.sln') package --outdated --format json }
    try {
        foreach ($p in @(($r.Output -join "`n" | ConvertFrom-Json).projects)) {
            foreach ($fw in @($p.frameworks | Where-Object { $_ })) {
                foreach ($pkg in @($fw.topLevelPackages | Where-Object { $_ })) {
                    Write-Status '[up]' ("NuGet   {0}: {1} {2} -> {3}" -f [IO.Path]::GetFileNameWithoutExtension($p.path), $pkg.id, $pkg.resolvedVersion, $pkg.latestVersion) Yellow
                    $count++
                }
            }
        }
    } catch { Write-Status '[??]' 'NuGet packages: could not check (dotnet list package --outdated failed)' DarkYellow }

    if (Test-Path (Join-Path $root 'ai-worker\.venv')) {
        $normalize = { param($n) $n.ToLowerInvariant() -replace '[._]', '-' }
        $pyproject = Get-Content (Join-Path $root 'ai-worker\pyproject.toml') -Raw
        $direct = @([regex]::Matches($pyproject, '"([A-Za-z0-9][A-Za-z0-9._-]*)') | ForEach-Object { & $normalize $_.Groups[1].Value })
        Push-Location (Join-Path $root 'ai-worker')
        try { $r = Invoke-Captured { uv pip list --outdated --format json } } finally { Pop-Location }
        try {
            $outdated = @((($r.Output | Where-Object { $_ -match '^\s*[\[{]' }) -join "`n" | ConvertFrom-Json) | ForEach-Object { $_ })
            $transitive = 0
            foreach ($pkg in $outdated) {
                if ($direct -contains (& $normalize $pkg.name)) { Write-Status '[up]' "Python  $($pkg.name) $($pkg.version) -> $($pkg.latest_version)" Yellow; $count++ }
                else { $transitive++ }
            }
            if ($transitive) { Write-Host "        + $transitive transitive Python package(s) with newer versions" -ForegroundColor DarkGray }
        } catch { Write-Status '[??]' 'Python packages: could not check' DarkYellow }
    }

    if (Test-Path (Join-Path $root 'frontend\node_modules')) {
        Push-Location (Join-Path $root 'frontend')
        try { $r = Invoke-Captured { npm.cmd outdated --json } } finally { Pop-Location }
        try {
            $npm = ($r.Output -join "`n") | ConvertFrom-Json
            if ($npm) {
                foreach ($prop in $npm.PSObject.Properties) {
                    Write-Status '[up]' "npm     $($prop.Name) $($prop.Value.current) -> $($prop.Value.latest)  (in range: $($prop.Value.wanted))" Yellow
                    $count++
                }
            }
        } catch { Write-Status '[??]' 'npm packages: could not check' DarkYellow }
    }

    if ($count -eq 0) { Write-Status '[ok]' 'All project packages are up to date' Green; return }
    Write-Host "        $count project package update(s). Nothing was changed. To apply: 'uv lock --upgrade-package <name>' then 'uv sync'" -ForegroundColor DarkGray
    Write-Host "        (ai-worker), 'npm install <name>@latest' (frontend), or edit the version in the .csproj / dotnet-tools.json." -ForegroundColor DarkGray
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
    Write-Host "  [1] Development       - SQLite, services run natively (dotnet / uv / npm); local models or Copilot only"
    Write-Host "  [2] Production-style  - everything in Docker containers (WSL2), PostgreSQL, SeaweedFS (S3), Ollama container"
    $answer = Read-Host "Choose 1 or 2 [1]"
    $Mode = if ($answer -eq "2") { "Prod" } else { "Dev" }
}
if ($Mode -eq "Dev" -and -not $Models) {
    Write-Host ""
    Write-Host "Which AI models do you want to use?" -ForegroundColor Cyan
    Write-Host "  [1] Local models + Copilot  - Llama (Ollama) extracts and Laya classifies on this machine; Copilot investigates and chats"
    Write-Host "  [2] Copilot only            - no local models, nothing to download or run locally (machines that cannot run them)"
    $answer = Read-Host "Choose 1 or 2 [1]"
    $Models = if ($answer -eq "2") { "Copilot" } else { "Local" }
}
if ($Mode -ne "Dev") { $Models = "Local" }  # Production-style always runs its own Ollama container
$localModels = $Models -eq "Local"
if ($Mode -eq "Dev" -and -not $Data -and -not $SetupOnly) {
    Write-Host ""
    Write-Host "Which data do you want to start with?" -ForegroundColor Cyan
    Write-Host "  [1] No data       - empty environment: no documents, no golden records, no runs (recreated at every start)"
    Write-Host "  [2] Initial data  - the 8 sample notices + default golden records (persistent, keeps your previous work)"
    $answer = Read-Host "Choose 1 or 2 [2]"
    $Data = if ($answer -eq "1") { "Clean" } else { "Initial" }
}

Write-Host "`nChecking prerequisites for $Mode mode$(if ($Mode -eq 'Dev') { $(if ($localModels) { ' (local models + Copilot)' } else { ' (Copilot only, no local models)' }) })..." -ForegroundColor Cyan
function Require([hashtable]$Spec) { return Confirm-Requirement @Spec }
$ok = $true
if (-not (Test-Winget)) { Write-Status '[!]' 'winget not found: missing tools cannot be installed automatically (install "App Installer" from the Microsoft Store)' Yellow }

$freeDrive = (Get-Item $env:USERPROFILE).PSDrive
$freeGb = [math]::Round($freeDrive.Free / 1GB, 1)
$needGb = if ($localModels) { 15 } else { 5 }
if ($freeGb -lt $needGb) { Write-Status '[!]' "Only $freeGb GB free on $($freeDrive.Name): - a first setup needs ~$needGb GB (packages$(if ($localModels) { ', models, images' }))" Yellow }
else { Write-Ok 'Disk space' "$freeGb GB free on $($freeDrive.Name):" }

$ok = (Require @{
        Name = '.NET 10 SDK'; FixText = 'winget install Microsoft.DotNet.SDK.10'
        Test = { $v = @(dotnet --list-sdks 2>$null) | ForEach-Object { ConvertTo-Version $_ } | Where-Object { $_ -and $_.Major -eq 10 } |
                Sort-Object -Descending | Select-Object -First 1; if ($v) { "$v" } }
        Fix  = { Install-WingetPackage 'Microsoft.DotNet.SDK.10' }
    }) -and $ok
# The AppHost sets AspireUseCliBundle: DCP and the dashboard come from the Aspire CLI install, not from NuGet.
$ok = (Require @{
        Name = 'Aspire CLI'; FixText = "dotnet tool install -g Aspire.Cli --version $aspireSdkVersion"
        Test = { Get-AspireCliVersion }
        Fix  = { $toolArgs = @('tool', 'install', '-g', 'Aspire.Cli'); if ($script:aspireSdkVersion) { $toolArgs += @('--version', $script:aspireSdkVersion) }
            Invoke-Native { dotnet @toolArgs } }
    }) -and $ok

if ($Mode -eq "Dev") {
    $ok = (Require @{
            Name = 'Visual C++ runtime (torch, onnxruntime)'; FixText = 'winget install Microsoft.VCRedist.2015+.x64'
            Test = { (Test-Path "$env:SystemRoot\System32\vcruntime140_1.dll") -and (Test-Path "$env:SystemRoot\System32\msvcp140.dll") }
            Fix  = { Install-WingetPackage 'Microsoft.VCRedist.2015+.x64' }
        }) -and $ok
    $uvOk = Require @{
        Name = 'uv'; FixText = 'winget install astral-sh.uv'
        Test = { $v = ConvertTo-Version "$(uv --version 2>$null)"; if ($v) { "$v" } }
        Fix  = { Install-WingetPackage 'astral-sh.uv' }
    }
    $ok = $uvOk -and $ok
    if ($uvOk) {
        # uv provides the interpreter (a "python" on PATH is not needed; on Windows it is often just the Store alias).
        $ok = (Require @{
                Name = "Python $pythonVersion (via uv)"; FixText = "uv python install $pythonVersion"
                Test = { $p = "$(uv python find $script:pythonVersion 2>$null)".Trim()
                    if ($LASTEXITCODE -eq 0 -and $p) { "$(ConvertTo-Version "$(& $p --version 2>$null)")" } }
                Fix  = { Invoke-Native { uv python install $script:pythonVersion } }
            }) -and $ok
    }
    $ok = (Require @{
            Name = "Node.js >= $nodeMinimum + npm"; FixText = 'winget install OpenJS.NodeJS.LTS'
            Test = { $v = ConvertTo-Version "$(node --version 2>$null)"
                if ($v -and $v -ge $script:nodeMinimum) { $n = "$(npm.cmd --version 2>$null)".Trim(); if ($n) { "node $v, npm $n" } } }
            Fix  = { if (Get-Command node -ErrorAction SilentlyContinue) { Update-WingetPackage @('OpenJS.NodeJS.22', 'OpenJS.NodeJS.LTS', 'OpenJS.NodeJS') (Get-Command node).Source }
                else { Install-WingetPackage 'OpenJS.NodeJS.LTS' } }
        }) -and $ok
    if ($localModels) {
        $ollamaOk = Require @{
            Name = 'Ollama'; FixText = 'winget install Ollama.Ollama'
            Test = { if (Get-Command ollama -ErrorAction SilentlyContinue) { $v = ConvertTo-Version "$(@(ollama --version 2>$null) -join ' ')"; if ($v) { "$v" } else { 'installed' } } }
            Fix  = { Install-WingetPackage 'Ollama.Ollama' }
        }
        if ($ollamaOk) {
            $ollamaOk = Require @{
                Name = 'Ollama running on :11434'; FixText = 'start the Ollama app'; Question = 'Start Ollama now?'
                Test = { $v = (Get-OllamaApi '/api/version').version; if ($v) { "version $v" } }
                Fix  = { Start-Ollama }
            }
        }
        if ($ollamaOk) {
            $ollamaOk = Require @{
                Name = "Model $llmModel pulled"; FixText = "ollama pull $llmModel"; Question = "Pull $llmModel now? (several GB, once)"
                Test = { @((Get-OllamaApi '/api/tags').models.name) -contains $script:llmModelTag }
                Fix  = { Invoke-Native { ollama pull $script:llmModel } }
            }
        }
        $ok = $ollamaOk -and $ok
    } else {
        # Copilot only: every AI step depends on the Copilot service. Warning only (sign-in happens in the UI).
        $copilotApi = Test-HttpReachable 'https://api.githubcopilot.com'
        if ($copilotApi) { Write-Ok 'GitHub Copilot API reachable' "HTTP $copilotApi" }
        else { Write-Status '[!]' 'GitHub Copilot API not reachable (https://api.githubcopilot.com): check the network/proxy; AI steps will fail' Yellow }
        Write-Host "        Copilot only: sign in to Copilot in the app (Device Flow or a fine-grained PAT with 'Copilot Requests')." -ForegroundColor DarkGray
    }
} else {
    $ok = (Require @{
            Name = 'WSL2'; FixText = 'wsl --install --no-distribution (as administrator, then restart Windows)'
            Test = { $null = wsl --status 2>$null; $LASTEXITCODE -eq 0 }
            Fix  = { Start-Process wsl -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait
                Write-Host "        Restart Windows to finish installing WSL, then run this script again." -ForegroundColor Yellow }
        }) -and $ok
    $dockerOk = Require @{
        Name = 'Docker Desktop'; FixText = 'winget install Docker.DockerDesktop'
        Test = { if (Get-Command docker -ErrorAction SilentlyContinue) { "CLI $(ConvertTo-Version "$(docker --version 2>$null)")" } }
        Fix  = { Install-WingetPackage 'Docker.DockerDesktop'
            Write-Host "        Docker Desktop may ask you to sign out and in again before its first start." -ForegroundColor Yellow }
    }
    if ($dockerOk) {
        $dockerOk = Require @{
            Name = 'Docker engine running (Linux containers)'; FixText = 'start Docker Desktop (WSL2 backend, Linux containers)'
            Question = 'Start Docker Desktop now?'
            Test = { if ((Get-DockerEngineOs) -eq 'linux') { "$(docker version --format '{{.Server.Platform.Name}}' 2>$null)".Trim() } }
            Fix  = { if ((Get-DockerEngineOs) -eq 'windows') {
                    & (Join-Path $env:ProgramFiles 'Docker\Docker\DockerCli.exe') -SwitchLinuxEngine
                    Wait-Until { (Get-DockerEngineOs) -eq 'linux' } 120 'Linux containers'
                } else { Start-DockerDesktop } }
        }
    }
    $ok = $dockerOk -and $ok
}
if (-not $ok) { Write-Host "`nFix the items above and run again." -ForegroundColor Yellow; exit 1 }

$updates = @()
if ($SkipUpdates) { Write-Host "`nSkipping the update check (-SkipUpdates)." -ForegroundColor DarkGray }
else { $updates = @(Get-ToolchainUpdates) }

if (-not $SetupOnly) { Stop-RunningEnvironment }
if ($updates.Count) { Install-Updates $updates }

if ($Mode -eq "Dev" -and -not (Initialize-DevProject)) { Write-Host "`nFix the items above and run again." -ForegroundColor Yellow; exit 1 }
Install-MantisCli
if ($SetupOnly) {
    $r = Invoke-Captured { dotnet restore (Join-Path $root 'CorporateActions.sln') }
    if ($r.Ok) { Write-Ok '.NET packages' 'dotnet restore' } else { Write-Failure '.NET packages (dotnet restore)' $r; exit 1 }
}
if ($CheckUpdates) { Show-ProjectUpdates }

if ($SetupOnly) {
    $again = if ($Mode -eq 'Dev') { "-Mode Dev -Models $Models" } else { "-Mode $Mode" }
    Write-Host "`nEnvironment ready for $Mode mode. Start it with: .\scripts\start.ps1 $again" -ForegroundColor Green
    exit 0
}

$devInfo = if ($Mode -eq 'Dev') { ", $(if ($localModels) { 'local models + Copilot' } else { 'Copilot only' }), $Data data" } else { "" }
Write-Host "`nStarting Aspire AppHost ($Mode$devInfo). The dashboard URL (with login token) is printed below." -ForegroundColor Cyan
$mcpUrl = if ($Mode -eq 'Dev') { "http://localhost:$(if ($env:CAE_MCP_PORT) { $env:CAE_MCP_PORT } else { 8765 })/mcp" } else { "http://localhost:8088/mcp" }
Write-Host "MCP endpoint: $mcpUrl (OAuth: the MCP client opens the browser to sign in; Account > Connected devices > Install in VS Code)" -ForegroundColor DarkGray
if ($Mode -eq "Prod") { Write-Host "First run builds 4 images and pulls the Llama model into the Ollama container: this takes a while." -ForegroundColor Yellow }
$appArgs = @("--mode", $Mode)
if ($Mode -eq "Dev") { $appArgs += @("--data", $Data, "--models", $Models) }
Push-Location $root
try { dotnet run --project aspire/AppHost/Cae.AppHost.csproj --launch-profile http -- @appArgs }
finally { Pop-Location }
