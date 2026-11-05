# Prints the URL of the running frontend (Aspire assigns ports dynamically; Production-style uses :8088).
$ports = @()
foreach ($p in Get-Process node, nginx -ErrorAction SilentlyContinue) {
    $ports += (Get-NetTCPConnection -State Listen -OwningProcess $p.Id -ErrorAction SilentlyContinue).LocalPort
}
$ports += 8088
foreach ($port in ($ports | Sort-Object -Unique)) {
    try {
        $r = Invoke-WebRequest "http://localhost:$port/" -UseBasicParsing -TimeoutSec 3
        if ($r.Content -match '<title>(Mantis|Corporate Actions Agent)</title>') { "http://localhost:$port"; exit 0 }
    } catch { }
}
exit 1
