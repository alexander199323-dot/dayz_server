param(
    [switch]$Check,
    [ValidateRange(1, 2)]
    [int]$Slots = 2,
    [switch]$AllowWithDayZClient
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$bench = Join-Path $project 'build/sgc-llm-benchmark'
$executable = Join-Path $bench 'vulkan-b12681/llama-server.exe'
$weights = Join-Path $bench 'models/Qwen3-8B-Q4_K_M.gguf'
$expectedHash = 'd98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785'
$settings = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $project 'arena/sgc-reasoning.json') | ConvertFrom-Json
$address = [Uri]$settings.primary.url
$model = 'sgc-qwen3-8b'
if ($address.Scheme -ne 'http' -or $address.Host -ne '127.0.0.1' -or $settings.primary.model -ne $model) {
    throw 'This launcher requires the loopback Qwen 3 8B configuration.'
}

$gpu = Get-CimInstance Win32_VideoController -Filter "Name LIKE '%Radeon RX 9070 XT%'"
$dedicatedUsage = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory |
    Measure-Object -Property DedicatedUsage -Maximum
$freeVramMiB = if ($gpu -and $dedicatedUsage.Count) {
    [math]::Max(0, 16384 - [math]::Ceiling($dedicatedUsage.Maximum / 1MB))
}
$freeHostMiB = [math]::Floor((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1024)
$gaming = [bool](Get-Process -Name DayZ_x64 -ErrorAction SilentlyContinue)
$existing = [bool](Get-NetTCPConnection -State Listen -LocalPort $address.Port -ErrorAction SilentlyContinue)
$blockers = @()
if (!(Test-Path -LiteralPath $executable -PathType Leaf)) { $blockers += 'Pinned Vulkan executable unavailable.' }
if (!(Test-Path -LiteralPath $weights -PathType Leaf)) { $blockers += 'Pinned 8B model file unavailable.' }
if ($existing) { $blockers += 'The configured inference port is already listening.' }
if ($freeHostMiB -lt 4096) { $blockers += 'GPU model startup requires at least 4096 MiB of free system RAM.' }
if ($null -eq $freeVramMiB -or $freeVramMiB -lt 6656) { $blockers += 'GPU model startup requires at least 6656 MiB of measurable free VRAM.' }
if ($gaming -and (!$AllowWithDayZClient -or $Slots -ne 1)) {
    $blockers += 'A running DayZ client requires the opt-in single-slot GPU configuration.'
}
if ($settings.primary.concurrency -gt $Slots) { $blockers += 'Primary router concurrency exceeds the requested GPU slots.' }
if ($Check) {
    [pscustomobject]@{
        Model = $model
        GamingClientRunning = $gaming
        FreeHostMiB = $freeHostMiB
        EstimatedFreeVramMiB = $freeVramMiB
        Slots = $Slots
        ReadyToLaunch = $blockers.Count -eq 0
        Blockers = $blockers
    } | ConvertTo-Json -Compress
    return
}
if ($blockers.Count) { throw ($blockers -join ' ') }
if ((Get-FileHash -LiteralPath $weights -Algorithm SHA256).Hash -ne $expectedHash) {
    throw 'The 8B model does not match the pinned Qwen checksum.'
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logs = Join-Path $bench "production-qwen3-8b-$stamp"
$arguments = '-m "' + $weights + '" --alias ' + $model + ' --host 127.0.0.1 --port ' + $address.Port +
    " -c 4096 -np $Slots -t 4 -ngl 99 --fit off --reasoning off --metrics --no-webui --prio -1 --load-mode none"
$launch = @{
    FilePath = $executable
    ArgumentList = $arguments
    WorkingDirectory = Split-Path $executable
    WindowStyle = 'Hidden'
    RedirectStandardOutput = "$logs.out.log"
    RedirectStandardError = "$logs.err.log"
    PassThru = $true
}
$process = Start-Process @launch
try {
    foreach ($attempt in 1..35) {
        if ($process.HasExited) { throw "The GPU service exited during startup. See $logs.err.log." }
        if ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt 2097152) {
            throw 'Stopped GPU model startup to preserve host memory.'
        }
        $models = $null
        try {
            $health = Invoke-RestMethod ($address.AbsoluteUri + 'health') -TimeoutSec 1
            if ($health.status -eq 'ok') { $models = Invoke-RestMethod ($address.AbsoluteUri + 'v1/models') -TimeoutSec 1 }
        } catch {
            # A loading process can still return a connection error or a 503.
        }
        if ($models.data.id -contains $model) {
            $listener = Get-NetTCPConnection -State Listen -LocalPort $address.Port -OwningProcess $process.Id -ErrorAction SilentlyContinue
            if ($listener.LocalAddress -contains '127.0.0.1') {
                [pscustomobject]@{ ProcessId = $process.Id; Model = $model; Endpoint = $address.AbsoluteUri; Slots = $Slots; Log = "$logs.err.log" }
                return
            }
        }
        Start-Sleep -Milliseconds 500
    }
    throw "The GPU service did not report its expected model. See $logs.err.log."
} catch {
    if (!$process.HasExited) { Stop-Process -InputObject $process -ErrorAction SilentlyContinue }
    throw
}
