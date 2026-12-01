# Keeps the bridge running in the background (launched hidden at logon by the
# scheduled task that install-autostart.ps1 registers). Restarts node if it
# exits, logs to data/bridge.log (rotated at ~5 MB). If something already
# answers on the bridge port (e.g. a manual `npm start`), it waits instead of
# starting a second copy that would fail on the port.
param([string]$Node = 'node')

$ErrorActionPreference = 'Continue'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
Set-Location $repo
$dataDir = Join-Path $repo 'data'
New-Item -ItemType Directory -Force $dataDir | Out-Null
$log = Join-Path $dataDir 'bridge.log'

$port = 4477
$envFile = Join-Path $repo '.env'
if (Test-Path $envFile) {
  $m = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
  if ($m) { $port = [int]$m.Matches[0].Groups[1].Value }
}

function Test-BridgeUp {
  try { Invoke-WebRequest "http://127.0.0.1:$port/health" -TimeoutSec 3 -UseBasicParsing | Out-Null; $true } catch { $false }
}

while ($true) {
  if (Test-BridgeUp) { Start-Sleep -Seconds 60; continue }

  if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) {
    Move-Item -Force $log "$log.1"
  }
  Add-Content $log "`n===== $(Get-Date -Format s) starting bridge =====" -Encoding UTF8
  # Redirect through cmd so node's UTF-8 bytes land as-is (Windows PowerShell's
  # own *>> would re-encode the log as UTF-16).
  & cmd.exe /d /c "`"$Node`" src/index.js >> `"$log`" 2>&1"
  Add-Content $log "===== $(Get-Date -Format s) bridge exited (code $LASTEXITCODE), restarting in 10s =====" -Encoding UTF8
  Start-Sleep -Seconds 10
}
