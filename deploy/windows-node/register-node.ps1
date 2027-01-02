# Registers the "topics-node" task: starts at BOOT, with no logon and no password (S4U), and right now.
# Then every 5 minutes, in case the launcher itself died (a PC out of memory closes that too):
# start-node.ps1 leaves at once when one is already alive.
# S4U = "run whether the user is logged on or not" without storing the password: no Windows
# network credentials (SMB), but HTTPS, claude, git and gh (token in %APPDATA%) work.
# Priority 4 is "normal": a task's default (7) runs the node and all it spawns below normal.
param(
  [string]$Dir = $(if ($env:TOPICS_NODE_DIR) { $env:TOPICS_NODE_DIR } else { "C:\topics-node" }),
  [string]$User = "$env:COMPUTERNAME\$env:USERNAME",
  [switch]$NoStart
)
$ErrorActionPreference = "Stop"
$arg = "//B //Nologo $Dir\run-hidden.vbs powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Dir\start-node.ps1 -Dir $Dir"
$a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument $arg
$tr = @(
  (New-ScheduledTaskTrigger -AtStartup),
  (New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$pr = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
$st = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Priority 4
Register-ScheduledTask -TaskName "topics-node" -Action $a -Trigger $tr -Principal $pr -Settings $st -Force | Out-Null
if ($NoStart) { "registered"; exit 0 }
Start-ScheduledTask -TaskName "topics-node"
"registered and started"
