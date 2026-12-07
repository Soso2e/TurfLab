param([string]$DataHome, [string]$Model = 'gemini-4-hydrogen-medium')
. (Join-Path $PSScriptRoot 'Common.ps1')
$runtimeHome = Get-TurfHome $DataHome
$aiHome = Join-Path $runtimeHome 'boatrace-ai'
$manifestHome = Join-Path $aiHome 'process'
$running = Get-TurfProcess $manifestHome
if ($running) {
    Write-Output 'BoatRace Hydrogen AI worker is running.'
    Test-TurfCheckout $running 'BoatRace AI worker'
    return
}
if (-not (Get-Command agy -ErrorAction SilentlyContinue)) {
    Write-Warning '[TurfLab] agy CLI not found; skipping BoatRace Hydrogen AI worker.'
    return
}
if ($Model -notmatch '^[A-Za-z0-9_.-]+$') { throw 'Invalid model name.' }
$null = New-Item -ItemType Directory -Force -Path $manifestHome, (Join-Path $runtimeHome 'logs')
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$scriptFile = Join-Path $RepoRoot 'scripts/boatrace-ai-worker.ts'
$child = Start-Process -FilePath (Get-Command node).Source -ArgumentList @('--import', 'tsx', "`"$scriptFile`"", '--data-home', "`"$runtimeHome`"", '--model', $Model) -WorkingDirectory $RepoRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtimeHome "logs/boatrace-ai-$stamp.out.log") -RedirectStandardError (Join-Path $runtimeHome "logs/boatrace-ai-$stamp.err.log")
Start-Sleep -Seconds 2
$live = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.Id)"
if (-not $live) { throw 'BoatRace AI worker exited. Check local logs.' }
@{ pid=$child.Id; command_line=$live.CommandLine; created_at=$live.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $manifestHome 'process.json') -Encoding utf8
Write-Output 'BoatRace Hydrogen AI worker started.'
