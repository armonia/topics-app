# Headless Topics server on the PC, as a NODE of another Topics.
# Launched by the "topics-node" scheduled task (register-node.ps1) through
# run-hidden.vbs: no window on the desktop of whoever uses the PC.
#
# Ports, both on 127.0.0.1 only (the firewall is not touched):
#   3333  main port: the PC itself is the owner here (loopback).
#   3341  "tunnel" listener: the other machine arrives through ssh -L and counts
#         as remote, so it must have paired. Never route the tunnel to 3333:
#         whoever arrives from loopback is the owner without credentials.
#
# The model: the claude CLI launched by the node inherits ANTHROPIC_BASE_URL
# (tunnel -R to the model proxy of the paired Topics) and ANTHROPIC_AUTH_TOKEN (a node
# token issued by that Topics, valid only there). No Claude login on the PC.
param(
  [string]$Dir = $(if ($env:TOPICS_NODE_DIR) { $env:TOPICS_NODE_DIR } else { "C:\topics-node" }),
  [int]$Port = 3333
)
$ErrorActionPreference = "Continue"
$inst = Join-Path $env:LOCALAPPDATA "Topics"
New-Item -ItemType Directory -Force -Path "$Dir\logs", "$Dir\state\data", "$Dir\state\home" | Out-Null
$log = "$Dir\logs\start.log"
function Say($t) { "$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) $t" | Add-Content $log }

# One launcher per folder. The task calls this script every few minutes, in case the launcher
# itself died: while one is alive, even in the pause before a restart, the others leave at once.
$only = New-Object Threading.Mutex($false, ("Global\topics-node-" + ($Dir.ToLower() -replace '[^a-z0-9]', '-')))
try { if (-not $only.WaitOne(0)) { exit 0 } } catch [Threading.AbandonedMutexException] { Say "the launcher before this one died: taking over" }

# A node stopped on purpose stays stopped, whoever calls: remove the file to start it again.
if (Test-Path "$Dir\stop") { exit 0 }
# If something else already listens on the port (the desktop app), do not start.
if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { Say "$Port already taken: exiting"; exit 0 }

