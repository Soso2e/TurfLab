param(
    [string]$DataHome,
    [string]$Origin = 'http://127.0.0.1:8787',
    [string]$WorkerId = 'local-prediction-desk',
    [int]$IntervalMs = 3000,
    [string]$Model = ''
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Common.ps1')

$runtimeHome = Get-TurfHome $DataHome
$workerHome = Join-Path $runtimeHome 'prediction-desk'
$manifestHome = Join-Path $workerHome 'process'
$runningWorker = Get-TurfProcess $manifestHome
if ($runningWorker) {
    Write-Output "Prediction desk worker is already running (PID $($runningWorker.ProcessId))."
    Test-TurfCheckout $runningWorker 'Prediction desk worker'
    return
}

# Clean stale lock if the recorded PID is no longer a prediction-desk-runner process.
$lock = Join-Path $workerHome 'worker.lock'
if (Test-Path -LiteralPath $lock) {
    $lockPid = 0
    if ([int]::TryParse((Get-Content -LiteralPath $lock -Raw).Trim(), [ref]$lockPid) -and $lockPid -gt 0) {
        $holder = Get-CimInstance Win32_Process -Filter "ProcessId = $lockPid" -ErrorAction SilentlyContinue
        if ($holder -and $holder.Name -eq 'node.exe' -and $holder.CommandLine -match 'prediction-desk-runner\.ts') {
            throw "Prediction desk worker PID $lockPid holds the lock but has no manifest. Inspect it; nothing was changed."
        }
        Move-Item -LiteralPath $lock -Destination ($lock + '.stale-' + [guid]::NewGuid().ToString('N'))
        Write-Output "Archived stale prediction desk lock (PID $lockPid)."
    }
}

$null = New-Item -ItemType Directory -Force -Path $manifestHome, (Join-Path $runtimeHome 'logs')
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$scriptFile = Join-Path $RepoRoot 'scripts/prediction-desk-runner.ts'
$argsList = @(
    '--import', 'tsx',
    "`"$scriptFile`"",
    '--worker',
    '--loop',
    '--data-home', "`"$runtimeHome`"",
    '--origin', "`"$Origin`"",
    '--worker-id', "`"$WorkerId`"",
    '--interval-ms', "$IntervalMs"
)
if ($Model -and $Model -match '^[A-Za-z0-9_.-]+$') {
    $argsList += @('--model', $Model)
}

$child = Start-Process -FilePath (Get-Command node).Source `
    -ArgumentList $argsList `
    -WorkingDirectory $RepoRoot `
    -WindowStyle Hidden `
    -PassThru `
    -RedirectStandardOutput (Join-Path $runtimeHome "logs/prediction-desk-$stamp.out.log") `
    -RedirectStandardError (Join-Path $runtimeHome "logs/prediction-desk-$stamp.err.log")

Start-Sleep -Seconds 2
$live = Get-CimInstance Win32_Process -Filter "ProcessId = $($child.Id)" -ErrorAction SilentlyContinue
if (-not $live) {
    throw 'Prediction desk worker exited immediately. Check logs/prediction-desk-*.err.log.'
}

@{
    pid = $child.Id
    command_line = $live.CommandLine
    created_at = $live.CreationDate.ToUniversalTime().ToString('o')
    worker_id = $WorkerId
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $manifestHome 'process.json') -Encoding utf8

Write-Output "Prediction desk worker started (PID $($child.Id), worker_id=$WorkerId)."
