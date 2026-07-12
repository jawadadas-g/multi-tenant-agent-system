# Starts the Temporal dev server in the FOREGROUND (run in its own terminal).
# State persists to temporal.db in the current directory so the durability demo
# survives even a full server restart.
$ErrorActionPreference = "Stop"

$temporal = (Get-Command temporal -ErrorAction SilentlyContinue).Source
if (-not $temporal) { $temporal = "$env:LOCALAPPDATA\Temporal\temporal.exe" }
if (-not (Test-Path $temporal)) {
  Write-Error "Temporal CLI not found. Install it, or ensure $env:LOCALAPPDATA\Temporal\temporal.exe exists."
  exit 1
}

Write-Host "Starting Temporal dev server..."
Write-Host "  gRPC frontend : localhost:7233"
Write-Host "  Web UI        : http://localhost:8233"
Write-Host "  Persistence   : temporal.db (current directory)"
Write-Host ""
& $temporal server start-dev --db-filename temporal.db --ui-port 8233
