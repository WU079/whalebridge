$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$infoPath = Join-Path $root 'data\server.json'
if (-not (Test-Path $infoPath)) {
  Write-Host 'No server.json found; nothing to stop.'
  exit 0
}
try { $info = Get-Content $infoPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { Write-Host 'server.json is unreadable.'; exit 1 }
$serverPid = [int]$info.pid
$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$serverPid" -ErrorAction SilentlyContinue
if (-not $proc) {
  Write-Host "WhaleBridge is not running (stale pid $serverPid)."
  Remove-Item $infoPath -Force -ErrorAction SilentlyContinue
  exit 0
}
if ($proc.Name -notmatch '^node(\.exe)?$' -or $proc.CommandLine -notmatch 'src\\server\.mjs') {
  Write-Host "PID $serverPid does not look like WhaleBridge; refusing to stop it."
  exit 1
}
Stop-Process -Id $serverPid -Force
Start-Sleep -Milliseconds 600
Remove-Item $infoPath -Force -ErrorAction SilentlyContinue
Write-Host 'WhaleBridge stopped.'
