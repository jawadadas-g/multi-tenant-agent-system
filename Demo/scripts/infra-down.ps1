# Tears down the infrastructure started by infra-up.ps1.
# Langfuse data volumes are PRESERVED (add `-v` to the compose down to wipe).
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot

Write-Host "==> Stopping Langfuse (docker compose down)..."
docker compose -f "$root\infra\langfuse\docker-compose.yml" down

Write-Host "==> Stopping Temporal dev server..."
Get-Process temporal -ErrorAction SilentlyContinue | Stop-Process -Force
Write-Host "Done. (temporal.db and Langfuse volumes are preserved.)"
