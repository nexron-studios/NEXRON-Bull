# Runs the Bull bridge in the foreground and starts it again when it ends; the scheduled task from
# register-bridge-task.ps1 calls it. Works with Windows PowerShell 5.1. Output goes to
# %USERPROFILE%\.nexron-chat\bridge.log.
# Usage: powershell -File start-bridge.ps1 -Origin https://<BULL_HOST> [-Port 3060] [-Machines a,b]
param(
  [Parameter(Mandatory = $true)][string]$Origin,
  [int]$Port = 3060,
  # ssh aliases of other machines the phone may reach (stage 3), `alias:macos` or `alias:linux`
  # for a system other than the one in machines.json (else Windows); `*` adds every machine
  # of Bull's own list and follows it; empty: only this one
  [string]$Machines = ''
)
$ErrorActionPreference = 'Stop'

$bridge = Split-Path -Parent $PSScriptRoot
$log = Join-Path $env:USERPROFILE '.nexron-chat\bridge.log'
$env:BULL_BRIDGE_ORIGINS = $Origin
$env:BULL_BRIDGE_PORT = "$Port"
$env:BULL_BRIDGE_MACHINES = $Machines

Set-Location $bridge
# Task Scheduler's "restart on failure" left a bridge that ended with an exit code down for a day
# and a half (25.12.2026), so this script starts it again itself and logs when and how it ended.
# Only a first start that ends within its first seconds stops the script: that is a setup error
# (no token, a wrong origin), and starting it again would only fill the log.
$minHealthySeconds = 30
$firstPauseSeconds = 5
$maxPauseSeconds = 300
$logFreeTries = 30

# cmd opens the log without write sharing: while a child of the last bridge (an ssh or agentd it
# started) still holds the file, the next append fails, and with it the next start.
$waitForLog = {
  for ($try = 0; $try -lt $logFreeTries; $try++) {
    try { [IO.File]::Open($log, 'Append', 'Write', 'None').Close(); return }
    catch { Start-Sleep -Seconds 2 }
  }
}

$hasRun = $false
$pauseSeconds = $firstPauseSeconds
while ($true) {
  $started = Get-Date
  # npm start runs the node line from package.json. cmd for the redirection: PowerShell 5.1
  # would write the log as UTF-16 and wrap stderr lines.
  & cmd /d /c "npm start >> `"$log`" 2>&1"
  $code = $LASTEXITCODE
  $ranSeconds = [int]((Get-Date) - $started).TotalSeconds
  $ended = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  & $waitForLog
  & cmd /d /c "echo bull-bridge: ended $ended with exit code $code after $ranSeconds s >> `"$log`""
  if ($ranSeconds -ge $minHealthySeconds) {
    $hasRun = $true
    $pauseSeconds = $firstPauseSeconds
  }
  elseif (-not $hasRun) { exit $code }
  # A start that keeps failing (the port not free yet, the log still held) gets more time each try.
  else { $pauseSeconds = [Math]::Min($pauseSeconds * 2, $maxPauseSeconds) }
  Start-Sleep -Seconds $pauseSeconds
}
