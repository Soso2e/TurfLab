param(
    [Parameter(Mandatory)][string]$Repo,
    [Parameter(Mandatory)][string]$DataRepo,
    [Parameter(Mandatory)][string]$ResearchHome,
    [Parameter(Mandatory)][string]$RuntimeRepo
)
$ErrorActionPreference = 'Stop'
if ((Get-Date).Hour -lt 8 -or (Get-Date).Hour -ge 23) { exit 0 }
$log = Join-Path $ResearchHome 'worker-events.ndjson'
function Write-ResearchEvent([string]$Status, [string]$Detail) {
    @{ at = [DateTime]::UtcNow.ToString('o'); event = 'boat_strategy_capture'; status = $Status; detail = $Detail; provider = 'deterministic-typescript' } |
        ConvertTo-Json -Compress | Add-Content -LiteralPath $log -Encoding utf8
}
try {
    Set-Location -LiteralPath $Repo
    Write-ResearchEvent 'started' 'capture-and-settlement'
    $result = & node scripts/run-tool.mjs tsx scripts/boatrace-strategy-research.ts capture --data $DataRepo --out $ResearchHome --runtime $RuntimeRepo 2>&1
    if ($LASTEXITCODE -ne 0) { throw ($result -join "`n") }
    Write-ResearchEvent 'completed' ($result -join "`n")
} catch {
    Write-ResearchEvent 'failed' $_.Exception.Message
    exit 1
}
