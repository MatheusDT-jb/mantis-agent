<#
.SYNOPSIS
  Destroys the Mantis environment of this repository.
.DESCRIPTION
  Takes everything down, in this order (each part can be kept with a -Keep* switch):
    1. Processes: the Aspire AppHost and everything it started (DCP, dashboard, backend, worker, frontend), leftover
       services of this repo, programs running from inside the repo (.venv, node_modules, bin), the shared .NET build
       servers (they lock bin/obj) and the host Ollama app/server (-KeepOllama).
    2. Production-style containers (label cae.app=corporate-actions-agent) and their now-empty networks.
    3. Docker volumes declared in the AppHost: PostgreSQL, S3 store, Ollama models, backend data, Copilot home (-KeepVolumes).
    4. Docker images built from this repo's Dockerfiles (-KeepImages). Pulled images (postgres, seaweedfs, ollama) are kept.
    5. Local data: the data/ folder - SQLite database, blobs, clean profiles, keys (-KeepData).
    6. The encryption master key in the AppHost user secrets, when both the data and the volumes go (crypto-shredding:
       leftover copies of the data, such as backups or OneDrive history, can't be read without it).
    7. Project dependencies and build outputs: ai-worker/.venv, frontend/node_modules, frontend/dist, bin/obj,
       Python caches (-KeepDeps).
    8. The global `mantis` command, when it was installed from this checkout (-KeepCli), and the Development app's
       address file ~/.mantis/app.json when no app runs anymore. The CLI's sign-ins and saved address are kept.
  Machine-wide caches (NuGet, uv, Hugging Face, Copilot runtime, Ollama models on the host) and other installed tools
  are not touched. The plan is shown first and nothing changes until you type "destroy" (or pass -Yes).
  Afterwards scripts\start.ps1 reinstalls the dependencies and the mantis command and recreates the data.
.PARAMETER DryRun
  Show what would be destroyed and exit without changing anything (alias -WhatIf).
.PARAMETER Yes
  Do not ask for confirmation.
.EXAMPLE
  .\scripts\destroy.ps1                    # shows the plan, asks to type "destroy"
  .\scripts\destroy.ps1 -DryRun            # only shows the plan
  .\scripts\destroy.ps1 -KeepDeps -KeepOllama -Yes
#>
param(
    [switch]$KeepVolumes,
    [switch]$KeepImages,
    [switch]$KeepData,
    [switch]$KeepDeps,
    [switch]$KeepOllama,
    [switch]$KeepCli,
    [Alias('WhatIf')][switch]$DryRun,
    [switch]$Yes
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

function Write-Status([string]$Tag, [string]$Text, [string]$Color) { Write-Host ("  {0,-6}{1}" -f $Tag, $Text) -ForegroundColor $Color }
function Get-Relative([string]$Path) { return $Path.Substring($root.Length).TrimStart('\') }

# ---- Discovery ----------------------------------------------------------------------------------------------------
# Processes of this environment: what the AppHost started (through DCP), leftovers of an earlier crash, anything
# running from inside the repo, and (unless -KeepOllama) the host Ollama. Never this script or its ancestors.
function Get-TargetProcesses {
    $all = @(Get-CimInstance Win32_Process)
    $byId = @{}; $children = @{}
    foreach ($p in $all) {
        $byId[[int]$p.ProcessId] = $p
        $children[[int]$p.ParentProcessId] = @($children[[int]$p.ParentProcessId]) + [int]$p.ProcessId
    }
    $protected = @{}
    $cur = [int]$PID
    while ($cur -and -not $protected.ContainsKey($cur)) {
        $protected[$cur] = $true
        $cur = if ($byId.ContainsKey($cur)) { [int]$byId[$cur].ParentProcessId } else { 0 }
    }

    $repo = [regex]::Escape($root)
    $prefix = $root.TrimEnd('\') + '\'
    $why = New-Object 'System.Collections.Generic.Dictionary[int,string]'
    # Every rule is scoped to this checkout (path in the command line or program inside the repo), so environments
    # started from other clones or worktrees are left alone.
    foreach ($p in $all) {
        $c = "$($p.CommandLine)"; $exe = "$($p.ExecutablePath)"; $reason = $null
        $inRepo = ($c -match $repo) -or ($exe -and $exe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase))
        if ($inRepo -and ($p.Name -eq 'Cae.AppHost.exe' -or ($p.Name -in 'dotnet.exe', 'aspire.exe' -and $c -match 'Cae\.AppHost'))) { $reason = 'Aspire AppHost' }
        elseif ($inRepo -and ($p.Name -eq 'Cae.Backend.exe' -or ($p.Name -eq 'dotnet.exe' -and $c -match 'Cae\.Backend'))) { $reason = 'backend' }
        elseif ($exe -and $exe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $reason = 'runs from the repo' }
        elseif ($p.Name -in 'uvicorn.exe', 'python.exe', 'uv.exe' -and $c -match $repo -and $c -match 'uvicorn') { $reason = 'worker' }
        elseif ($p.Name -eq 'node.exe' -and $c -match $repo -and $c -match 'vite') { $reason = 'frontend' }
        elseif (-not $KeepOllama -and $p.Name -in 'ollama app.exe', 'ollama.exe', 'ollama_llama_server.exe') { $reason = 'host Ollama' }
        if ($reason -and -not $protected.ContainsKey([int]$p.ProcessId)) { $why[[int]$p.ProcessId] = $reason }
    }
    # The launchers of this repo's AppHost ("aspire run", its aspire.cmd wrapper, "dotnet run"), whose command lines
    # may not hold the repo path. Only ancestors of an AppHost found above are considered.
    foreach ($id in @($why.Keys)) {
        if ($why[$id] -ne 'Aspire AppHost') { continue }
        $parent = [int]$byId[$id].ParentProcessId
        while ($parent -and $byId.ContainsKey($parent) -and -not $protected.ContainsKey($parent) -and
            $byId[$parent].Name -in 'dotnet.exe', 'aspire.exe', 'cmd.exe' -and "$($byId[$parent].CommandLine)" -match 'Cae\.AppHost|\brun\b') {
            $why[$parent] = 'Aspire AppHost'
            $parent = [int]$byId[$parent].ParentProcessId
        }
    }
    # Aspire's orchestrator (DCP) watches the AppHost with --monitor <pid> and owns the dashboard and every service.
    $appHosts = @($why.Keys | Where-Object { $why[[int]$_] -eq 'Aspire AppHost' })
    foreach ($p in $all) {
        if ($p.Name -eq 'dcp.exe' -and "$($p.CommandLine)" -match '--monitor (\d+)' -and $appHosts -contains [int]$Matches[1]) {
            $why[[int]$p.ProcessId] = 'Aspire orchestrator (DCP)'
        }
    }
    $queue = New-Object System.Collections.Generic.Queue[int]
    foreach ($id in @($why.Keys)) { $queue.Enqueue([int]$id) }
    while ($queue.Count) {
        $id = $queue.Dequeue()
        foreach ($c in @($children[$id])) {
            if ($c -and -not $why.ContainsKey([int]$c) -and -not $protected.ContainsKey([int]$c)) {
                $why[[int]$c] = "started by $($byId[$id].Name)"
                $queue.Enqueue([int]$c)
            }
        }
    }
    foreach ($id in @($why.Keys)) {
        [pscustomobject]@{ Id = [int]$id; Name = $byId[[int]$id].Name; Why = $why[[int]$id] }
    }
}

function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    $out = & docker @args 2>$null
    if ($LASTEXITCODE -ne 0) { return @() }
    return @($out | Where-Object { $_ })
}

$appHostCode = Get-Content (Join-Path $root 'aspire\AppHost\AppHost.cs') -Raw
$volumeNames = @([regex]::Matches($appHostCode, 'With(?:Data)?Volume\("([^"]+)"') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
$buildNames = @([regex]::Matches($appHostCode, 'AddDockerfile\("([^"]+)"') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)

Write-Host "`nLooking for what to destroy in $root ..." -ForegroundColor Cyan
$processes = @(Get-TargetProcesses)

$dockerUp = $false; $containers = @(); $networks = @(); $volumes = @(); $images = @()
if (Get-Command docker -ErrorAction SilentlyContinue) {
    $dockerUp = @(Invoke-Docker info --format '{{.ServerVersion}}').Count -gt 0
}
if ($dockerUp) {
    $containers = @(Invoke-Docker ps -a --filter 'label=cae.app=corporate-actions-agent' --format '{{.ID}}|{{.Names}}|{{.Image}}' |
            ForEach-Object { $f = $_ -split '\|'; [pscustomobject]@{ Id = $f[0]; Name = $f[1]; Image = $f[2] } })
    $imageIds = @(); $netNames = @()
    foreach ($c in $containers) {
        $imageIds += @(Invoke-Docker inspect --format '{{.Image}}' $c.Id)
        $netNames += @(Invoke-Docker inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' $c.Id)
    }
    $networks = @($netNames | Where-Object { $_ -and $_ -notin 'bridge', 'host', 'none' } | Sort-Object -Unique)
    if (-not $KeepVolumes) {
        $existing = @(Invoke-Docker volume ls --format '{{.Name}}')
        $volumes = @($volumeNames | Where-Object { $existing -contains $_ })
    }
    if (-not $KeepImages) {
        # Images built from this repo: named after the AppHost's Dockerfile resources (repository "worker",
        # "backend", ...). Pulled images (postgres, seaweedfs, ollama) are not built here and are kept.
        $images = @(Invoke-Docker image ls --no-trunc --format '{{.Repository}}:{{.Tag}}|{{.ID}}' | ForEach-Object {
                $f = $_ -split '\|'; $repoName = ($f[0] -split ':')[0]
                if ($buildNames -contains ($repoName -split '/')[-1]) { [pscustomobject]@{ Name = $f[0]; Id = $f[1] } }
            })
        $known = @($images | ForEach-Object { $_.Id })
        foreach ($id in ($imageIds | Sort-Object -Unique)) {
            $tag = @(Invoke-Docker image inspect --format '{{index .RepoTags 0}}' $id) | Select-Object -First 1
            $repoName = ("$tag" -split ':')[0]
            if ($known -notcontains $id -and $buildNames -contains ($repoName -split '/')[-1]) { $images += [pscustomobject]@{ Name = "$tag"; Id = $id } }
        }
    }
}

$dataDirs = @()
if (-not $KeepData -and (Test-Path -LiteralPath (Join-Path $root 'data'))) { $dataDirs = @(Join-Path $root 'data') }

# Encryption master key (planning/10 §1.6): only shredded when nothing encrypted with it is kept.
$secretsId = ([xml](Get-Content -LiteralPath (Join-Path $root 'aspire\AppHost\Cae.AppHost.csproj') -Raw)).Project.PropertyGroup.UserSecretsId | Where-Object { $_ } | Select-Object -First 1
$secretsFile = if ($secretsId) { Join-Path $env:APPDATA "Microsoft\UserSecrets\$secretsId\secrets.json" }
$masterKeyName = 'Parameters:cae-master-key'
$hasMasterKey = $secretsFile -and (Test-Path -LiteralPath $secretsFile) -and ((Get-Content -LiteralPath $secretsFile -Raw | ConvertFrom-Json).PSObject.Properties.Name -contains $masterKeyName)
$shredKey = $hasMasterKey -and -not $KeepData -and -not $KeepVolumes

$depDirs = @()
if (-not $KeepDeps) {
    $candidates = @('ai-worker\.venv', 'ai-worker\.pytest_cache', 'ai-worker\.ruff_cache', 'ai-worker\.mypy_cache', 'ai-worker\.eval',
        'frontend\node_modules', 'frontend\dist', 'frontend\.vite') | ForEach-Object { Join-Path $root $_ }
    foreach ($proj in Get-ChildItem (Join-Path $root 'backend'), (Join-Path $root 'aspire') -Filter *.csproj -Recurse -Depth 2 -ErrorAction SilentlyContinue) {
        $candidates += @((Join-Path $proj.DirectoryName 'bin'), (Join-Path $proj.DirectoryName 'obj'))
    }
    foreach ($d in Get-ChildItem (Join-Path $root 'ai-worker') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne '.venv' }) {
        if ($d.Name -eq '__pycache__') { $candidates += $d.FullName }
        $candidates += @(Get-ChildItem $d.FullName -Directory -Recurse -Filter __pycache__ -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    }
    $depDirs = @($candidates | Where-Object { Test-Path -LiteralPath $_ } | Sort-Object -Unique)
}

# The global `mantis` command: removed only when it runs this checkout's code (start.ps1 reinstalls it).
$cliInstalled = $false; $cliOther = $null
if (Get-Command uv -ErrorAction SilentlyContinue) {
    $toolDir = "$(uv tool dir 2>$null)".Trim()
    $receipt = if ($toolDir) { Join-Path $toolDir 'mantis\uv-receipt.toml' } else { '' }
    if ($receipt -and (Test-Path -LiteralPath $receipt)) {
        $receiptText = [IO.File]::ReadAllText($receipt)  # UTF-8: the folder may have non-ASCII characters
        $here = ((Join-Path $root 'ai-worker') -replace '\\', '/').TrimEnd('/')
        if ($receiptText -match ('(?i)editable = "' + [regex]::Escape($here) + '"')) { $cliInstalled = $true }
        elseif ($receiptText -match 'editable = "([^"]+)"') { $cliOther = $Matches[1] }
    }
}
$removeCli = $cliInstalled -and -not $KeepCli
# The Development app's address for the CLI: stale once no backend that wrote it is running.
$mantisHome = if ($env:MANTIS_HOME) { $env:MANTIS_HOME } else { Join-Path $env:USERPROFILE '.mantis' }
$appFile = Join-Path $mantisHome 'app.json'
$staleAppFile = $false
if (Test-Path -LiteralPath $appFile) {
    try { $writer = (Get-Content -LiteralPath $appFile -Raw | ConvertFrom-Json).pid } catch { $writer = $null }
    $staleAppFile = -not $writer -or -not (Get-Process -Id $writer -ErrorAction SilentlyContinue) -or (@($processes | Where-Object { $_.Id -eq $writer }).Count -gt 0)
}

# ---- Plan ---------------------------------------------------------------------------------------------------------
Write-Host "`nDestroy plan:" -ForegroundColor Cyan
$total = 0
if ($processes.Count) {
    Write-Status '[x]' "Processes ($($processes.Count))" Yellow
    foreach ($g in $processes | Group-Object Why) {
        Write-Host ("          {0}: {1}" -f $g.Name, (($g.Group | ForEach-Object { "$($_.Name) ($($_.Id))" }) -join ', ')) -ForegroundColor DarkGray
    }
    $total += $processes.Count
} else { Write-Status '[--]' 'Processes: none running' DarkGray }
if (@($depDirs | Where-Object { (Split-Path $_ -Leaf) -in 'bin', 'obj' }).Count) { Write-Host "          + shut down the shared .NET build servers (they lock bin/obj)" -ForegroundColor DarkGray }

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Write-Status '[--]' 'Docker: not installed (no containers, volumes or images)' DarkGray
} elseif (-not $dockerUp) {
    Write-Status '[!]' 'Docker engine is not running: containers, volumes and images cannot be checked or removed (start Docker and run again)' Yellow
} else {
    if ($containers.Count) { Write-Status '[x]' "Containers ($($containers.Count)): $(($containers | ForEach-Object { $_.Name }) -join ', ')" Yellow }
    else { Write-Status '[--]' 'Containers: none' DarkGray }
    if ($networks.Count) { Write-Status '[x]' "Networks ($($networks.Count)): $($networks -join ', ')" Yellow }
    if ($KeepVolumes) { Write-Status '[--]' 'Volumes: kept (-KeepVolumes)' DarkGray }
    elseif ($volumes.Count) { Write-Status '[x]' "Volumes ($($volumes.Count)): $($volumes -join ', ')" Yellow }
    else { Write-Status '[--]' "Volumes: none of $($volumeNames -join ', ') exist" DarkGray }
    if ($KeepImages) { Write-Status '[--]' 'Images: kept (-KeepImages)' DarkGray }
    elseif ($images.Count) { Write-Status '[x]' "Images ($($images.Count)): $(($images | ForEach-Object { $_.Name }) -join ', ')" Yellow }
    else { Write-Status '[--]' 'Images: none built' DarkGray }
    $total += $containers.Count + $networks.Count + $volumes.Count + $images.Count
}
if ($KeepData) { Write-Status '[--]' 'Data: kept (-KeepData)' DarkGray }
elseif ($dataDirs.Count) { Write-Status '[x]' 'Data: data\ (SQLite database, blobs, clean profiles, keys)' Yellow }
else { Write-Status '[--]' 'Data: no data\ folder' DarkGray }
if ($shredKey) { Write-Status '[x]' 'Master key: removed from the AppHost user secrets (encrypted copies left anywhere become unreadable)' Yellow }
elseif ($hasMasterKey) { Write-Status '[--]' 'Master key: kept (data or volumes encrypted with it are kept)' DarkGray }
if ($KeepDeps) { Write-Status '[--]' 'Dependencies: kept (-KeepDeps)' DarkGray }
elseif ($depDirs.Count) {
    Write-Status '[x]' "Dependencies and build outputs ($($depDirs.Count) folders)" Yellow
    Write-Host "          $(($depDirs | ForEach-Object { Get-Relative $_ }) -join ', ')" -ForegroundColor DarkGray
} else { Write-Status '[--]' 'Dependencies: none installed' DarkGray }
if ($removeCli) { Write-Status '[x]' 'mantis command: uninstalled (start.ps1 installs it again)' Yellow }
elseif ($cliInstalled) { Write-Status '[--]' 'mantis command: kept (-KeepCli)' DarkGray }
elseif ($cliOther) { Write-Status '[--]' "mantis command: kept (installed from another checkout: $cliOther)" DarkGray }
else { Write-Status '[--]' 'mantis command: not installed' DarkGray }
if ($staleAppFile) { Write-Status '[x]' "CLI discovery file: $appFile (the Development app's address)" Yellow }
$total += $dataDirs.Count + $depDirs.Count + [int]$shredKey + [int]$removeCli + [int]$staleAppFile

if ($total -eq 0) { Write-Host "`nNothing to destroy." -ForegroundColor Green; exit 0 }
if ($DryRun) { Write-Host "`nDry run: nothing was changed." -ForegroundColor Green; exit 0 }
if (-not $Yes) {
    Write-Host ""
    $answer = Read-Host "This cannot be undone. Type 'destroy' to continue"
    if ($answer -ne 'destroy') { Write-Host "Cancelled: nothing was changed." -ForegroundColor Yellow; exit 1 }
}

# ---- Destroy ------------------------------------------------------------------------------------------------------
$failed = 0
function Remove-Tree([string]$Path) {
    for ($i = 1; $i -le 3; $i++) {
        if (-not (Test-Path -LiteralPath $Path)) { return $true }
        try { Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop } catch { }
        # Long paths (node_modules) and read-only files: fall back to rd with the \\?\ prefix.
        if (Test-Path -LiteralPath $Path) { $null = cmd /c "rd /s /q `"\\?\$Path`"" 2>&1 }
        if (-not (Test-Path -LiteralPath $Path)) { return $true }
        Start-Sleep -Seconds 2  # OneDrive / antivirus may still hold a handle
    }
    return $false
}

$ErrorActionPreference = 'Continue'
if ($removeCli) {
    Write-Host "`nUninstalling the mantis command..." -ForegroundColor Cyan
    # First, so a mantis.exe that runs this checkout's code is not left behind when the files go.
    $out = @(uv tool uninstall mantis 2>&1 | ForEach-Object { "$_" })
    if ($LASTEXITCODE -eq 0) { Write-Status '[ok]' 'mantis command uninstalled' Green }
    else {
        Write-Status '[!]' 'mantis command could not be uninstalled (is a mantis command still running?)' Yellow
        $out | Select-Object -Last 5 | ForEach-Object { Write-Host "        $_" -ForegroundColor DarkGray }
        $failed++
    }
}
if ($processes.Count) {
    Write-Host "`nStopping processes..." -ForegroundColor Cyan
    # The AppHost first: DCP notices and shuts its resources down cleanly (containers included).
    $appHostIds = @($processes | Where-Object { $_.Why -eq 'Aspire AppHost' } | ForEach-Object { $_.Id })
    $dcpIds = @($processes | Where-Object { $_.Why -eq 'Aspire orchestrator (DCP)' } | ForEach-Object { $_.Id })
    foreach ($id in $appHostIds) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-Date) -lt $deadline -and @($dcpIds | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count) { Start-Sleep -Milliseconds 500 }
    foreach ($p in $processes) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
    $left = @($processes | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue })
    if ($left.Count) { Write-Status '[!]' "Still running: $(($left | ForEach-Object { "$($_.Name) ($($_.Id))" }) -join ', ')" Yellow; $failed++ }
    else { Write-Status '[ok]' "$($processes.Count) process(es) stopped" Green }
}
$binObj = @($depDirs | Where-Object { (Split-Path $_ -Leaf) -in 'bin', 'obj' })
if ($binObj.Count -and (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    $null = dotnet build-server shutdown 2>&1
    Write-Status '[ok]' '.NET build servers shut down' Green
}

if ($dockerUp -and ($containers.Count + $networks.Count + $volumes.Count + $images.Count)) {
    Write-Host "`nRemoving Docker resources..." -ForegroundColor Cyan
    # Containers may already be gone (stopping the AppHost removes them); remove whatever is left.
    $left = @(Invoke-Docker ps -aq --filter 'label=cae.app=corporate-actions-agent')
    if ($left.Count) { $null = Invoke-Docker rm -f @left }
    if (@(Invoke-Docker ps -aq --filter 'label=cae.app=corporate-actions-agent').Count) { Write-Status '[!]' 'Some containers could not be removed' Yellow; $failed++ }
    elseif ($containers.Count) { Write-Status '[ok]' "$($containers.Count) container(s) removed" Green }
    foreach ($n in $networks) {
        $attached = @(Invoke-Docker network inspect --format '{{len .Containers}}' $n) | Select-Object -First 1
        if ("$attached" -eq '0') { $null = Invoke-Docker network rm $n }
    }
    if ($networks.Count) { Write-Status '[ok]' "Networks cleaned up ($($networks -join ', '))" Green }
    foreach ($v in $volumes) {
        $null = Invoke-Docker volume rm -f $v
        if (@(Invoke-Docker volume ls -q --filter "name=^$v$").Count) { Write-Status '[!]' "Volume $v could not be removed" Yellow; $failed++ }
        else { Write-Status '[ok]' "Volume $v removed" Green }
    }
    foreach ($img in $images) {
        # By name:tag (untag), so an image that also carries an unrelated tag survives under that tag.
        $ref = if ($img.Name -match '<none>') { $img.Id } else { $img.Name }
        $null = Invoke-Docker image rm $ref
        if (@(Invoke-Docker image inspect --format '{{.Id}}' $ref).Count) { Write-Status '[!]' "Image $($img.Name) could not be removed" Yellow; $failed++ }
        else { Write-Status '[ok]' "Image $($img.Name) removed" Green }
    }
}

if ($dataDirs.Count -or $depDirs.Count -or $staleAppFile) { Write-Host "`nDeleting files..." -ForegroundColor Cyan }
if ($staleAppFile) {
    Remove-Item -LiteralPath $appFile -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $appFile) { Write-Status '[!]' "$appFile could not be deleted" Yellow; $failed++ }
    else { Write-Status '[ok]' "$appFile deleted" Green }
}
foreach ($d in $dataDirs + $depDirs) {
    if (Remove-Tree $d) { Write-Status '[ok]' "$(Get-Relative $d) deleted" Green }
    else { Write-Status '[!]' "$(Get-Relative $d) could not be fully deleted (a program may still have it open)" Yellow; $failed++ }
}

if ($shredKey) {
    try {
        $json = Get-Content -LiteralPath $secretsFile -Raw | ConvertFrom-Json
        $json.PSObject.Properties.Remove($masterKeyName)
        $json | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $secretsFile -Encoding UTF8
        Write-Status '[ok]' 'Master key removed (a new one is generated at the next start)' Green
    } catch { Write-Status '[!]' "Master key could not be removed from $secretsFile" Yellow; $failed++ }
}

if ($failed) { Write-Host "`nDone with $failed problem(s) - see above. Run the script again after closing what holds the files." -ForegroundColor Yellow; exit 1 }
Write-Host "`nEnvironment destroyed. Start again with .\scripts\start.ps1 (it reinstalls the dependencies and the mantis command and recreates the data)." -ForegroundColor Green
