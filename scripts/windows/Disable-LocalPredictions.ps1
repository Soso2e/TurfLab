param([string]$DataHome)
. (Join-Path $PSScriptRoot 'Common.ps1')
$runtimeHome = Get-TurfHome $DataHome
$workerHome = Join-Path $runtimeHome 'local-predictions'
$null = New-Item -ItemType Directory -Force -Path $workerHome
$enabledFile = Join-Path $workerHome 'enabled'
$disabledFile = Join-Path $workerHome 'disabled'
if (Test-Path -LiteralPath $enabledFile) {
    Remove-Item -LiteralPath $enabledFile
}
Set-Content -LiteralPath $disabledFile -Value ([datetime]::UtcNow.ToString('o')) -Encoding utf8
& (Join-Path $PSScriptRoot 'Stop-LocalPredictions.ps1') -DataHome $DataHome
try {
    $token = Get-TurfToken
    $body = @{ paused = $true; updated_by = 'cli' } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod 'http://127.0.0.1:8787/api/local-predictions/control' -Method Post -ContentType 'application/json' -Headers @{ Authorization = "Bearer $token" } -Body $body -TimeoutSec 5
} catch {
    # Ignore when the local API server is not running.
}
Write-Output '[TurfLab] Local predictions disabled and stopped (Codex/Antigravity auto-collection & prediction paused).'
