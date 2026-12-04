param(
    [Parameter(Mandatory)][string]$DataRepo,
    [Parameter(Mandatory)][string]$ResearchHome,
    [Parameter(Mandatory)][string]$RuntimeRepo,
    [string]$TaskName = 'TurfLab-BoatStrategyResearch-v1'
)
$ErrorActionPreference = 'Stop'
$researchRepo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$DataRepo = (Resolve-Path -LiteralPath $DataRepo).Path
$ResearchHome = (Resolve-Path -LiteralPath $ResearchHome).Path
$RuntimeRepo = (Resolve-Path -LiteralPath $RuntimeRepo).Path
foreach ($path in @($researchRepo, $DataRepo, $ResearchHome, $RuntimeRepo)) {
    if ($path -match '["\r\n]') { throw 'Unsupported path characters.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $ResearchHome 'protocol.json'))) { throw 'Lock the protocol before installing the research task.' }
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { throw 'Task already exists; refusing to replace another run.' }
$runner = Join-Path $PSScriptRoot 'Invoke-BoatStrategyResearch.ps1'
$powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$command = '"' + $powershell + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '" -Repo "' + $researchRepo + '" -DataRepo "' + $DataRepo + '" -ResearchHome "' + $ResearchHome + '" -RuntimeRepo "' + $RuntimeRepo + '"'
$launcher = Join-Path $ResearchHome 'capture-hidden.vbs'
$vbs = 'Set shell = CreateObject("WScript.Shell")' + "`r`n" + 'WScript.Quit shell.Run("' + $command.Replace('"', '""') + '", 0, True)' + "`r`n"
[IO.File]::WriteAllText($launcher, $vbs, [Text.Encoding]::Unicode)
$action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\wscript.exe') -Argument ('//B //Nologo "' + $launcher + '"')
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Isolated BOAT RACE virtual strategy research; immutable pre-cutoff decisions, no runtime bankroll writes.' | Out-Null
Write-Output "Installed research-only task: $TaskName"
