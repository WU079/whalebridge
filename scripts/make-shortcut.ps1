$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
if (-not (Test-Path $desktop)) { Write-Host 'Desktop folder was not found.'; exit 1 }
$icon = Join-Path $root 'public\favicon.ico'
if (-not (Test-Path $icon)) { Write-Host 'public\favicon.ico is missing.'; exit 1 }
$launcher = Join-Path $root 'scripts\start.ps1'
if (-not (Test-Path $launcher)) { Write-Host 'scripts\start.ps1 is missing.'; exit 1 }
$shortcutPath = Join-Path $desktop '鲸桥 WhaleBridge.lnk'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $powershell
$shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $launcher + '"'
$shortcut.WorkingDirectory = $root
$shortcut.IconLocation = $icon + ',0'
$shortcut.Description = '鲸桥 WhaleBridge · 本地多 Agent 协作工作台'
$shortcut.WindowStyle = 7
$shortcut.Save()
Write-Host ('Shortcut ready: ' + $shortcutPath)
