param(
    [string]$ProjectRoot
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
if (![string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
}
$serverRoot = Split-Path -Parent $project
$controller = Join-Path $PSScriptRoot 'start_sgc_production.ps1'
$manager = Join-Path $serverRoot 'ServerManager.ps1'
$startBat = Join-Path $serverRoot 'StartDayZ.bat'
$serverConfig = Join-Path $serverRoot 'serverDZ.cfg'
$pbo = Join-Path $serverRoot '@IsuSurvivor\addons\IsuSurvivor.pbo'
$beforePbo = (Get-FileHash -LiteralPath $pbo -Algorithm SHA256).Hash
$beforeManager = (Get-FileHash -LiteralPath $manager -Algorithm SHA256).Hash
$beforeStartBat = (Get-FileHash -LiteralPath $startBat -Algorithm SHA256).Hash
$beforeConfig = (Get-FileHash -LiteralPath $serverConfig -Algorithm SHA256).Hash
$beforeServers = @(Get-Process -Name DayZServer_x64 -ErrorAction SilentlyContinue).Count

$json = & $controller -CheckOnly -ProjectRoot $project
$result = ($json -join "`n") | ConvertFrom-Json
if ($result.Mode -ne 'check-only' -or !$result.NoProductionActionTaken) {
    throw 'CheckOnly did not return its explicit no-action result.'
}
if ($result.Production.PlayerQuery -notmatch '^skipped;') {
    throw 'CheckOnly unexpectedly requires a successful production player query.'
}
if (!$result.Inference.Primary.Healthy -or $result.Inference.Primary.Model -ne 'sgc-qwen3-8b' -or
    $result.Inference.Primary.ProcessCount -ne 1 -or
    !$result.Inference.Fallback.Healthy -or $result.Inference.Fallback.Model -ne 'sgc-local' -or
    $result.Inference.Fallback.ProcessCount -ne 1) {
    throw 'CheckOnly did not uniquely match both healthy Qwen routes to their configured model processes.'
}
if ((Get-FileHash -LiteralPath $pbo -Algorithm SHA256).Hash -ne $beforePbo -or
    (Get-FileHash -LiteralPath $manager -Algorithm SHA256).Hash -ne $beforeManager -or
    (Get-FileHash -LiteralPath $startBat -Algorithm SHA256).Hash -ne $beforeStartBat -or
    (Get-FileHash -LiteralPath $serverConfig -Algorithm SHA256).Hash -ne $beforeConfig) {
    throw 'CheckOnly changed a production package or launcher artifact.'
}
if (@(Get-Process -Name DayZServer_x64 -ErrorAction SilentlyContinue).Count -ne $beforeServers) {
    throw 'CheckOnly changed the production server process count.'
}

$mutex = [System.Threading.Mutex]::new($false, 'Local\SGCProductionStartup')
$mutexHeld = $false
$stdout = [IO.Path]::GetTempFileName()
$stderr = [IO.Path]::GetTempFileName()
try {
    $mutexHeld = $mutex.WaitOne(0)
    if (!$mutexHeld) {
        throw 'Unable to acquire the startup-controller mutex for its concurrency test.'
    }
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $controller + '" -CheckOnly -ProjectRoot "' + $project + '"'
    $child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -Wait
    $childError = Get-Content -LiteralPath $stderr -Raw
    if ($child.ExitCode -eq 0 -or $childError -notmatch 'Another SGC production startup/recovery controller is active') {
        throw 'A concurrent controller invocation was not rejected by the runtime mutex.'
    }
} finally {
    if ($mutexHeld) {
        $mutex.ReleaseMutex()
    }
    $mutex.Dispose()
    Remove-Item -LiteralPath $stdout,$stderr -ErrorAction SilentlyContinue
}

[pscustomobject]@{
    Passed = $true
    ProductionQuerySkipped = $true
    ProductionActionTaken = $false
    ConcurrentControllerRejected = $true
    ExistingProcessConflictsReported = @($result.Production.ProcessConflicts).Count
    InstalledPboUnchanged = $true
} | ConvertTo-Json -Compress
