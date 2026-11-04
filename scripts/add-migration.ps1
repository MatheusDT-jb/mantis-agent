# Adds an EF Core migration to BOTH providers (SQLite for Dev, PostgreSQL for Production-style)
# so every database change stays tracked in git for both environments.
# Usage: .\scripts\add-migration.ps1 AddSomething
param([Parameter(Mandatory = $true)][string]$Name)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Push-Location (Join-Path $root "backend")
try {
    dotnet tool restore | Out-Null
    foreach ($p in @("Cae.Migrations.Sqlite", "Cae.Migrations.Postgres")) {
        Write-Host "==> $p" -ForegroundColor Cyan
        dotnet ef migrations add $Name --project $p --startup-project $p --context CaeDbContext
    }
} finally { Pop-Location }
