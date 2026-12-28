param(
    [string]$DataHome,
    [string]$Origin = 'http://127.0.0.1:8787'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Common.ps1')

$runtimeHome = Get-TurfHome $DataHome
$manifestHome = Join-Path $runtimeHome 'prediction-desk/process'
$running = Get-TurfProcess $manifestHome
if ($running) {
    Write-Output "[PredictionDesk] process: RUNNING (PID $($running.ProcessId))"
} else {
    Write-Output "[PredictionDesk] process: STOPPED"
}

try {
    $token = Get-TurfToken
    $status = Invoke-RestMethod "$Origin/api/prediction-desk/status" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 10
    $runner = $status.runner
    Write-Output ("[PredictionDesk] api runner: online={0} worker_id={1} last_seen={2} requeued_stale={3}" -f $runner.online, $runner.worker_id, $runner.last_seen_at, $runner.requeued_stale_count)
    Write-Output ("[PredictionDesk] jobs: queued={0} running={1} completed={2} failed={3}" -f $status.counts.queued, $status.counts.running, $status.counts.completed, $status.counts.failed)
} catch {
    Write-Warning "[PredictionDesk] api status check failed: $($_.Exception.Message)"
}
