function Assert-SgcOfflineMaintenance {
    param(
        [Parameter(Mandatory)]
        [string]$ServerRoot,
        [switch]$OwnerConfirmed,
        [switch]$VerifyStable
    )

    if (!$OwnerConfirmed) {
        throw 'Offline maintenance requires explicit owner confirmation that production is stopped.'
    }

    $root = (Resolve-Path -LiteralPath $ServerRoot).Path
    $processes = @(Get-CimInstance Win32_Process)
    $production = @($processes | Where-Object { $_.Name -ieq 'DayZServer_x64.exe' })
    if ($production.Count -gt 0) {
        throw 'Offline maintenance refused: a DayZServer_x64 process is running.'
    }

    $managers = @($processes | Where-Object {
        $_.CommandLine -match '(?i)ServerManager\.ps1'
    })
    if ($managers.Count -gt 0) {
        throw 'Offline maintenance refused: ServerManager.ps1 is still running.'
    }

    $launcherPath = [regex]::Escape((Join-Path $root 'StartDayZ.bat'))
    $launcherShells = @($processes | Where-Object {
        $_.Name -ieq 'cmd.exe' -and $_.CommandLine -match $launcherPath
    })
    $launcherPids = @($launcherShells | Select-Object -ExpandProperty ProcessId)
    $activeLauncherChildren = @($processes | Where-Object {
        $launcherPids -contains $_.ParentProcessId -and $_.Name -match '^(powershell|pwsh)\.exe$'
    })
    if ($activeLauncherChildren.Count -gt 0) {
        throw 'Offline maintenance refused: a StartDayZ.bat supervisor still has an active PowerShell child.'
    }

    $supervisorPattern = '(?i)(ServerManager\.ps1|StartDayZ\.bat|DayZServer_x64\.exe)'
    $tasks = @(
        Get-ScheduledTask | Where-Object {
            if (!$_.Enabled) {
                return $false
            }
            $actions = @($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" })
            return (($actions -join ' ') -match $supervisorPattern)
        }
    )
    if ($tasks.Count -gt 0) {
        throw 'Offline maintenance refused: an enabled scheduled task can start or supervise production.'
    }

    $services = @(Get-CimInstance Win32_Service | Where-Object {
        $_.PathName -match $supervisorPattern
    })
    if ($services.Count -gt 0) {
        throw 'Offline maintenance refused: a Windows service can start or supervise production.'
    }

    $evidence = [pscustomobject]@{
        productionProcesses = 0
        activeManagerProcesses = 0
        activeLauncherChildren = 0
        enabledSupervisorTasks = 0
        supervisorServices = 0
        idleLauncherShellPids = @($launcherPids | Sort-Object)
        productionQuery = 'skipped_after_owner_confirmation'
    }

    if ($VerifyStable) {
        Start-Sleep -Seconds 2
        $confirmed = Assert-SgcOfflineMaintenance -ServerRoot $root -OwnerConfirmed
        if (($evidence.idleLauncherShellPids -join ',') -ne
            ($confirmed.idleLauncherShellPids -join ',')) {
            throw 'Offline maintenance refused: the StartDayZ.bat process set changed during confirmation.'
        }
        return $confirmed
    }

    return $evidence
}
