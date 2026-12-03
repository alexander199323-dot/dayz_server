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

$parseErrors = $null
$controllerAst = [Management.Automation.Language.Parser]::ParseFile($controller, [ref]$null, [ref]$parseErrors)
if ($parseErrors) { throw 'Production controller did not parse.' }
$summaryFunction = $controllerAst.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-BridgeLifecycleSummary'
}, $false)
if (!$summaryFunction) { throw 'Snapshot lifecycle summary is missing.' }
. ([scriptblock]::Create($summaryFunction.Extent.Text))
$bridgeStateFunction = $controllerAst.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-BridgeState'
}, $false)
if (!$bridgeStateFunction) { throw 'Bridge snapshot reader is missing.' }
& {
    param($definition)
    . ([scriptblock]::Create($definition))
    $profileRoot = 'fixture'
    $script:bridgeReadCount = 0
    $script:bridgeReadMode = 'Transient'
    $script:bridgeWriteTime = [datetime]::UtcNow
    $script:validBridgeSnapshot = '{"npc":{"name":"Fixture","alive":true,"spawned":true,"health":100,"sgc_lod_tier":1,"sgc_lod_virtual_candidate":false},"seq":7,"uptime":20,"command":{"action":"move_to","status":"done"}}'
    function Test-Path { param($LiteralPath, $PathType) return $true }
    function Get-Item { param($LiteralPath) return [pscustomobject]@{ Length = 128; LastWriteTimeUtc = $script:bridgeWriteTime } }
    function Get-Content {
        param($LiteralPath, [switch]$Raw, $Encoding)
        $script:bridgeReadCount++
        if ($script:bridgeReadMode -eq 'Persistent' -or $script:bridgeReadCount -eq 1) { return '{' }
        return $script:validBridgeSnapshot
    }
    function Start-Sleep { param($Milliseconds) }
    $recovered = Get-BridgeState 'fixture'
    if ($recovered.Name -ne 'Fixture' -or $script:bridgeReadCount -ne 2) {
        throw 'A transient partial bridge write was not retried successfully.'
    }
    $script:bridgeReadCount = 0
    $script:bridgeReadMode = 'Persistent'
    $failure = $null
    try {
        $null = Get-BridgeState 'fixture'
    } catch {
        $failure = $_.Exception.Message
    }
    if ($script:bridgeReadCount -ne 3 -or $failure -notmatch 'Incomplete bridge snapshot for fixture after 3 reads') {
        throw 'A persistent partial bridge write did not fail explicitly after bounded retries.'
    }
} $bridgeStateFunction.Extent.Text
$boot = [datetime]::new(2026, 11, 29, 16, 0, 0, [DateTimeKind]::Utc)
$snapshots = @(
    [pscustomobject]@{ WrittenUtc=$boot.AddSeconds(-1); AgeSeconds=12; Alive=$false; Spawned=$true },
    [pscustomobject]@{ WrittenUtc=$boot.AddSeconds(1); AgeSeconds=10; Alive=$true; Spawned=$true; LodTier=2
        VirtualCandidate=$true; Action='move_to'; ActionStatus='running' },
    [pscustomobject]@{ WrittenUtc=$boot.AddSeconds(2); AgeSeconds=9; Alive=$false; Spawned=$false },
    [pscustomobject]@{ WrittenUtc=$boot.AddSeconds(4); AgeSeconds=7; Alive=$false; Spawned=$true },
    [pscustomobject]@{ WrittenUtc=$boot; AgeSeconds=15; Alive=$true; Spawned=$true; LodTier=1 }
)
$summary = Get-BridgeLifecycleSummary $snapshots $boot
if ($summary.Current.Snapshots -ne 3 -or $summary.Current.PhysicalAlive -ne 1 -or
    $summary.Current.Unspawned -ne 1 -or $summary.Current.SpawnedReportingDead -ne 1 -or
    $summary.Current.Full -ne 0 -or $summary.Current.Reduced -ne 1 -or
    $summary.Current.VirtualCandidates -ne 1 -or $summary.Current.LastCommandStatuses.running -ne 1 -or
    $summary.Historical.Snapshots -ne 2 -or $summary.Historical.BeforeServerStart -ne 1) {
    throw 'Snapshot lifecycle summary mixed old, unspawned or current actor states.'
}
$offline = Get-BridgeLifecycleSummary $snapshots $null
if ($offline.Current.Snapshots -ne 0 -or $offline.Historical.Snapshots -ne $snapshots.Count) {
    throw 'Snapshots should stay historical when the native server epoch is unknown.'
}

$inferenceFunction = $controllerAst.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Ensure-Inference'
}, $false)
& {
    param($definition)
    . ([scriptblock]::Create($definition))
    function Get-ModelStatus { [pscustomobject]@{ Healthy = $true } }
    function Get-PrimaryModelStatus { [pscustomobject]@{ Required = $false; Healthy = $false; Listener = $false } }
    $primaryLauncher = { throw 'Local mode tried to start the optional primary.' }
    $AuthorizeInferenceStartup = $true
    $routes = [pscustomobject]@{ Mode = 'local'; Fallback = [pscustomobject]@{ Endpoint = 'http://127.0.0.1:8080' } }
    $status = Ensure-Inference $routes
    if ($status.Mode -ne 'local' -or !$status.Fallback.Healthy -or $status.Primary.Required) {
        throw 'Local mode could not proceed with only the required healthy model.'
    }
} $inferenceFunction.Extent.Text

$json = & $controller -CheckOnly -ProjectRoot $project
$result = ($json -join "`n") | ConvertFrom-Json
if ($result.Mode -ne 'check-only' -or !$result.NoProductionActionTaken) {
    throw 'CheckOnly did not return its explicit no-action result.'
}
if ($result.Production.PlayerQuery -notmatch '^skipped;') {
    throw 'CheckOnly unexpectedly requires a successful production player query.'
}
if ($null -eq $result.SnapshotInventory.Current -or $null -eq $result.SnapshotInventory.Historical -or
    $result.SnapshotInventory.Current.Snapshots + $result.SnapshotInventory.Historical.Snapshots -ne $result.SnapshotInventory.Present) {
    throw 'CheckOnly did not partition all saved roster snapshots.'
}
if ($result.Inference.Mode -ne 'local' -or $result.Inference.Primary.Required -or
    $result.Inference.Primary.Listener -or $result.Inference.Primary.ProcessCount -ne 0 -or
    !$result.Inference.Fallback.Healthy -or $result.Inference.Fallback.Model -ne 'sgc-local' -or
    $result.Inference.Fallback.ProcessCount -ne 1) {
    throw 'CheckOnly did not match the reviewed local Qwen route.'
}
if ($result.Planner.Count -gt 1 -or @($result.Planner | Where-Object {
    !$_.Target30 -or !$_.Apply -or !$_.AbsoluteScriptPath -or $_.ConfirmationRequired
}).Count) {
    throw 'CheckOnly did not recognize the pinned target-30 planner process.'
}
if ($result.Installation.InstalledPboSHA256 -ne $beforePbo -or !$result.Installation.PlannerManifestSHA256) {
    throw 'CheckOnly did not report the verified installed release and planner manifest.'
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
    SnapshotLifecyclePartitionVerified = $true
    LocalInferenceStartupPolicyVerified = $true
    ExistingProcessConflictsReported = @($result.Production.ProcessConflicts).Count
    InstalledPboUnchanged = $true
} | ConvertTo-Json -Compress
