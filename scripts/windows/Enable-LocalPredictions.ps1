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
Write-Output '[TurfLab] Local predictions enabled.'
if ($Start) {
    & (Join-Path $PSScriptRoot 'Start-LocalPredictions.ps1') -DataHome $DataHome
}
