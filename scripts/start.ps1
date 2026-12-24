param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$healthUrl = 'http://127.0.0.1:8790/api/health'
$isUp = $false
try {
  $h = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
  if ($h.name -eq 'whalebridge') { $isUp = $true }
} catch {}

if (-not $isUp) {
  $listener = Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue
  if ($listener) {
    Write-Host 'Port 8790 is in use by another service. WhaleBridge was not started.'
    exit 1
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $root 'data') | Out-Null
  Start-Process -FilePath 'node' -ArgumentList '--disable-warning=ExperimentalWarning', 'src\server.mjs' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput (Join-Path $root 'data\server.log') -RedirectStandardError (Join-Path $root 'data\server.err.log') | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    try {
      $r = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 1
      if ($r.name -eq 'whalebridge') { $isUp = $true; break }
    } catch {}
  }
  if (-not $isUp) {
    Write-Host 'WhaleBridge did not start. Check data\server.err.log.'
    exit 1
  }
  Write-Host 'WhaleBridge is up at http://127.0.0.1:8790'
} else {
  Write-Host 'WhaleBridge is already running at http://127.0.0.1:8790'
}

if (-not $NoBrowser) {
  $entryFile = Join-Path $root 'data\entry-url.txt'
  if (Test-Path $entryFile) {
    $url = (Get-Content $entryFile -Encoding UTF8 -TotalCount 1).Trim()
    if ($url) { Start-Process $url }
  }
}
