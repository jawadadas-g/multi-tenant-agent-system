# Tears down the infrastructure started by infra-up.ps1.
# Langfuse data volumes and the Supabase database are PRESERVED
# (`docker compose down -v` / `supabase stop --no-backup` would wipe them).
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
$langfuseCompose = Join-Path (Split-Path -Parent $root) "Demo\infra\langfuse\docker-compose.yml"
$searxngCompose = Join-Path $root "infra\searxng\docker-compose.yml"

Write-Host "==> Stopping Langfuse (docker compose down)..."
docker compose -f $langfuseCompose down

Write-Host "==> Stopping SearXNG (docker compose down)..."
docker compose -f $searxngCompose down

Write-Host "==> Stopping Supabase local stack..."
Push-Location $root
supabase stop
Pop-Location

Write-Host "==> Stopping Temporal dev server..."
Get-Process temporal -ErrorAction SilentlyContinue | Stop-Process -Force
Write-Host "Done. (temporal.db, Supabase data, and Langfuse volumes are preserved.)"
