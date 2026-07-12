# Brings up ALL infrastructure for the platform:
#   1. Langfuse   — docker compose up -d, REUSING the compose in ..\Demo\infra\langfuse
#                   (single source of truth; deliberately not duplicated here)
#   2. SearXNG    — docker compose up -d (infra\searxng); web_search backend on :8888
#   3. Supabase   — local stack via the Supabase CLI (db + kong + postgrest +
#                   gotrue + postgres-meta + Studio dashboard on :54323)
#   4. Temporal   — dev server in a separate window, persisting to temporal.db
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$langfuseCompose = Join-Path (Split-Path -Parent $root) "Demo\infra\langfuse\docker-compose.yml"
$searxngCompose = Join-Path $root "infra\searxng\docker-compose.yml"

if (-not (Test-Path $langfuseCompose)) {
  Write-Error "Langfuse compose not found at $langfuseCompose (expected the Demo checkout next to MAS)."
  exit 1
}

# Resolve the Temporal CLI and verify it exists BEFORE we start anything, so a
# missing CLI gives a clear message rather than a raw Start-Process failure.
$temporal = (Get-Command temporal -ErrorAction SilentlyContinue).Source
if (-not $temporal) { $temporal = "$env:LOCALAPPDATA\Temporal\temporal.exe" }
if (-not (Test-Path $temporal)) {
  Write-Error "Temporal CLI not found. Install it, or ensure $env:LOCALAPPDATA\Temporal\temporal.exe exists."
  exit 1
}

Write-Host "==> Starting Langfuse (docker compose up -d, reusing Demo compose)..."
docker compose -f $langfuseCompose up -d
# In Windows PowerShell 5.1 a native command's non-zero exit does NOT throw even
# with ErrorActionPreference=Stop, so check $LASTEXITCODE explicitly.
if ($LASTEXITCODE -ne 0) {
  Write-Error "Langfuse failed to start (docker compose exited $LASTEXITCODE). Is Docker Desktop running?"
  exit 1
}

Write-Host "==> Starting SearXNG (docker compose up -d, web_search backend)..."
docker compose -f $searxngCompose up -d
if ($LASTEXITCODE -ne 0) {
  Write-Error "SearXNG failed to start (docker compose exited $LASTEXITCODE). Is Docker Desktop running?"
  exit 1
}

Write-Host "==> Starting Supabase local stack (db, API, Studio dashboard)..."
Push-Location $root
# Excluded: services the spine doesn't use (realtime, storage, mail, edge
# functions, log pipeline, pooler). Studio + postgres-meta stay in so the
# dashboard at :54323 can browse the database; gotrue stays in so
# `supabase status` prints the anon/service_role keys.
supabase start -x realtime,storage-api,imgproxy,mailpit,edge-runtime,logflare,vector,supavisor
$supabaseExit = $LASTEXITCODE
Pop-Location
if ($supabaseExit -ne 0) {
  Write-Error "Supabase failed to start (exit $supabaseExit)."
  exit 1
}

Write-Host "==> Starting Temporal dev server in a new window..."
if (Get-Process temporal -ErrorAction SilentlyContinue) {
  Write-Host "    Temporal already running - skipping."
} else {
  Start-Process -FilePath $temporal `
    -ArgumentList @("server", "start-dev", "--db-filename", "temporal.db", "--ui-port", "8233") `
    -WorkingDirectory $root
}

Write-Host ""
Write-Host "Temporal UI     : http://localhost:8233"
Write-Host "Langfuse UI     : http://localhost:3000"
Write-Host "SearXNG         : http://localhost:8888  (web_search backend)"
Write-Host "Supabase API    : http://127.0.0.1:54321  (service_role key: supabase status)"
Write-Host "Supabase Studio : http://127.0.0.1:54323  (browse tenants/runs/events)"
Write-Host ""
Write-Host "Next: npm run seed   (once), then npm run worker + npm run gateway."
