# Registers (or removes) a per-user scheduled task that starts the bridge
# hidden at Windows logon, via run-bridge.ps1 (restart loop + data/bridge.log).
#   powershell -ExecutionPolicy Bypass -File scripts/autostart/install-autostart.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/autostart/install-autostart.ps1 -Remove
#   ... -StartNow   also starts it immediately
param([switch]$Remove, [switch]$StartNow)

$taskName = 'whatsapp-bridge'

function Stop-BridgeRunner {
  # Stopping the task doesn't reliably take down the runner's node child, so
  # kill the runner tree (powershell running run-bridge.ps1 + its node).
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -match 'run-bridge\.ps1' } |
    ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }
}

if ($Remove) {
  Stop-BridgeRunner
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed scheduled task '$taskName'."
  return
}

$node = (Get-Command node -ErrorAction Stop).Source
$runner = Join-Path $PSScriptRoot 'run-bridge.ps1'
$psExe = (Get-Command powershell.exe).Source
# Launch through `conhost.exe --headless`: on Windows 11 the default console
# host is Windows Terminal, which ignores -WindowStyle Hidden and leaves an
# empty terminal window open for as long as the bridge runs (closing it kills
# the bridge). A headless conhost never creates a window.
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
$argLine = "--headless `"$psExe`" -NoProfile -ExecutionPolicy Bypass -File `"$runner`" -Node `"$node`""

$action = New-ScheduledTaskAction -Execute $conhost -Argument $argLine -WorkingDirectory (Resolve-Path (Join-Path $PSScriptRoot '..\..'))
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Description 'whatsapp-bridge local service (hidden, auto-restart)' -Force | Out-Null
Write-Host "Registered scheduled task '$taskName' (runs at logon, node: $node)."

if ($StartNow) {
  Stop-BridgeRunner
  Start-ScheduledTask -TaskName $taskName
  Write-Host 'Started. Log: data\bridge.log'
}
