param(
    [string]$StageManifest = (Join-Path $PSScriptRoot '../build/sgc-perf-release-261127/candidate.json'),
    [ValidateRange(133,199)][int]$Instance = 133,
    [string[]]$AdditionalGameProcess = @('RustClient'),
    [switch]$Run
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$serverRoot = (Resolve-Path (Join-Path $project '..')).Path
$build = Join-Path $project 'build'
$terrain = (Resolve-Path (Join-Path $build 'sgc-native-test-terrain-261127/@SgcTestTerrain')).Path
$diagPath = (Resolve-Path (Join-Path $serverRoot '../DayZ/DayZDiag_x64.exe')).Path
$guard = (Resolve-Path (Join-Path $build 'sgc-lod-261127/diagnostic-budget.ps1')).Path
$query = (Resolve-Path (Join-Path $build 'sgc-performance-261126/query-players.mjs')).Path
$spec = Get-Content -LiteralPath $StageManifest -Raw | ConvertFrom-Json
$candidate = (Get-Item -LiteralPath $spec.Path).FullName
$resolvedBuild = (Resolve-Path -LiteralPath $build).Path
if (!$candidate.StartsWith($resolvedBuild + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
    (Get-FileHash -LiteralPath $candidate).Hash -ne $spec.SHA256 -or
    (Split-Path $candidate -Leaf) -ne 'IsuSurvivor.pbo') {
    throw 'Expected a hash-verified IsuSurvivor package staged under build.'
}
$serverMod = Split-Path (Split-Path $candidate -Parent) -Parent
$dependencies = foreach ($folder in '@CF','@Dabs Framework','@DayZ-Expansion-Bundle','@DayZ-Expansion-Licensed') {
    (Resolve-Path -LiteralPath (Join-Path $serverRoot $folder)).Path
}
$mods = (@($dependencies) + @($terrain)) -join ';'
$live = @(Get-Process DayZServer_x64 | Where-Object Path -eq (Join-Path $serverRoot 'DayZServer_x64.exe'))
if ($live.Count -ne 1) { throw 'Expected one running production DayZ server.' }
$livePid = $live[0].Id
$lastSafetyCheck = [DateTime]::MinValue
$gameProcesses = @('DayZ_x64') + @($AdditionalGameProcess | Where-Object { $_ })

function Assert-NoGameClient {
    $running = Get-Process -Name $gameProcesses -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($running) { throw "A gameplay client is running: $($running.ProcessName)." }
}

function Assert-Host([int]$MinimumMiB) {
    Assert-NoGameClient
    if (!(Get-Process -Id $livePid -ErrorAction SilentlyContinue)) { throw 'The production DayZ process changed.' }
    $players = & node $query
    if ($LASTEXITCODE -or [string]$players -ne '0') { throw 'Production is occupied or its game query is unavailable.' }
    $available = [int](Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory).AvailableMBytes
    if ($available -lt $MinimumMiB) { throw "Host headroom is $available MiB. The isolated fixture requires $MinimumMiB MiB." }
    return $available
}

$available = Assert-Host 4950
$cap = [Math]::Min(2500, $available - 2700)
if (Get-Process DayZDiag_x64 -ErrorAction SilentlyContinue) { throw 'Another DayZ diagnostic is active.' }
if (Get-NetUDPEndpoint -LocalPort 27372,27375 -ErrorAction SilentlyContinue) { throw 'The isolated ports are already in use.' }
if (!$Run) {
    [pscustomobject]@{ready=$true;productionPid=$livePid;headroomMiB=$available;capMiB=$cap;stagedPackage=$spec.SHA256}
    return
}

$at = [DateTimeOffset]::Now
$tag = 'lod-lifecycle-' + $at.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,6)
$root = (New-Item -ItemType Directory -Path (Join-Path $build $tag)).FullName
$profile = (New-Item -ItemType Directory -Path (Join-Path $root 'profiles')).FullName
$storage = (New-Item -ItemType Directory -Path (Join-Path $root 'storage')).FullName
$bridge = (New-Item -ItemType Directory -Path (Join-Path $profile 'IsuSurvivor')).FullName
$mission = (New-Item -ItemType Directory -Force -Path (Join-Path $root 'mpmissions/sgcLifecycle.utes')).FullName
$loadouts = (New-Item -ItemType Directory -Force -Path (Join-Path $profile 'ExpansionMod/Loadouts')).FullName
$native = Join-Path $mission "storage_$Instance/expansion/ai/SGC_sgcworld01"
$config = Join-Path $root 'serverDZ.cfg'
$mailbox = Join-Path $bridge 'commands_sgcworld01.json'
$snapshot = Join-Path $bridge 'state_sgcworld01.json'
$phaseFile = Join-Path $bridge 'sgc-lod-lifecycle-phase.txt'
$utf8 = [Text.UTF8Encoding]::new($false)
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'fixtures/sgc_lod_lifecycle_init.c') -Destination (Join-Path $mission 'init.c')
Copy-Item -LiteralPath (Join-Path $project 'mod/loadouts/IsuSurvivorLoadout.json') -Destination $loadouts
[IO.File]::WriteAllText((Join-Path $bridge 'sgc-lod-lifecycle-test.txt'), 'isolated', $utf8)
[IO.File]::WriteAllText((Join-Path $bridge 'sgc-persistence-test.txt'), 'isolated', $utf8)
@"
hostname = "SGC isolated lifecycle fixture";
maxPlayers = 1;
verifySignatures = 0;
instanceId = $Instance;
steamQueryPort = 27375;
class Missions
{
    class DayZ
    {
        template = "sgcLifecycle.utes";
    };
};
"@ | Set-Content -LiteralPath $config -Encoding Ascii
$diagArgs = '-server -filePatching -port=27372 -ip=127.0.0.1 -cpuCount=2 -limitFPS=60 -dologs -freezecheck ' +
    ('"-profiles={0}" "-config={1}" "-storage={2}" "-mission={3}" "-mod={4}" "-serverMod={5}"' -f $profile,$config,$storage,$mission,$mods,$serverMod)
