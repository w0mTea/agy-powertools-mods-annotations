param(
  [switch]$PurgeData
)
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$userData = if ($env:ANTIGRAVITY_USER_DATA_DIR) { $env:ANTIGRAVITY_USER_DATA_DIR } else { Join-Path $env:APPDATA 'Antigravity' }
$embedded = Join-Path $userData 'bin\agy-node.exe'

function Test-Node22([string]$bin) {
  if (-not $bin) { return $false }
  try {
    $ok = & $bin -p "Number(process.versions.node.split('.')[0])>22||(Number(process.versions.node.split('.')[0])===22&&Number(process.versions.node.split('.')[1])>=13)" 2>$null
    return ($ok -eq 'true')
  } catch { return $false }
}

$nodeCmd = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
$runtime = if (Test-Node22 $nodeCmd) { $nodeCmd } elseif ((Test-Path $embedded) -and (Test-Node22 $embedded)) { $embedded } else { $null }
if (-not $runtime) {
  Write-Error 'Node.js >= 22.13 (or Antigravity bundled agy-node.exe) is required.'
  exit 1
}
$extraArgs = @()
if ($PurgeData) { $extraArgs += '--purge-data' }
& $runtime (Join-Path $scriptDir 'scripts\uninstall.mjs') @extraArgs
exit $LASTEXITCODE
