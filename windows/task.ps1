param([Parameter(Mandatory=$true)][ValidateSet('install','status','uninstall')][string]$Action)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'UmaCodexGateway-' + $identity.User.Value
$scriptPath = Join-Path $PSScriptRoot 'start.mjs'
$argument = '"' + $scriptPath + '"'
$existing = Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $name }
if ($Action -eq 'status') {
    if (!$existing) { 'Not installed' } else { $existing | Select-Object TaskName, State }
    return
}
if ($Action -eq 'uninstall') {
    if (!$existing) { return }
    if ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Arguments -ne $argument) { throw 'Different installation; not removed.' }
    Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$true
    return
}
if ($existing) { throw 'Already installed. Check the current task before replacing it.' }
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$run = New-ScheduledTaskAction -Execute $node -Argument $argument -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $run -Trigger $trigger -Principal $principal -Settings $settings