$launch = @{
    FilePath=$diagPath; WorkingDirectory=$root; ArgumentList=$diagArgs; WindowStyle='Hidden'; PassThru=$true
    RedirectStandardOutput=Join-Path $root 'engine.stdout.log'
    RedirectStandardError=Join-Path $root 'engine.stderr.log'
}
. $guard
$process = $null
$job = $null
$proof = [ordered]@{from=$at.ToString('o');run=$tag;stageSha256=$spec.SHA256;peakMiB=0;passed=$false;receipts=@();checks=@()}

function Assert-Fixture {
    Assert-NoGameClient
    $process.Refresh()
    if ($process.HasExited) { throw "The isolated DayZ process exited with $($process.ExitCode)." }
    $proof.peakMiB = [Math]::Max($proof.peakMiB, [Math]::Round($process.PrivateMemorySize64 / 1MB))
    if (([DateTime]::UtcNow - $script:lastSafetyCheck).TotalSeconds -ge 5) {
        $null = Assert-Host 2500
        $script:lastSafetyCheck = [DateTime]::UtcNow
    }
    $log = Get-ChildItem -LiteralPath $profile -Filter 'script_*.log' -File | Select-Object -First 1
    if ($log -and (Select-String -LiteralPath $log.FullName -Pattern "Can.t compile .{0,20} script module!" -Quiet)) {
        throw 'The isolated DayZ script compiler failed.'
    }
}

function Wait-FixturePhase([string]$Phase, [int]$Seconds = 18) {
    if ($Phase -ne 'ready') {
        $next = Join-Path $bridge ($Phase + '.phase.tmp')
        [IO.File]::WriteAllText($next, $Phase, $utf8)
        if ([IO.File]::Exists($phaseFile)) {
            [IO.File]::Replace($next, $phaseFile, [NullString]::Value)
        } else {
            [IO.File]::Move($next, $phaseFile)
        }
    }
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $until) {
        Assert-Fixture
        $log = Get-ChildItem -LiteralPath $profile -Filter 'script_*.log' -File | Select-Object -First 1
        if ($log) {
            $row = Select-String -LiteralPath $log.FullName -Pattern ('\[SgcLodLifecycle\] phase=' + $Phase + ' result=(?<status>pass|fail) detail=(?<detail>[a-z_]+)') | Select-Object -Last 1
            if ($row) {
                $check = $row.Matches[0].Groups
                if ($check['status'].Value -ne 'pass') { throw ('Lifecycle phase ' + $Phase + ' failed: ' + $check['detail'].Value) }
                $proof.checks += $Phase
                return
            }
        }
        Start-Sleep -Milliseconds 350
    }
    throw ('The mission did not verify phase ' + $Phase + '.')
}

