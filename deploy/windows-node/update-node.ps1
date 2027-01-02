# Updates the Topics node to the given version and restarts it. Launched by the scheduled task
# "topics-node-update" (Interactive, created by node-prep): over ssh the NSIS installer fails silently.
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Dir = $(if ($env:TOPICS_NODE_DIR) { $env:TOPICS_NODE_DIR } else { "C:\topics-node" })
)
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Dir\install-node.ps1" -Version $Version -Dir $Dir
$rc = $LASTEXITCODE
# install-node.ps1 stops topics-server: the node restarts from its task, updated or not.
Start-ScheduledTask -TaskName "topics-node"
# Files in place are not a running node: 3.0.1 renamed the server, an old start-node.ps1 looked for
# the old name, and this log said "exit 0" for an hour and a half with the node down.
$end = (Get-Date).AddMinutes(5)
while (-not (Get-NetTCPConnection -State Listen -LocalPort 3341 -ErrorAction SilentlyContinue)) {
  if ((Get-Date) -gt $end) {
    "$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) the node did not come back: see start.log" | Add-Content "$Dir\logs\update.log"
    if ($rc -eq 0) { $rc = 3 }
    break
  }
  Start-Sleep 3
}
"$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) update $Version exit $rc" | Add-Content "$Dir\logs\update.log"
exit $rc
