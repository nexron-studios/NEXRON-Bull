# Brings the phone web app on this server to origin/main: pulls the clone this script is in, builds
# it and mirrors dist/ into the folder Caddy serves. The bridge is restarted only when bridge/
# changed, since a restart drops every phone for a moment.
# Usage, from any PC:
#   ssh nexron-server "powershell -NoProfile -ExecutionPolicy Bypass -File nexron-bull\bridge\deploy\update-web-app.ps1"
param([string]$Site = 'C:\caddy\bull', [string]$TaskName = 'Bull Bridge', [int]$Port = 3060)
$ErrorActionPreference = 'Stop'
Set-Location (Resolve-Path "$PSScriptRoot\..\..")

$before = git rev-parse HEAD
git pull --ff-only
if ($LASTEXITCODE) { throw "git pull failed ($LASTEXITCODE)" }
$after = git rev-parse HEAD
$hasChanged = {
  param([string]$path)
  git diff --quiet $before $after -- $path
  $LASTEXITCODE -ne 0
}

if (-not (Test-Path node_modules) -or (& $hasChanged 'package-lock.json')) {
  npm.cmd ci --no-audit --no-fund
  if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" }
}
npx.cmd vite build
if ($LASTEXITCODE) { throw "vite build failed ($LASTEXITCODE)" }
# robocopy counts copied files in its exit code; only 8 and above is a failure.
robocopy dist $Site /MIR /NFL /NDL /NP /NJH /NJS
if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
$global:LASTEXITCODE = 0

if (& $hasChanged 'bridge') {
  if (& $hasChanged 'bridge/package-lock.json') {
    npm.cmd ci --omit=dev --no-audit --no-fund --prefix bridge
    if ($LASTEXITCODE) { throw "npm ci in bridge failed ($LASTEXITCODE)" }
  }
  # As register-bridge-task.ps1 does before a start: the task's PowerShell ends, node under cmd
  # keeps the port.
  $listenerOf = { (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -First 1 }
  Stop-ScheduledTask -TaskName $TaskName
  $old = & $listenerOf
  if ($old) { Stop-Process -Id $old -Force }
  Start-Sleep -Seconds 3
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Seconds 10
  if (-not (& $listenerOf)) { throw "the bridge does not listen on port $Port after its restart" }
  Write-Host 'bridge restarted'
}
Write-Host "web app is at $(git log --oneline -1)"
