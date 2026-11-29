param(
    [ValidateRange(30, 14400)][int]$Seconds = 1800,
    [ValidateRange(5, 120)][int]$IntervalSeconds = 20,
    [ValidateRange(1, 65535)][int]$QueryPort = 2305,
    [ValidateRange(1, 65535)][int]$ObserverPort = 8790,
    [switch]$DetailedHost
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$root = (Resolve-Path (Join-Path $project '..')).Path
$exe = Join-Path $root 'DayZServer_x64.exe'
$server = @(Get-Process DayZServer_x64 -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)
if ($server.Count -ne 1) { throw 'Expected one production DayZ server.' }
$serverId = $server[0].Id
$serverStart = $server[0].StartTime
$profile = Join-Path $root 'profiles'
$bridge = Join-Path $profile 'IsuSurvivor'
$anchorPath = Join-Path $bridge 'state_viktor.json'
$stamps = @(foreach ($secondsAfterStart in 0..5) {
    $possible = $serverStart.AddSeconds($secondsAfterStart).ToString('yyyy-MM-dd_HH-mm-ss')
    if (Test-Path -LiteralPath (Join-Path $profile "DayZServer_x64_$possible.RPT") -PathType Leaf) { $possible }
})
if ($stamps.Count -ne 1) { throw 'Expected one DayZ RPT within five seconds of the production process start.' }
$stamp = $stamps[0]
$pbo = Join-Path $root '@IsuSurvivor\addons\IsuSurvivor.pbo'
$dir = (New-Item -ItemType Directory -Force -Path (Join-Path $project 'build\sgc-soak')).FullName
$name = 'soak-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.jsonl'
$output = Join-Path $dir $name
$writer = [IO.StreamWriter]::new($output, $false, [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true

function Write-Record($Record) {
    $writer.WriteLine(($Record | ConvertTo-Json -Depth 6 -Compress))
}

function Read-LocalGameQuery {
    $client = [Net.Sockets.UdpClient]::new()
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        $client.Client.ReceiveTimeout = 900
        $client.Connect('127.0.0.1', $QueryPort)
        [byte[]]$message = @(255,255,255,255,84) + [Text.Encoding]::ASCII.GetBytes("Source Engine Query"+[char]0)
        $sender = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
        $null = $client.Send($message, $message.Length)
        $reply = $client.Receive([ref]$sender)
        if ($reply.Length -ge 9 -and $reply[4] -eq 65) {
            $message += $reply[5..8]
            $null = $client.Send($message, $message.Length)
            $reply = $client.Receive([ref]$sender)
        }
        if ($reply.Length -lt 20 -or $reply[4] -ne 73) { return $null }
        $offset = 6
        foreach ($field in 1..4) {
            $zero = [Array]::IndexOf($reply, [byte]0, $offset)
            if ($zero -lt 0) { return $null }
            $offset = $zero + 1
        }
        if ($reply.Length -gt ($offset + 2)) {
            return @{ players = [int]$reply[$offset + 2]; latencyMs = [math]::Round($timer.Elapsed.TotalMilliseconds, 2) }
        }
    } catch [Net.Sockets.SocketException] {
        return $null
    } finally {
        $client.Dispose()
    }
}

function Read-OptionalCounters([string]$Class, [string]$Filter) {
    try {
        if ($Filter) { return Get-CimInstance -ClassName $Class -Filter $Filter -OperationTimeoutSec 4 }
        return Get-CimInstance -ClassName $Class -OperationTimeoutSec 4
    } catch { return $null }
}

function Read-SharedLength([string]$Path) {
    try {
        $file = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
        try { return $file.Length } finally { $file.Dispose() }
    } catch { return $null }
}

function Compare-ProcessCounters($Previous, $Current, [double]$Seconds) {
    if (!$Previous -or !$Current.CreationDate -or $Seconds -le 0 -or $Previous.CreationDate -ne $Current.CreationDate) { return $null }
    $fields = [ordered]@{
        readMiBPerSecond = 'ReadTransferCount'
        writeMiBPerSecond = 'WriteTransferCount'
        pageFaultsPerSecond = 'PageFaults'
    }
    $result = [ordered]@{}
    foreach ($name in $fields.Keys) {
        $field = $fields[$name]
        if ($null -eq $Previous.$field -or $null -eq $Current.$field) { continue }
        $change = [decimal]$Current.$field - [decimal]$Previous.$field
        if ($change -lt 0) { continue }
        $scale = if ($field -eq 'PageFaults') { 1 } else { 1MB }
        $result[$name] = [math]::Round([double]$change / $Seconds / $scale, 3)
    }
    if ($result.Count) { return $result }
    return $null
}

function Compare-InterfaceCounters($Previous, $Current, [double]$Seconds) {
    if (!$Previous -or !$Current) { return $null }
    $totals = [ordered]@{
        interfaces = 0; counterResets = 0; bytesPerSecond = 0.0
        packetsReceivedDiscarded = 0; packetsOutboundDiscarded = 0
        packetsReceivedErrors = 0; packetsOutboundErrors = 0
    }
    $fields = @('PacketsReceivedDiscarded','PacketsOutboundDiscarded','PacketsReceivedErrors','PacketsOutboundErrors')
    foreach ($name in $Current.Keys) {
        if (!$Previous.ContainsKey($name)) { continue }
        $last = $Previous[$name]
        $now = $Current[$name]
        $bytes = [double]$now.BytesTotalPersec - [double]$last.BytesTotalPersec
        if ($bytes -lt 0 -or ($fields | Where-Object { $now.$_ -lt $last.$_ })) {
            $totals.counterResets++
            continue
        }
        $totals.interfaces++
        $totals.bytesPerSecond += $bytes / $Seconds
        foreach ($field in $fields) { $totals[$field] += $now.$field - $last.$field }
    }
    if ($totals.interfaces -eq 0 -and $totals.counterResets -eq 0) { return $null }
    $totals.bytesPerSecond = if ($totals.interfaces) { [Math]::Round($totals.bytesPerSecond, 1) } else { $null }
    return $totals
}

$clock = [Diagnostics.Stopwatch]::StartNew()
$previous = $null
$samples = 0
$reason = 'duration'
try {
    Write-Record ([ordered]@{ type = 'start'; pid = $serverId; serverStart = $serverStart.ToString('o')
        scriptLog = "script_$stamp.log"; rpt = "DayZServer_x64_$stamp.RPT"; seconds = $Seconds
        intervalSeconds = $IntervalSeconds; pboSha256 = (Get-FileHash -LiteralPath $pbo).Hash })
    Write-Host "Recording live server PID $serverId to $output"
    while ($true) {
        $current = Get-Process -Id $serverId -ErrorAction SilentlyContinue
        if (!$current -or $current.StartTime -ne $serverStart) { $reason = 'server_changed'; break }
        $at = [DateTimeOffset]::Now
        $elapsed = $clock.Elapsed.TotalSeconds
        $threads = @{}
        foreach ($thread in $current.Threads) {
            try { $threads[$thread.Id] = $thread.TotalProcessorTime.TotalSeconds } catch {}
        }
        $memory = Read-OptionalCounters 'Win32_PerfFormattedData_PerfOS_Memory'
        $committed = $null
        if ($memory) { $committed = [math]::Round($memory.CommittedBytes / 1MB) }
        $disk = Read-OptionalCounters 'Win32_PerfRawData_PerfDisk_PhysicalDisk' "Name='_Total'"
        $logicalCpu = @()
        $interfaceCounters = $null
        $processCounters = $null
        $processCounterTime = $null
        if ($DetailedHost) {
            $processCounters = Read-OptionalCounters 'Win32_Process' "ProcessId=$serverId"
            $processCounterTime = $clock.Elapsed.TotalSeconds
            $rust = @(Get-Process RustClient -ErrorAction SilentlyContinue)
            $logicalCpu = @(Read-OptionalCounters 'Win32_PerfFormattedData_PerfOS_Processor' |
                Where-Object Name -ne '_Total' | ForEach-Object {
                    [ordered]@{ logicalId = $_.Name; busyPercent = [int]$_.PercentProcessorTime }
                })
            $interfaceCounters = @{}
            foreach ($adapter in (Read-OptionalCounters 'Win32_PerfRawData_Tcpip_NetworkInterface')) {
                $interfaceCounters[$adapter.Name] = $adapter
            }
        }
        $query = Read-LocalGameQuery
        $population = $null
        $heartbeat = $null
        try { $population = (Invoke-RestMethod "http://127.0.0.1:$ObserverPort/api/agents" -TimeoutSec 2).population } catch {}
        try {
            $anchor = Get-Item -LiteralPath $anchorPath
            $age = ([DateTime]::UtcNow - $anchor.LastWriteTimeUtc).TotalSeconds
            if ($anchor.LastWriteTimeUtc -ge $serverStart.ToUniversalTime() -and $age -ge 0 -and $age -lt 15) {
                $heartbeat = Get-Content -LiteralPath $anchorPath -Raw | ConvertFrom-Json
            }
        } catch {}
        $rptBytes = Read-SharedLength (Join-Path $profile "DayZServer_x64_$stamp.RPT")
        $errorBytes = Read-SharedLength (Join-Path $profile "error_$stamp.log")
        $cpu = $current.TotalProcessorTime.TotalSeconds
        $cores = $null
        $hot = @()
        $readMs = $null
        $writeMs = $null
        $diskReads = $null
        $diskWrites = $null
        $network = $null
        $serverProcess = $null
        if ($previous) {
            $span = $elapsed - $previous.elapsed
            $cores = [math]::Round(($cpu - $previous.cpu) / $span, 3)
            if ($DetailedHost) {
                $network = Compare-InterfaceCounters $previous.interfaces $interfaceCounters $span
                $serverProcess = Compare-ProcessCounters $previous.process $processCounters ($processCounterTime - $previous.processTime)
            }
            $hot = @(foreach ($threadId in $threads.Keys) {
                if ($previous.threads.ContainsKey($threadId) -and $threads[$threadId] -ge $previous.threads[$threadId]) {
                    [pscustomobject]@{ id = $threadId; cores = [math]::Round(($threads[$threadId] - $previous.threads[$threadId]) / $span, 3) }
                }
            }) | Sort-Object cores -Descending | Select-Object -First 4
            if ($disk -and $previous.disk -and $disk.Frequency_PerfTime -gt 0) {
                $readCount = [double]$disk.AvgDisksecPerRead_Base - [double]$previous.disk.AvgDisksecPerRead_Base
                $writeCount = [double]$disk.AvgDisksecPerWrite_Base - [double]$previous.disk.AvgDisksecPerWrite_Base
                if ($readCount -ge 0) { $diskReads = [math]::Round($readCount / $span, 2) }
                if ($writeCount -ge 0) { $diskWrites = [math]::Round($writeCount / $span, 2) }
                if ($readCount -gt 0) { $readMs = 1000 * ([double]$disk.AvgDisksecPerRead - [double]$previous.disk.AvgDisksecPerRead) / $disk.Frequency_PerfTime / $readCount }
                if ($writeCount -gt 0) { $writeMs = 1000 * ([double]$disk.AvgDisksecPerWrite - [double]$previous.disk.AvgDisksecPerWrite) / $disk.Frequency_PerfTime / $writeCount }
            }
        }
        $sample = [ordered]@{
            type = 'sample'; at = $at.ToString('o'); elapsed = [math]::Round($elapsed, 3); uptime = $heartbeat.uptime
            processAgeSeconds = [math]::Round(($at.UtcDateTime - $serverStart.ToUniversalTime()).TotalSeconds, 3)
            privateMiB = [math]::Round($current.PrivateMemorySize64 / 1MB); workingMiB = [math]::Round($current.WorkingSet64 / 1MB)
            serverCores = $cores; threadCount = $threads.Count; busyThreads = @($hot); availableMiB = $memory.AvailableMBytes
            committedMiB = $committed
            pageReadsPerSecond = $memory.PageReadsPersec; pagesInPerSecond = $memory.PagesInputPersec
            diskReadsPerSecond = $diskReads; diskWritesPerSecond = $diskWrites; avgDiskReadMs = $readMs; avgDiskWriteMs = $writeMs
            diskQueue = $disk.CurrentDiskQueueLength; rptBytes = $rptBytes; errorBytes = $errorBytes
            live = $population.active; clans = $population.clans; expeditions = $population.expeditions
            players = $query.players; loopbackQueryMs = $query.latencyMs
            localClient = [bool](Get-Process DayZ_x64 -ErrorAction SilentlyContinue)
            diagnostic = [bool](Get-Process DayZDiag_x64,DayZServer_x64 -ErrorAction SilentlyContinue | Where-Object Id -ne $serverId)
            collectorMs = [math]::Round(($clock.Elapsed.TotalSeconds - $elapsed) * 1000)
        }
        if ($DetailedHost) {
            $sample.hostCpu = $logicalCpu
            $sample.hostNetwork = $network
            $sample.serverProcess = $serverProcess
            $sample.rustClient = $rust.Count -gt 0
            if ($rust.Count) {
                $sample.rustPrivateMiB = [math]::Round(($rust | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB)
                $sample.rustWorkingMiB = [math]::Round(($rust | Measure-Object WorkingSet64 -Sum).Sum / 1MB)
            }
        }
        Write-Record $sample
        $previous = @{ elapsed = $elapsed; cpu = $cpu; threads = $threads; disk = $disk; interfaces = $interfaceCounters
            process = $processCounters; processTime = $processCounterTime }
        $samples++
        if ($elapsed -ge $Seconds) { break }
        Start-Sleep -Milliseconds ([math]::Max(0, [math]::Round(1000 * ([math]::Min($Seconds, $samples * $IntervalSeconds) - $clock.Elapsed.TotalSeconds))))
    }
} catch {
    $reason = 'collector_error'
    throw
} finally {
    try {
        Write-Record ([ordered]@{ type = 'end'; at = [DateTimeOffset]::Now.ToString('o'); reason = $reason; samples = $samples; elapsed = [math]::Round($clock.Elapsed.TotalSeconds, 3) })
    } finally { $writer.Dispose() }
}

[pscustomobject]@{ Path = $output; Samples = $samples; Reason = $reason }
