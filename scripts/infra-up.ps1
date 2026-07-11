# Brings up BOTH pieces of infrastructure:
#   1. Langfuse (docker compose up -d, in ./infra/langfuse)
#   2. Temporal dev server (launched in a separate window, persists to temporal.db)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

# Resolve the Temporal CLI and verify it exists BEFORE we start anything, so a
# missing CLI gives a clear message rather than a raw Start-Process failure.
$temporal = (Get-Command temporal -ErrorAction SilentlyContinue).Source
if (-not $temporal) { $temporal = "$env:LOCALAPPDATA\Temporal\temporal.exe" }
if (-not (Test-Path $temporal)) {
  Write-Error "Temporal CLI not found. Install it, or ensure $env:LOCALAPPDATA\Temporal\temporal.exe exists."
  exit 1
}

Write-Host "==> Starting Langfuse (docker compose up -d)..."
docker compose -f "$root\infra\langfuse\docker-compose.yml" up -d
# In Windows PowerShell 5.1 a native command's non-zero exit does NOT throw even
# with ErrorActionPreference=Stop, so check $LASTEXITCODE explicitly.
if ($LASTEXITCODE -ne 0) {
  Write-Error "Langfuse failed to start (docker compose exited $LASTEXITCODE). Is Docker Desktop running?"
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
Write-Host "Temporal UI : http://localhost:8233"
Write-Host "Langfuse UI : http://localhost:3000  (first start can take ~30-60s to become healthy)"
