param(
    [ValidateRange(5, 300)][int]$Seconds = 30,
    [string[]]$Slots = @('viktor', 'birgit')
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$serverPath = Join-Path $root 'DayZServer_x64.exe'
$server = @(Get-Process DayZServer_x64 | Where-Object Path -eq $serverPath)
if ($server.Count -ne 1) { throw 'Expected exactly one main DayZ server process.' }
$serverId = $server[0].Id
$cpuStart = $server[0].TotalProcessorTime.TotalSeconds

function Read-BridgeSample {
    foreach ($slot in $Slots) {
        if ($slot -notmatch '^[a-z0-9_]+$') { throw 'Invalid survivor slot.' }
        $path = Join-Path $root "profiles\IsuSurvivor\state_$slot.json"
        for ($attempt = 0; $attempt -lt 5; $attempt++) {
            try {
                $state = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
                $age = ((Get-Date) - (Get-Item -LiteralPath $path).LastWriteTime).TotalSeconds
                if ($age -gt 6 -or !$state.npc.alive) { throw "Survivor $slot is stale or offline." }
                [pscustomobject]@{ Slot = $slot; Seq = $state.seq }
                break
            } catch {
                if ($attempt -eq 4) { throw }
                Start-Sleep -Milliseconds 150
            }
        }
    }
}

$start = @(Read-BridgeSample)
$timer = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Seconds $Seconds
$end = @(Read-BridgeSample)
$timer.Stop()
$current = Get-Process -Id $serverId
$elapsed = $timer.Elapsed.TotalSeconds
$streams = for ($i = 0; $i -lt $Slots.Count; $i++) {
    if ($end[$i].Seq -lt $start[$i].Seq) { throw 'A bridge slot restarted during the sample.' }
    [pscustomobject]@{
        Slot = $Slots[$i]
        UpdatesPerSecond = [Math]::Round(($end[$i].Seq - $start[$i].Seq) / $elapsed, 2)
    }
}
[pscustomobject]@{
    Survivors = $Slots.Count
    Seconds = [Math]::Round($elapsed, 1)
    ServerCpuCores = [Math]::Round(($current.TotalProcessorTime.TotalSeconds - $cpuStart) / $elapsed, 2)
    ServerWorkingSetMiB = [Math]::Round($current.WorkingSet64 / 1MB, 0)
    BridgeStreams = @($streams)
} | ConvertTo-Json -Depth 4
