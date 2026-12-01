param([string]$DataHome, [switch]$Start)
. (Join-Path $PSScriptRoot 'Common.ps1')
$runtimeHome = Get-TurfHome $DataHome
$workerHome = Join-Path $runtimeHome 'local-predictions'
$null = New-Item -ItemType Directory -Force -Path $workerHome
$enabledFile = Join-Path $workerHome 'enabled'
$disabledFile = Join-Path $workerHome 'disabled'
if (Test-Path -LiteralPath $disabledFile) {
    Remove-Item -LiteralPath $disabledFile
}
if (-not (Test-Path -LiteralPath $enabledFile)) {
    Set-Content -LiteralPath $enabledFile -Value ([datetime]::UtcNow.ToString('o')) -Encoding utf8
}
try {
    $token = Get-TurfToken
    $body = @{ paused = $false; updated_by = 'cli' } | ConvertTo-Json -Compress
    $null = Invoke-RestMethod 'http://127.0.0.1:8787/api/local-predictions/control' -Method Post -ContentType 'application/json' -Headers @{ Authorization = "Bearer $token" } -Body $body -TimeoutSec 5
} catch {
    # Ignore when the local API server is not running.
}
Write-Output '[TurfLab] Local predictions enabled.'
if ($Start) {
    & (Join-Path $PSScriptRoot 'Start-LocalPredictions.ps1') -DataHome $DataHome
}
