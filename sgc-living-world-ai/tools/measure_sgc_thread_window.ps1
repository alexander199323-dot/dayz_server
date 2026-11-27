param(
    [ValidateRange(10, 120)][int]$Seconds = 45,
    [ValidateRange(50, 1000)][int]$IntervalMilliseconds = 100
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$serverExe = Join-Path (Split-Path $project -Parent) 'DayZServer_x64.exe'
$servers = @(Get-Process DayZServer_x64 -ErrorAction SilentlyContinue | Where-Object Path -eq $serverExe)
if ($servers.Count -ne 1) { throw 'Expected one production DayZ server.' }
$server = $servers[0]
$serverId = $server.Id
$serverStart = $server.StartTime

$directory = (New-Item -ItemType Directory -Force -Path (Join-Path $project 'build\sgc-soak')).FullName
$suffix = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6)
$path = Join-Path $directory "threads-$suffix.jsonl"
$output = [IO.StreamWriter]::new($path, $false, [Text.UTF8Encoding]::new($false))
$watch = [Diagnostics.Stopwatch]::StartNew()

function Write-Record($Record) {
    $output.WriteLine(($Record | ConvertTo-Json -Depth 5 -Compress))
}

$samples = 0
$reason = 'duration'
try {
    Write-Record ([ordered]@{ type='start'; pid=$serverId; serverStart=$serverStart.ToString('o')
        seconds=$Seconds; intervalMs=$IntervalMilliseconds; at=[DateTimeOffset]::Now.ToString('o') })
    while ($true) {
        $server.Refresh()
        if ($server.HasExited) { $reason = 'server_changed'; break }
        $elapsed = $watch.Elapsed.TotalMilliseconds
        $at = [DateTimeOffset]::Now
        $threads = @(foreach ($thread in $server.Threads) {
            try {
                $state = $thread.ThreadState
                $wait = $null
                if ($state -eq [Diagnostics.ThreadState]::Wait) { $wait = [string]$thread.WaitReason }
                [ordered]@{ id=$thread.Id; state=[string]$state; wait=$wait; cpuMs=$thread.TotalProcessorTime.TotalMilliseconds }
            } catch {}
        })
        Write-Record ([ordered]@{ type='sample'; at=$at.ToString('o'); elapsedMs=[Math]::Round($elapsed, 2)
            privateMiB=[Math]::Round($server.PrivateMemorySize64 / 1MB, 1); threads=$threads })
        $samples++
        if ($elapsed -ge $Seconds * 1000) { break }
        $next = [Math]::Min($Seconds * 1000, $samples * $IntervalMilliseconds)
        $sleep = [Math]::Round($next - $watch.Elapsed.TotalMilliseconds)
        if ($sleep -gt 0) { Start-Sleep -Milliseconds $sleep }
    }
} catch {
    $reason = 'collector_error'
    throw
} finally {
    try {
        Write-Record ([ordered]@{ type='end'; samples=$samples; reason=$reason; elapsedMs=[Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
    } finally { $output.Dispose() }
}

[pscustomobject]@{ Path=$path; Samples=$samples; Reason=$reason }