$env:NO_TLS = "1"
# The server raises itself above the work it runs: the paired machine must keep hearing it
# while the PC is busy (server/lib/low-priority.ts).
$env:TOPICS_NODE_SERVICE = "1"
$env:BUN_PORT = "$Port"
$env:SERVER_HOST = "127.0.0.1"
$env:TOPICS_TUNNEL_HTTP_PORT = "3341"
$env:TOPICS_DATA_DIR = "$Dir\state"
$env:DATA_DIR = "$Dir\state\data"
$env:TOPICS_HOME = "$Dir\state\home"
# The server runs on its own, without a checkout under it.
$env:TOPICS_RUST_SOLO = "1"
$env:TOPICS_FRONT_ROOT = "$Dir\state"
$env:HOME = $env:USERPROFILE
$env:TOPICS_PUBLIC_DIR = "$inst\_up_\_up_\public"
$env:TOPICS_PTY_BRIDGE_BIN = "$inst\pty-bridge.exe"
# git must never ask for credentials with a window (Git Credential Manager):
# repos arrive from the other machine as a bundle, the PC has no GitHub token.
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE = "Never"
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
# The model also goes into the "env" block of ~/.claude/settings.json. Topics
# launches the CLI with --setting-sources user, and then that block wins over the
# process environment. It is needed because the CLIs are launched by pty-bridge.exe,
# which survives server restarts: born before model.env, it would never get the two
# variables, and the CLI would go straight to Anthropic with the PC's own login.
function Set-ClaudeModelEnv([string]$BaseUrl, [string]$Token) {
  $f = Join-Path $env:USERPROFILE ".claude\settings.json"
  $s = if (Test-Path $f) { Get-Content $f -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
  if (-not (Test-Path "$f.before-node") -and (Test-Path $f)) { Copy-Item $f "$f.before-node" }
  if (-not $s.PSObject.Properties["env"]) { $s | Add-Member -NotePropertyName env -NotePropertyValue ([pscustomobject]@{}) }
  foreach ($k in "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN") { $s.env.PSObject.Properties.Remove($k) }
  if ($BaseUrl -and $Token) {
    $s.env | Add-Member -NotePropertyName ANTHROPIC_BASE_URL -NotePropertyValue $BaseUrl
    $s.env | Add-Member -NotePropertyName ANTHROPIC_AUTH_TOKEN -NotePropertyValue $Token
  }
  # UTF-8 without BOM: with the BOM the CLI does not read the file.
  [IO.File]::WriteAllText($f, ($s | ConvertTo-Json -Depth 32), (New-Object Text.UTF8Encoding($false)))
}
# Runs the server and waits for the server alone. `& $exe *>> log` waited for the end of its
# OUTPUT, and every process the server starts inherits that: one `git` left behind by a crash kept
# the launcher waiting for hours, with the node down and no "exited with" in start.log.
function Invoke-Server([string]$Exe, [string]$LogFile) {
  # A log too big, or written in UTF-16 by the earlier launcher, makes room: one is kept.
  if (Test-Path $LogFile) {
    $head = @(Get-Content $LogFile -Encoding Byte -TotalCount 2)
    if ((Get-Item $LogFile).Length -gt 50MB -or ($head[0] -eq 0xFF -and $head[1] -eq 0xFE)) {
      try { Move-Item $LogFile "$LogFile.old" -Force -ErrorAction Stop } catch { Say "server.log not rotated: $($_.Exception.Message)" }
    }
  }
  $info = New-Object Diagnostics.ProcessStartInfo $Exe
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $server = [Diagnostics.Process]::Start($info)
  # Append-only handles: two writers on one file, and neither covers the other.
  $share = [IO.FileShare]"ReadWrite, Delete"
  $copies = @($server.StandardOutput, $server.StandardError | ForEach-Object {
    $file = New-Object IO.FileStream($LogFile, [IO.FileMode]::OpenOrCreate, [Security.AccessControl.FileSystemRights]::AppendData, $share, 1, [IO.FileOptions]::None)
    $_.BaseStream.CopyToAsync($file)
  })
  while (-not $server.WaitForExit(60000)) { }
  # The last lines, if nobody else holds the output; otherwise they keep arriving on their own.
  try { [void][Threading.Tasks.Task]::WaitAll($copies, 2000) } catch { Say "server.log: $($_.Exception.InnerException.Message)" }
  return $server.ExitCode
}
# An update replaces the server's files: a server started in the middle locks them.
function Test-Installing {
  [bool](Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'install-node\.ps1' })
}
# Restarts by itself if it dies, with a growing pause: a crash loop
# must not eat the PC.
$pause = 5
while ($true) {
  # Ten minutes at most: an installer that hangs must not keep the node down.
  $until = (Get-Date).AddMinutes(10)
  while ((Test-Installing) -and (Get-Date) -lt $until) { Start-Sleep 3 }
  # Re-read at every start: a new (or removed) token applies from the next launch.
  $cfg = "$Dir\model.env"
  foreach ($k in "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN") { Remove-Item "env:$k" -ErrorAction SilentlyContinue }
  if (Test-Path $cfg) {
    foreach ($line in Get-Content $cfg) {
      if ($line -match '^\s*([A-Z_]+)=(.*)$') { Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] }
    }
    Say "model: via $env:ANTHROPIC_BASE_URL"
  } else { Say "model: no $cfg (the node has no model)" }
  try { Set-ClaudeModelEnv $env:ANTHROPIC_BASE_URL $env:ANTHROPIC_AUTH_TOKEN; Say "CLI settings.json aligned" }
  catch { Say "CLI settings.json NOT aligned: $($_.Exception.Message)" }
  # The installed server. A release older than the Rust sidecar has only
  # topics-server.exe, and the node may still be on one until node-prep updates it.
  $exe = if (Test-Path "$inst\topics-server-rust.exe") { "$inst\topics-server-rust.exe" } else { "$inst\topics-server.exe" }
  # The server cannot read its own version: whoever starts it says it (else it answers "dev").
  $env:TOPICS_APP_VERSION = "$((Get-Item "$inst\app.exe" -ErrorAction SilentlyContinue).VersionInfo.FileVersion)"
  Say "starting: $exe $env:TOPICS_APP_VERSION"
  $t0 = Get-Date
  # A start that fails (no memory left on the PC) is one more exit to recover from.
  $code = try { Invoke-Server $exe "$Dir\logs\server.log" } catch { "no start: $($_.Exception.Message)" }
  $elapsed = [int]((Get-Date) - $t0).TotalSeconds
  Say "exited with $code after $elapsed s"
  if (Test-Path "$Dir\stop") { Say "found $Dir\stop: not restarting"; exit 0 }
  if ($elapsed -gt 300) { $pause = 5 } else { $pause = [Math]::Min($pause * 2, 300) }
  Start-Sleep $pause
}
