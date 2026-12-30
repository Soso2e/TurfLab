# Registers a task that records pre-cutoff odds every day from 08:00. It re-checks every
# 15 minutes; a running recorder is never started twice, and a finished day exits at once.
# Remove with: Unregister-ScheduledTask -TaskName TurfLab-BoatOddsRecorder
param([Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
$name = 'TurfLab-BoatOddsRecorder'
if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    throw "Task $name already exists. Inspect it before changing it."
}
$Out = [IO.Path]::GetFullPath($Out).TrimEnd('\')
if ($Out -match '["\r\n]') { throw 'Out must not contain quotes or newlines.' }
$script = Join-Path $PSScriptRoot 'Invoke-BoatOddsRecorder-Hidden.vbs'
$exe = Join-Path $env:SystemRoot 'System32/wscript.exe'
$action = New-ScheduledTaskAction -Execute $exe -Argument "//B //NoLogo `"$script`" `"$Out`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 16) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Record BOAT RACE trio/trifecta odds before cutoff for research (no purchases).' | Out-Null
Write-Output "Installed $name. Output: $Out"