function Invoke-LifecycleAction([string]$Action, [string]$Expected, [hashtable]$Fields = @{}) {
    Assert-Fixture
    if (Test-Path -LiteralPath $mailbox) { throw 'The isolated fixture mailbox is occupied.' }
    $id = 'lod-lifecycle-' + [Guid]::NewGuid().ToString('N')
    $command = @{id=$id;action=$Action;text='SGC lifecycle fixture';faction='civilian';count=1;x=0;y=0;z=0}
    foreach ($key in $Fields.Keys) { $command[$key] = $Fields[$key] }
    $temp = Join-Path $bridge ($id + '.tmp')
    [IO.File]::WriteAllText($temp, (@{commands=@($command)} | ConvertTo-Json -Depth 4 -Compress), $utf8)
    [IO.File]::Move($temp, $mailbox)
    $until = [DateTime]::UtcNow.AddSeconds(24)
    while ([DateTime]::UtcNow -lt $until) {
        Assert-Fixture
        try { $state = Get-Content -LiteralPath $snapshot -Raw | ConvertFrom-Json } catch { $state = $null }
        if ($state.command.id -eq $id -and $state.command.status -in @('done','failed')) {
            $proof.receipts += @{action=$Action;status=$state.command.status;id=$id}
            if ($state.command.status -ne $Expected) { throw ('Unexpected receipt for ' + $Action + ': ' + $state.command.detail) }
            return
        }
        Start-Sleep -Milliseconds 450
    }
    throw ('The engine did not acknowledge ' + $Action + '.')
}

function Read-ArchiveSignature {
    if (!(Test-Path -LiteralPath $native -PathType Container)) { return }
    foreach ($file in Get-ChildItem -LiteralPath $native -File -Recurse | Sort-Object FullName) {
        $relative = $file.FullName.Substring($native.Length + 1)
        '{0} {1}' -f $relative,(Get-FileHash -LiteralPath $file.FullName).Hash
    }
}

try {
    Assert-NoGameClient
    $process = Start-Process @launch
    $job = [SgcDiagnosticJob]::new($process.Handle,[uint64]($cap * 1MB))
    $process.PriorityClass = 'BelowNormal'
    Wait-FixturePhase 'ready' 65
    Invoke-LifecycleAction 'spawn' 'done' @{x=3389;z=3090}
    Wait-FixturePhase 'metabolism_start'
    Wait-FixturePhase 'metabolism_end' 30
    $log = Get-ChildItem -LiteralPath $profile -Filter 'script_*.log' -File | Select-Object -First 1
    $proof.metabolism = @(Select-String -LiteralPath $log.FullName -Pattern '\[SgcLodMetabolism\] (?<sample>phase=.*)$' |
        ForEach-Object { $_.Matches[0].Groups['sample'].Value })
    if ($proof.metabolism.Count -ne 2) { throw 'Expected two native metabolism observations before setting fixture vitals.' }
    $before = @(Read-ArchiveSignature)
    Wait-FixturePhase 'seed'
    Invoke-LifecycleAction 'sgc_test_save_survivor' 'done'
    $saved = @(Read-ArchiveSignature)
    if ($saved.Count -lt 2 -or !($saved -match '^group\.bin ') -or !($saved -match '^\d+\.bin ')) {
        throw 'Expected nonempty native group and single-member save evidence.'
    }
    if (($before -join '|') -eq ($saved -join '|')) { throw 'The native save did not change after the inventory marker was added.' }
    $proof.nativeFiles = $saved.Count
    Invoke-LifecycleAction 'sgc_test_restore_survivor' 'failed'
    Wait-FixturePhase 'live'
    Invoke-LifecycleAction 'despawn' 'done'
    Wait-FixturePhase 'absent'
    if ((@(Read-ArchiveSignature) -join '|') -ne ($saved -join '|')) { throw 'The native archive changed during living despawn.' }
    Invoke-LifecycleAction 'sgc_test_restore_survivor' 'done'
    Wait-FixturePhase 'restored'
    Invoke-LifecycleAction 'sgc_test_restore_survivor' 'failed'
    Wait-FixturePhase 'duplicate'
    $proof.passed = $true
} finally {
    if ($job) { $job.Dispose() }
    if ($process -and !$process.HasExited -and !$process.WaitForExit(5000)) {
        $process.Kill()
        $null = $process.WaitForExit(5000)
    }
    $proof.to = [DateTimeOffset]::Now.ToString('o')
    $proof | ConvertTo-Json -Depth 6 -Compress | Tee-Object -FilePath (Join-Path $root 'result.json')
}
