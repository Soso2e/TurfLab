param([Parameter(Mandatory)][string]$Out)
# Task Scheduler entry point. Records odds until the day's last race, then exits.
$ErrorActionPreference = 'Stop'
$hour = (Get-Date).Hour
if ($hour -lt 8 -or $hour -ge 23) { exit 0 }
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
Set-Location -LiteralPath $repo
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$ErrorActionPreference = 'Continue'
& node node_modules/tsx/dist/cli.mjs scripts/boatrace-odds-recorder.ts --out $Out *> (Join-Path $Out 'last-run.log')
exit $LASTEXITCODE
