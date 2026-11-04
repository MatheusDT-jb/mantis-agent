# Waits until the running environment matches -Mode/-Data and the AI worker is ok; prints the frontend URL.
param([string]$Mode = "Dev", [string]$Data = "", [int]$TimeoutSec = 600)
$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
    $u = powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "find-frontend.ps1")
    if ($u) {
        try {
            $s = (Invoke-WebRequest "$u/api/status" -UseBasicParsing -TimeoutSec 20).Content | ConvertFrom-Json
            if ($s.mode -eq $Mode -and (-not $Data -or $s.data -eq $Data) -and $s.worker.status -eq 'ok') { $u; exit 0 }
        } catch { }
    }
    Start-Sleep 10
}
exit 1
