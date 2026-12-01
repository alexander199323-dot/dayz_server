param(
    [ValidateRange(10, 900)][int]$Seconds = 180,
    [string]$CsvPath,
    [string]$PresentMonPath = (Join-Path $PSScriptRoot '..\build\sgc-presentmon\PresentMon-2.6.0-x64.exe')
)

$ErrorActionPreference = 'Stop'
$clientId = $null
$startedUtc = $null
$endedUtc = $null
if (!$CsvPath) {
    $clients = @(Get-Process -Name DayZ_x64 -ErrorAction SilentlyContinue)
    if ($clients.Count -ne 1) { throw 'Start the DayZ client before recording a gameplay trace.' }
    $clientId = $clients[0].Id
    $binary = (Resolve-Path -LiteralPath $PresentMonPath).Path
    $hash = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash
    if ($hash -cne 'B2A706BC6AD475749E3B7E3409263AA1E6906D45BDCF993F6DBC0F660188F1AF') {
        throw 'Use the reviewed PresentMon 2.6.0 x64 package.'
    }
    $session = 'sgc-client-' + [Guid]::NewGuid().ToString('N')
    $dir = (New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot "..\build\$session")).FullName
    $CsvPath = Join-Path $dir 'frames.csv'
    $flags = '--process_id {0} --timed {1} --terminate_after_timed --session_name {2} --no_console_stats --no_track_input --v2_metrics --qpc_time --output_file "{3}"' -f $clientId, $Seconds, $session, $CsvPath
    if (!('Sgc.Diagnostics.CaptureClock' -as [type])) {
        Add-Type -Namespace Sgc.Diagnostics -Name CaptureClock -MemberDefinition @'
        [System.Runtime.InteropServices.DllImport("kernel32.dll")]
        public static extern void GetSystemTimePreciseAsFileTime(out long fileTime);
'@
    }
    $frequency = [Diagnostics.Stopwatch]::Frequency
    $unixEpochFileTime = ([DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)).ToFileTimeUtc()
    function Get-CaptureClockSample {
        $fileTime = [long]0
        $before = [Diagnostics.Stopwatch]::GetTimestamp()
        [Sgc.Diagnostics.CaptureClock]::GetSystemTimePreciseAsFileTime([ref]$fileTime)
        $after = [Diagnostics.Stopwatch]::GetTimestamp()
        [ordered]@{
            counter = $before + [long][Math]::Floor(($after - $before) / 2.0)
            epochMs = ($fileTime - $unixEpochFileTime) / 10000.0
            spanMs = ($after - $before) * 1000.0 / $frequency
            utc = [DateTime]::FromFileTimeUtc($fileTime).ToString('o')
        }
    }
    # Warm up the interop call before sampling the clock.
    $null = Get-CaptureClockSample
    $clockStart = Get-CaptureClockSample
    $startedUtc = $clockStart.utc
    $capture = Start-Process -FilePath $binary -ArgumentList $flags -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $dir 'presentmon.stdout.log') `
        -RedirectStandardError (Join-Path $dir 'presentmon.stderr.log')
    # Keep the native handle open so Windows PowerShell can read the exit code after the process ends.
    $null = $capture.Handle
    if (!$capture.WaitForExit(($Seconds + 15) * 1000)) {
        $capture.Kill()
        throw 'PresentMon exceeded the timed capture window.'
    }
    $clockEnd = Get-CaptureClockSample
    $endedUtc = $clockEnd.utc
    if ($capture.ExitCode -ne 0) {
        throw "PresentMon exited with code $($capture.ExitCode). Check the capture logs under $dir."
    }
    if (!(Test-Path -LiteralPath $CsvPath -PathType Leaf)) {
        throw "PresentMon recorded no DayZ frames. Check the capture logs under $dir."
    }
    $clock = [ordered]@{ schemaVersion = 1; clientPid = $clientId; frequency = $frequency; start = $clockStart; end = $clockEnd }
    $clockTmp = $CsvPath + '.clock.tmp'
    [IO.File]::WriteAllText($clockTmp, ($clock | ConvertTo-Json -Compress -Depth 4), [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($clockTmp, ($CsvPath + '.clock.json'))
}

$parameters = @((Resolve-Path -LiteralPath $CsvPath).Path)
if ($clientId) { $parameters += $clientId }
$output = & node (Join-Path $PSScriptRoot 'sgc_client_frame_report.mjs') @parameters
if ($LASTEXITCODE -ne 0) { throw 'DayZ frame analysis failed.' }
$summary = $output | ConvertFrom-Json
$summary | Add-Member -NotePropertyMembers @{ captureStartedUtc = $startedUtc; captureEndedUtc = $endedUtc } -PassThru
