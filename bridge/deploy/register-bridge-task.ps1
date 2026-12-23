# Registers the scheduled task "Bull Bridge": starts the bridge at boot as the current user
# (that user's Claude profiles and agentd), whether or not someone is logged on, and starts it
# again when it ends. Run once, in an elevated Windows PowerShell 5.1, as the user Bull runs as.
# Usage: powershell -File register-bridge-task.ps1 -Origin https://<BULL_HOST>
#        ... -Machines 'main-pc:windows,*' for other machines too (see start-bridge.ps1); quoted, or
#        PowerShell makes two arguments of it
#        powershell -File register-bridge-task.ps1 -Remove
param(
  [string]$Origin,
  [int]$Port = 3060,
  [string]$Machines = '',
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$name = 'Bull Bridge'

# Stopping the task ends only its PowerShell; node under cmd and npm keeps the port, and a new
# start then fails on it while the old bridge keeps its old settings.
$stopRunningBridge = {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  $listener.OwningProcess | Select-Object -Unique | Where-Object { $_ } |
    ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }
}

if ($Remove) {
  & $stopRunningBridge
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Host "Task '$name' removed"
  return
}
if (-not $Origin) { throw 'Name the page that serves Bull: -Origin https://<BULL_HOST>' }

$script = Join-Path $PSScriptRoot 'start-bridge.ps1'
$arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Origin $Origin -Port $Port"
if ($Machines) { $arguments += " -Machines $Machines" }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtStartup
# S4U: runs without a stored password and without a logged-on user, with no network credentials;
# the bridge only talks to localhost (and ssh with the user's key from stage 3 on).
# The account from the token, not USERDOMAIN: over SSH that is the workgroup, which no account has.
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

& $stopRunningBridge
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
Write-Host "Task '$name' registered and started; log in $env:USERPROFILE\.nexron-chat\bridge.log"
