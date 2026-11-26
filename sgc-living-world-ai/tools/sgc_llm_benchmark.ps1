param(
    [Parameter(Mandatory)]
    [ValidateSet('05b', '3b', '7b', 'qwen3-8b', 'qwen3-14b')]
    [string]$Model,
    [switch]$Cpu,
    [ValidateSet('plain', 'json', 'schema')]
    [string]$Format = 'schema',
    [ValidateSet('minimal', 'observed')]
    [string]$Context = 'observed',
    [ValidateSet('standard', 'explicit')]
    [string]$Prompt = 'standard',
    [ValidateRange(1, 10)]
    [int]$Repetitions = 3,
    [ValidateRange(1, 4)]
    [int]$Concurrency = 1,
    [ValidateRange(8091, 8999)]
    [int]$Port = 8091,
    [ValidateSet('auto', 'none', 'dio')]
    [string]$LoadMode = 'auto'
)

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$bench = Join-Path $project 'build/sgc-llm-benchmark'
$models = @{
    '05b' = 'models/qwen2.5-0.5b-instruct-q4_k_m.gguf'
    '3b' = 'build/sgc-llm-benchmark/models/qwen2.5-3b-instruct-q4_k_m.gguf'
    '7b' = 'build/sgc-llm-benchmark/models/qwen2.5-7b-instruct-q4_k_m-00001-of-00002.gguf'
    'qwen3-8b' = 'build/sgc-llm-benchmark/models/Qwen3-8B-Q4_K_M.gguf'
    'qwen3-14b' = 'build/sgc-llm-benchmark/models/Qwen3-14B-Q4_K_M.gguf'
}
$weights = (Resolve-Path -LiteralPath (Join-Path $project $models[$Model])).Path
if ($Cpu) {
    $device = 'cpu'
    $layers = 0
    $executable = (Resolve-Path (Join-Path $PSScriptRoot 'llama-bin/sgc/llama-server.exe')).Path
} else {
    $device = 'vulkan'
    $layers = 999
    $bundle = Join-Path $bench 'vulkan-b12681'
    $executable = (Get-ChildItem -LiteralPath $bundle -Recurse -Filter 'llama-server.exe' | Select-Object -First 1).FullName
    if (Get-Process -Name DayZ_x64 -ErrorAction SilentlyContinue) {
        throw 'The Vulkan benchmark shares the GPU with the running DayZ client.'
    }
}
if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) {
    throw "Benchmark port $Port is already in use."
}

$tag = "$Model-$device"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$run = Join-Path $bench "$tag-$Format-$Context-$Prompt-$Concurrency-$LoadMode-$stamp"
$serverArguments = '-m "' + $weights + '" --alias sgc-bench-' + $tag +
    " --host 127.0.0.1 --port $Port -c 4096 -np 2 -t 4 -ngl $layers --fit off --reasoning off --metrics --no-webui --prio -1 --load-mode $LoadMode"
$launch = @{
    FilePath = $executable
    ArgumentList = $serverArguments
    WorkingDirectory = (Split-Path $executable)
    WindowStyle = 'Hidden'
    RedirectStandardOutput = "$run.server.out.log"
    RedirectStandardError = "$run.server.err.log"
    PassThru = $true
}
$server = Start-Process @launch
$client = $null
try {
    $ready = $false
    foreach ($attempt in 1..60) {
        if ($server.HasExited) { throw "Benchmark server exited. See $run.server.err.log." }
        if ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt 1310720) {
            throw 'Stopped benchmark startup to preserve host memory.'
        }
        try {
            $health = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 1
            if ($health.status -eq 'ok') {
                $ready = $true
                break
            }
        } catch {
            # The process is still loading the model.
        }
        Start-Sleep -Milliseconds 500
    }
    if (!$ready) { throw 'The isolated inference service did not become ready.' }

    $elapsed = [Diagnostics.Stopwatch]::StartNew()
    $initialCpu = (Get-Process -Id $server.Id).TotalProcessorTime.TotalSeconds
    $ram = [long]0
    $vram = [double]0
    $gpu = $null
    $queued = $null
    $active = $null
    $harness = Join-Path $PSScriptRoot 'sgc_llm_benchmark.mjs'
    $clientArguments = '"' + $harness + '"' +
        " --port=$Port --format=$Format --context=$Context --prompt=$Prompt --repetitions=$Repetitions --concurrency=$Concurrency --output=" + '"' + "$run.json" + '"'
    $launch.FilePath = (Get-Command node).Source
    $launch.ArgumentList = $clientArguments
    $launch.WorkingDirectory = $project
    $launch.RedirectStandardOutput = "$run.out.log"
    $launch.RedirectStandardError = "$run.err.log"
    $client = Start-Process @launch
    $null = $client.Handle
    while (!$client.HasExited) {
        $ram = [math]::Max($ram, (Get-Process -Id $server.Id).WorkingSet64)
        if ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt 1310720) {
            throw 'Stopped the benchmark to preserve host memory.'
        }
        if (!$Cpu) {
            $query = "Name LIKE 'pid_$($server.Id)_%'"
            $memory = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -Filter $query -ErrorAction SilentlyContinue
            $engine = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Filter $query -ErrorAction SilentlyContinue
            if ($memory) { $vram = [math]::Max($vram, ($memory | Measure-Object DedicatedUsage -Sum).Sum) }
            $validEngine = @($engine | Where-Object { $_.UtilizationPercentage -ge 0 -and $_.UtilizationPercentage -le 100 })
            if ($validEngine.Count) {
                $gpu = [math]::Max([double]$gpu, ($validEngine | Measure-Object UtilizationPercentage -Maximum).Maximum)
            }
        }
        try {
            $metrics = (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/metrics" -TimeoutSec 1).Content
            $deferred = [regex]::Match($metrics, '(?m)^llamacpp:requests_deferred\s+(\d+)')
            $processing = [regex]::Match($metrics, '(?m)^llamacpp:requests_processing\s+(\d+)')
            if ($deferred.Success) { $queued = [math]::Max([int]$queued, [int]$deferred.Groups[1].Value) }
            if ($processing.Success) { $active = [math]::Max([int]$active, [int]$processing.Groups[1].Value) }
        } catch {
            # Leave unavailable measurements empty.
        }
        Start-Sleep -Milliseconds 500
    }
    $client.WaitForExit()
    if (($null -ne $client.ExitCode -and $client.ExitCode -ne 0) -or !(Test-Path -LiteralPath "$run.json")) {
        throw "Benchmark client failed. See $run.err.log."
    }
    $cpuSeconds = (Get-Process -Id $server.Id).TotalProcessorTime.TotalSeconds - $initialCpu
    $sample = [pscustomobject]@{
        CpuCores = [math]::Round($cpuSeconds / $elapsed.Elapsed.TotalSeconds, 2)
        PeakProcessRamMiB = [math]::Round($ram / 1MB)
        PeakDedicatedGpuMiB = [math]::Round($vram / 1MB)
        PeakGpuEnginePercent = $gpu
        SampledPeakQueue = $queued
        SampledPeakConcurrent = $active
    }
    $sample | ConvertTo-Json -Compress | Set-Content -LiteralPath "$run.hardware.json"
    Get-Content -LiteralPath "$run.out.log"
    $sample | ConvertTo-Json -Compress
} finally {
    if ($client -and !$client.HasExited) { Stop-Process -Id $client.Id }
    if (!$server.HasExited) {
        Stop-Process -Id $server.Id
        [void]$server.WaitForExit(10000)
    }
}
