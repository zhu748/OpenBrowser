# Run on a dedicated Windows Hyper-V HOST, not inside Github's normal hosted runner.
# No network rule, host adapter or other VM is modified. No force/power-off path.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^OpenBrowser-Perf-[A-Za-z0-9-]+$')][string]$VMName,
    [Parameter(Mandatory)][System.Management.Automation.PSCredential]$GuestCredential,
    [Parameter(Mandatory)][string]$Out,
    [Parameter(Mandatory)][switch]$DisposableVMConfirmed,
    [Parameter(Mandatory)][switch]$NoAlternateNetworkDevicesConfirmed,
    [ValidateRange(10,60)][int]$TimeoutMinutes=30
)
$ErrorActionPreference='Stop'
if (-not $DisposableVMConfirmed -or -not $NoAlternateNetworkDevicesConfirmed) {
    throw 'Only the dedicated disposable guest with no passthrough/alternate network devices may run.'
}
if (Test-Path -LiteralPath $Out) { throw 'Host evidence directory must be new.' }
$null=New-Item -ItemType Directory -Path $Out
$Out=(Get-Item -LiteralPath $Out).FullName
$vm=Get-VM -Name $VMName
if ($vm.Name -cne $VMName -or $vm.State -ne 'Running') {
    throw 'Expected exact named running disposable VM and an already active synthetic interactive desktop.'
}
$vmid=$vm.Id
$taskName='OpenBrowser-Native-Perf-Offline'
$guestReport='C:\OpenBrowserPerf\result\performance.json'
$adapters=@(Get-VMNetworkAdapter -VM $vm)
if (($adapters | Group-Object Name | Where-Object Count -gt 1)) { throw 'VM adapter names must be unique.' }
function Has-Connection($a) {
    if (-not $a.PSObject.Properties['SwitchName'] -or -not $a.PSObject.Properties['SwitchId']) { throw 'Adapter switch metadata unavailable.' }
    return [bool]($a.SwitchName -or ($a.SwitchId -and "$($a.SwitchId)" -ne "$([guid]::Empty)") -or $a.Connected -eq $true)
}
foreach ($a in $adapters) {
    if (-not $a.Id -or ((Has-Connection $a) -and (-not $a.SwitchName -or -not $a.SwitchId))) {
        throw 'Unsupported adapter identity or automatic/network pool connection; require ordinary named switches.'
    }
}
$saved=@($adapters | ForEach-Object { [pscustomobject]@{Name=$_.Name;Id="$($_.Id)";SwitchName=$_.SwitchName;SwitchId="$($_.SwitchId)"} })
$record=[ordered]@{schema='ob-perf-hyperv-isolation-v1';vmId="$vmid";initialAdapterConnections=$saved;checks=0;guestStopped=$false;restored=$false;errors=@()}
function Save-Record { $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Out 'isolation.json') -Encoding UTF8 }
Save-Record
function Current-VM { Get-VM -Id $vmid }
function Exact-Adapters {
    $current=@(Get-VMNetworkAdapter -VM (Current-VM))
    if ($current.Count -ne $saved.Count -or ($current | Group-Object Name | Where-Object Count -gt 1)) {
        throw 'VM adapter identity/count changed; refuse further action.'
    }
    foreach ($a in $current) {
        if (@($saved | Where-Object { $_.Name -ceq $a.Name -and $_.Id -ceq "$($a.Id)" }).Count -ne 1) {
            throw 'Unexpected VM adapter; refuse further action.'
        }
    }
    return $current
}
function Assert-Disconnected {
    foreach ($a in (Exact-Adapters)) {
        if (Has-Connection $a) { throw 'External switch connection appeared while benchmark must remain offline.' }
    }
    $record.checks++
}
$session=$null
$touched=$false
$benchmarkResult=$null
try {
    # Record original switch associations before altering any connection.
    $touched=$true
    foreach ($a in (Exact-Adapters)) {
        if (Has-Connection $a) { Disconnect-VMNetworkAdapter -VMNetworkAdapter $a -Confirm:$false }
    }
    Assert-Disconnected
    Save-Record
    # PowerShell Direct uses VMBus instead of the guest IP stack.
    $session=New-PSSession -VMId $vmid -Credential $GuestCredential
    $previous=Invoke-Command -Session $session -ScriptBlock {
        param($name,$report)
        if (Test-Path -LiteralPath $report) { throw 'Guest report path is not fresh.' }
        $t=Get-ScheduledTask -TaskName $name -TaskPath '\'
        if ($t.State -ne 'Ready' -or $t.Principal.LogonType -ne 'Interactive' -or @($t.Actions).Count -ne 1 -or @($t.Triggers | Where-Object { $_ }).Count -ne 0) {
            throw 'Expected pre-registered on-demand interactive benchmark task.'
        }
        $action=@($t.Actions)[0]
        if ($action.Execute -ine (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -or
            $action.Arguments -cne '-NoProfile -File "C:\OpenBrowserPerf\run.ps1"') {
            throw 'Unexpected guest benchmark action; refuse to launch.'
        }
        (Get-ScheduledTaskInfo -TaskName $name -TaskPath '\').LastRunTime
    } -ArgumentList $taskName,$guestReport
    Assert-Disconnected
    Invoke-Command -Session $session -ScriptBlock {
        param($name)
        Start-ScheduledTask -TaskName $name -TaskPath '\'
    } -ArgumentList $taskName
    $deadline=(Get-Date).AddMinutes($TimeoutMinutes)
    do {
        Start-Sleep -Seconds 3
        Assert-Disconnected
        $task=Invoke-Command -Session $session -ScriptBlock {
            param($name,$report)
            $t=Get-ScheduledTask -TaskName $name -TaskPath '\'
            $i=Get-ScheduledTaskInfo -TaskName $name -TaskPath '\'
            [pscustomobject]@{State="$($t.State)";LastRun=$i.LastRunTime;Result=$i.LastTaskResult;Report=(Test-Path -LiteralPath $report)}
        } -ArgumentList $taskName,$guestReport
        $finished=$task.LastRun -gt $previous -and $task.State -notin @('Running','Queued')
    } until ($finished -or (Get-Date) -ge $deadline)
    if (-not $finished) { throw 'Timed out while guest remained physically disconnected.' }
    if (-not $task.Report) { throw 'Guest task completed without performance manifest.' }
    Assert-Disconnected
    Copy-Item -FromSession $session -Path $guestReport -Destination (Join-Path $Out 'performance.json')
    $manifest=Get-Content -LiteralPath (Join-Path $Out 'performance.json') -Raw | ConvertFrom-Json
    if ($manifest.schema -cne 'ob-native-perf-v1') { throw 'Unexpected guest performance schema.' }
    $record.performanceSha256=(Get-FileHash -LiteralPath (Join-Path $Out 'performance.json') -Algorithm SHA256).Hash.ToLowerInvariant()
    $record.guestTaskResult=$task.Result
    $benchmarkResult=($task.Result -eq 0 -and $manifest.status -eq 'measured' -and
                      $manifest.guestLoopbackPreflight -eq 'passed' -and $manifest.guestLoopbackPostflight -eq 'passed')
} catch {
    $record.errors+=('Isolation/benchmark: '+$_.Exception.Message)
} finally {
    if ($session) { Remove-PSSession $session -ErrorAction SilentlyContinue }
    if ($touched) {
        # A clean powered-OFF VM cannot still contain live benchmark processes,
        # including unobserved brokers. Never reconnect while guest is running.
        try {
            if ((Current-VM).State -ne 'Off') {
                $job=Stop-VM -VM (Current-VM) -AsJob -Confirm:$false
                $null=Wait-Job -Job $job -Timeout 120
                if ($job.State -eq 'Completed') { $null=Receive-Job -Job $job -ErrorAction Stop }
                else { throw 'Guest graceful shutdown not confirmed; leave all guest network disconnected.' }
            }
            if ((Current-VM).State -ne 'Off') { throw 'Guest is not Off; do not reconnect.' }
            $record.guestStopped=$true
            foreach ($a in (Exact-Adapters)) {
                $original=@($saved | Where-Object Name -ceq $a.Name)[0]
                if ($original.SwitchName) {
                    if ($a.SwitchName -cne $original.SwitchName -or "$($a.SwitchId)" -cne $original.SwitchId) {
                        $originalSwitch=Get-VMSwitch -Id ([guid]$original.SwitchId)
                        if ($originalSwitch.Name -cne $original.SwitchName) { throw 'Original switch identity/name changed; refuse substitute.' }
                        Connect-VMNetworkAdapter -VMNetworkAdapter $a -VMSwitch $originalSwitch -Confirm:$false
                    }
                } elseif (Has-Connection $a) {
                    Disconnect-VMNetworkAdapter -VMNetworkAdapter $a -Confirm:$false
                }
            }
            foreach ($a in (Exact-Adapters)) {
                $original=@($saved | Where-Object Name -ceq $a.Name)[0]
                if (("$($a.SwitchName)" -cne "$($original.SwitchName)") -or (Has-Connection $a) -ne [bool]$original.SwitchName -or ($original.SwitchName -and "$($a.SwitchId)" -cne $original.SwitchId)) {
                    throw 'Adapter restoration not confirmed.'
                }
            }
            $record.restored=$true
        } catch {
            $record.errors+=('Guest shutdown/network restoration: '+$_.Exception.Message)
        }
    }
    Save-Record
}
# VM intentionally stays Off; operator may boot a fresh run after inspection.
if (-not $benchmarkResult -or -not $record.restored -or $record.errors.Count) {
    throw 'Native performance benchmark incomplete; inspect host isolation.json and guest performance.json if available.'
}
