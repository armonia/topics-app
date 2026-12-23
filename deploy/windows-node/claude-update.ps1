# Keeps the Claude Code CLI of the PC node on the latest release (MSEL-14). Launched by
# the scheduled task "topics-claude-update" that pc-tools.ps1 registers. The native
# updater installs beside the running version, so live CLIs are not touched.
param([string]$Log = "C:\topics-node\logs\claude-update.log")
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User") + ";$env:USERPROFILE\.local\bin;$env:APPDATA\npm"
$out = (& claude update 2>&1 | Out-String).Trim()
$rc = $LASTEXITCODE
$version = (& claude --version 2>&1 | Out-String).Trim()
"$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) exit $rc, $version | $($out -replace '\r?\n', ' ')" | Add-Content $Log
exit $rc
