# Run on a Windows PC: powershell -Command "Invoke-Pester deploy/windows-node/start-node.Tests.ps1"
# The real launcher in a folder of its own, with a server that leaves a child behind and dies.
Describe "start-node" {
  $box = Join-Path $env:TEMP "start-node-test-$PID"
  $script = Join-Path $PSScriptRoot "start-node.ps1"
  $port = 39333
  New-Item -ItemType Directory -Force "$box\local\Topics", "$box\user\.claude", "$box\node" | Out-Null
  Add-Type -OutputType ConsoleApplication -OutputAssembly "$box\local\Topics\topics-server-rust.exe" -TypeDefinition @'
using System; using System.Diagnostics;
class FakeServer { static int Main() {
  Console.WriteLine("the server is up"); Console.Error.WriteLine("and complains");
  Process.Start(new ProcessStartInfo("ping.exe", "-n 97 127.0.0.97") { UseShellExecute = false });
  return 7;
} }
'@
  $saved = $env:LOCALAPPDATA, $env:USERPROFILE
  $env:LOCALAPPDATA = "$box\local"; $env:USERPROFILE = "$box\user"
  function Start-Launcher { Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Dir `"$box\node`" -Port $port" -WindowStyle Hidden -PassThru }
  function Read-Start { if (Test-Path "$box\node\logs\start.log") { @(Get-Content "$box\node\logs\start.log") } else { @() } }
  function Wait-Starts([int]$n, [int]$seconds) {
    $end = (Get-Date).AddSeconds($seconds)
    while (@(Read-Start | Where-Object { $_ -match 'starting:' }).Count -lt $n -and (Get-Date) -lt $end) { Start-Sleep -Milliseconds 300 }
    @(Read-Start | Where-Object { $_ -match 'starting:' }).Count
  }
  $launcher = Start-Launcher
  try {
    It "starts the server again when it dies, with a child of it still alive" {
      (Wait-Starts 2 45) -ge 2 | Should Be $true
      (Read-Start | Where-Object { $_ -match 'exited with 7 ' } | Measure-Object).Count -ge 1 | Should Be $true
      @(Get-CimInstance Win32_Process -Filter "Name='ping.exe'" | Where-Object { $_.CommandLine -match '-n 97 127.0.0.97' }).Count -ge 1 | Should Be $true
    }
    It "keeps both outputs of the server in the log" {
      $text = Get-Content "$box\node\logs\server.log" -Raw
      $text | Should Match "the server is up"
      $text | Should Match "and complains"
    }
    It "leaves at once when a launcher is already alive" {
      $second = Start-Launcher
      $second.WaitForExit(30000) | Should Be $true
      $launcher.HasExited | Should Be $false
    }
    It "is taken over when the launcher itself dies" {
      Stop-Process -Id $launcher.Id -Force
      $launcher.WaitForExit(10000) | Out-Null
      $before = Wait-Starts 1 1
      $launcher = Start-Launcher
      (Wait-Starts ($before + 1) 45) -gt $before | Should Be $true
      Stop-Process -Id $launcher.Id -Force
    }
    It "stays down when somebody stopped the node on purpose" {
      New-Item -ItemType File -Force "$box\node\stop" | Out-Null
      $before = Wait-Starts 1 1
      $refused = Start-Launcher
      $refused.WaitForExit(30000) | Should Be $true
      Wait-Starts ($before + 1) 2 | Should Be $before
    }
  } finally {
    $env:LOCALAPPDATA, $env:USERPROFILE = $saved
    Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -like "*$box*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Get-CimInstance Win32_Process -Filter "Name='ping.exe'" | Where-Object { $_.CommandLine -match '-n 97 127.0.0.97' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep 1
    Remove-Item $box -Recurse -Force -ErrorAction SilentlyContinue
  }
}
