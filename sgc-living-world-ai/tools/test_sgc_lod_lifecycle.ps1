param(
    [string]$StageManifest = (Join-Path $PSScriptRoot '../build/sgc-perf-release-261127/candidate.json'),
    [string]$ProjectRoot = (Join-Path $PSScriptRoot '..'),
    [ValidateRange(133,199)][int]$Instance = 133,
    [string[]]$AdditionalGameProcess = @('RustClient'),
    [switch]$ColdRestart,
    [switch]$VerifySessionBinding,
    [ValidateSet('Group','Member')][string]$CheckpointFault,
    [switch]$Run,
    [switch]$OfflineMaintenance,
    [switch]$ConfirmProductionOffline
)

$ErrorActionPreference = 'Stop'
if ($CheckpointFault -and !$ColdRestart) {
    throw 'Checkpoint fault testing requires ColdRestart.'
}
if ($VerifySessionBinding -and !$ColdRestart) {
    throw 'Session binding testing requires ColdRestart.'
}
if (!$OfflineMaintenance -or !$ConfirmProductionOffline) {
    throw 'Native tests require offline maintenance. Stop production and pass -OfflineMaintenance -ConfirmProductionOffline.'
}
$project = (Resolve-Path -LiteralPath $ProjectRoot).Path
$serverRoot = (Resolve-Path (Join-Path $project '..')).Path
$build = Join-Path $project 'build'
$offlineGuard = Join-Path $PSScriptRoot 'sgc_offline_maintenance.ps1'
$null = . $offlineGuard
$terrain = (Resolve-Path (Join-Path $build 'sgc-native-test-terrain-261127/@SgcTestTerrain')).Path
$diagPath = (Resolve-Path (Join-Path $serverRoot '../DayZ/DayZDiag_x64.exe')).Path
$guard = (Resolve-Path (Join-Path $build 'sgc-lod-261127/diagnostic-budget.ps1')).Path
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
$script:offlineSafety = $null
$lastSafetyCheck = [DateTime]::MinValue
$gameProcesses = @('DayZ_x64') + @($AdditionalGameProcess | Where-Object { $_ })

function Assert-NoGameClient {
    $running = Get-Process -Name $gameProcesses -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($running) { throw "A gameplay client is running: $($running.ProcessName)." }
}

function Assert-Host([int]$MinimumMiB) {
    Assert-NoGameClient
    $verifyStable = !$script:offlineSafety
    $safety = Assert-SgcOfflineMaintenance -ServerRoot $serverRoot -OwnerConfirmed:$ConfirmProductionOffline -VerifyStable:$verifyStable
    if ($script:offlineSafety -and
        (($script:offlineSafety.idleLauncherShellPids -join ',') -ne ($safety.idleLauncherShellPids -join ','))) {
        throw 'Offline maintenance refused: the StartDayZ.bat process set changed during the fixture.'
    }
    $script:offlineSafety = $safety
    $available = [int](Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory).AvailableMBytes
    if ($available -lt $MinimumMiB) { throw "Host headroom is $available MiB. The isolated fixture requires $MinimumMiB MiB." }
    return $available
}

function Assert-DiagnosticIdle {
    if (Get-Process DayZDiag_x64 -ErrorAction SilentlyContinue) { throw 'Another DayZ diagnostic is active.' }
    if (Get-NetUDPEndpoint -LocalPort 27372,27375 -ErrorAction SilentlyContinue) { throw 'The isolated ports are already in use.' }
}

$available = Assert-Host 4950
$cap = [Math]::Min(2500, $available - 2700)
Assert-DiagnosticIdle
if (!$Run) {
    [pscustomobject]@{
        ready=$true
        mode='offline_maintenance'
        productionPid=$null
        productionQuery='skipped_after_owner_confirmation'
        supervisor=$script:offlineSafety
        headroomMiB=$available
        capMiB=$cap
        stagedPackage=$spec.SHA256
    }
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
$missionSettings = (New-Item -ItemType Directory -Force -Path (Join-Path $mission 'expansion/settings')).FullName
$native = Join-Path $mission "storage_$Instance/expansion/ai/SGC_sgcworld01"
$config = Join-Path $root 'serverDZ.cfg'
$mailbox = Join-Path $bridge 'commands_sgcworld01.json'
$snapshot = Join-Path $bridge 'state_sgcworld01.json'
$phaseFile = Join-Path $bridge 'sgc-lod-lifecycle-phase.txt'
$coldProbe = Join-Path $PSScriptRoot 'fixtures/sgc_roster_cold_probe.mjs'
$utf8 = [Text.UTF8Encoding]::new($false)
# Keep unrelated Expansion traders and patrols out of the isolated body-count control on both boots.
[IO.File]::WriteAllText((Join-Path $missionSettings 'P2PMarketSettings.json'), '{"m_Version":3,"Enabled":0}', $utf8)
[IO.File]::WriteAllText((Join-Path $missionSettings 'AIPatrolSettings.json'), '{"m_Version":32,"Enabled":0}', $utf8)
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
}
. $guard
$process = $null
$job = $null
$priorLogs = @()
$proof = [ordered]@{
    from=$at.ToString('o');run=$tag;stageSha256=$spec.SHA256;peakMiB=0;passed=$false
    coldRestart=[bool]$ColdRestart;boots=@();receipts=@();checks=@()
    checkpointFault=$CheckpointFault
    offlineMaintenance=[bool]$OfflineMaintenance;productionPid=$null
    productionQuery='skipped_after_owner_confirmation'
    offlineSafety=$script:offlineSafety
}

function Get-FixtureLog {
    Get-ChildItem -LiteralPath $profile -Filter 'script_*.log' -File |
        Where-Object Name -NotIn $priorLogs | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
}

function Start-FixtureEngine([string]$Boot) {
    $headroom = Assert-Host 4950
    Assert-DiagnosticIdle
    if ((Get-FileHash -LiteralPath $candidate).Hash -ne $spec.SHA256) { throw 'The staged package changed.' }
    $script:priorLogs = @(Get-ChildItem -LiteralPath $profile -Filter 'script_*.log' -File | Select-Object -ExpandProperty Name)
    $launch.RedirectStandardOutput = Join-Path $root "$Boot.stdout.log"
    $launch.RedirectStandardError = Join-Path $root "$Boot.stderr.log"
    $script:process = Start-Process @launch
    $proof.boots += [ordered]@{name=$Boot;pid=$process.Id;started=$process.StartTime.ToUniversalTime().ToString('o')}
    $script:job = [SgcDiagnosticJob]::new($process.Handle,[uint64]([Math]::Min($cap, $headroom - 2700) * 1MB))
    $process.PriorityClass = 'BelowNormal'
    $script:lastSafetyCheck = [DateTime]::MinValue
}

function Assert-Fixture {
    Assert-NoGameClient
    $process.Refresh()
    if ($process.HasExited) { throw "The isolated DayZ process exited with $($process.ExitCode)." }
    $proof.peakMiB = [Math]::Max($proof.peakMiB, [Math]::Round($process.PrivateMemorySize64 / 1MB))
    if (([DateTime]::UtcNow - $script:lastSafetyCheck).TotalSeconds -ge 5) {
        $null = Assert-Host 2500
        $script:lastSafetyCheck = [DateTime]::UtcNow
    }
    $log = Get-FixtureLog
    if ($log -and (Select-String -LiteralPath $log.FullName -Pattern "Can.t compile (.{0,20} script module!|mission init script)" -Quiet)) {
        throw 'The isolated DayZ script compiler failed.'
    }
}

function Set-FixturePhase([string]$Phase) {
    $next = Join-Path $bridge ($Phase + '.phase.tmp')
    [IO.File]::WriteAllText($next, $Phase, $utf8)
    if ([IO.File]::Exists($phaseFile)) {
        [IO.File]::Replace($next, $phaseFile, [NullString]::Value)
    } else {
        [IO.File]::Move($next, $phaseFile)
    }
}

function Wait-FixturePhase([string]$Phase, [int]$Seconds = 18) {
    if ($Phase -ne 'ready') { Set-FixturePhase $Phase }
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $until) {
        Assert-Fixture
        $log = Get-FixtureLog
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
    $command = @{id=$id;action=$Action;text='SGC lifecycle fixture';faction='civilian';target='sgc-fixture-clan';count=1;x=0;y=0;z=0}
    foreach ($key in $Fields.Keys) { $command[$key] = $Fields[$key] }
    $temp = Join-Path $bridge ($id + '.tmp')
    [IO.File]::WriteAllText($temp, (@{commands=@($command)} | ConvertTo-Json -Depth 4 -Compress), $utf8)
    [IO.File]::Move($temp, $mailbox)
    $until = [DateTime]::UtcNow.AddSeconds(24)
    while ([DateTime]::UtcNow -lt $until) {
        Assert-Fixture
        try { $state = Get-Content -LiteralPath $snapshot -Raw | ConvertFrom-Json } catch { $state = $null }
        if ($Expected -eq 'discarded' -and $state.errors -contains ("Discarded command from an earlier SGC session: " + $id)) {
            if ($state.command.id -eq $id -or $state.npc.spawned -or $state.sgc_session -ne $proof.sessionBinding.current) {
                throw 'The discarded restore was observed as an executed command or changed the slot.'
            }
            $proof.receipts += @{action=$Action;status='discarded';id=$id;pid=$process.Id}
            return
        }
        if ($state.command.id -eq $id -and $state.command.status -in @('done','failed')) {
            $proof.receipts += @{action=$Action;status=$state.command.status;id=$id;pid=$process.Id}
            if ($state.command.status -ne $Expected) { throw ('Unexpected receipt for ' + $Action + ': ' + $state.command.detail) }
            if ($Action -in @('sgc_test_restore_survivor','sgc_restore_survivor') -and $Expected -eq 'done' -and
                (!$state.npc.alive -or !$state.npc.spawned -or $state.npc.sgc_team -ne $command.target)) {
                throw 'The successful restore receipt has no matching living slot and clan.'
            }
            if ($Action -eq 'sgc_restore_survivor' -and $Expected -eq 'done' -and
                !(Test-Path -LiteralPath (Join-Path $bridge 'sgc-restore-attempted_sgcworld01.txt'))) {
                throw 'The production restore did not persist its single-attempt guard.'
            }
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

function Wait-StableArchive([int]$StableSeconds = 2, [int]$TimeoutSeconds = 14) {
    $last = @(Read-ArchiveSignature)
    $stableSince = [DateTime]::UtcNow
    $until = $stableSince.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $until) {
        Assert-Fixture
        Start-Sleep -Milliseconds 500
        $current = @(Read-ArchiveSignature)
        if (($current -join '|') -eq ($last -join '|')) {
            if (([DateTime]::UtcNow - $stableSince).TotalSeconds -ge $StableSeconds) { return $current }
        } else {
            $last = $current
            $stableSince = [DateTime]::UtcNow
        }
    }
    throw 'The native archive did not remain stable after its checkpoint.'
}

function Wait-RestoreCheckpoint([string]$Expected, [string[]]$Reasons = @()) {
    $deadline = [DateTime]::UtcNow.AddSeconds(155)
    while ([DateTime]::UtcNow -lt $deadline) {
        Assert-Fixture
        $log = Get-FixtureLog
        if ($log) {
            $row = Select-String -LiteralPath $log.FullName -Pattern '\[SgcRestoreCheckpoint\] slot=sgcworld01 result=(?<result>confirmed|retained)(?: reason=(?<reason>[a-z_]+))?' | Select-Object -Last 1
            if ($row) {
                $receipt = $row.Matches[0].Groups
                if ($receipt['result'].Value -eq $Expected) {
                    $reason = $receipt['reason'].Value
                    if ($Reasons.Count -and $reason -notin $Reasons) {
                        throw "Unexpected restore checkpoint reason: $reason."
                    }
                    return $reason
                }
                if ($Expected -eq 'retained') { throw 'Restore guard cleared while an archive was locked.' }
            }
        }
        Start-Sleep -Seconds 1
    }
    throw "No restore checkpoint with result $Expected."
}

function Test-CheckpointFault {
    Assert-Fixture
    $marker = Join-Path $bridge 'sgc-restore-attempted_sgcworld01.txt'
    if (!(Test-Path -LiteralPath $marker -PathType Leaf)) { throw 'Expected the current restore guard before the fault test.' }
    $target = Join-Path $native 'group.bin'
    $reasons = @('group_read_failed','group_open_failed')
    if ($CheckpointFault -eq 'Member') {
        $members = @(Get-ChildItem -LiteralPath $native -File -Filter '*.bin' | Where-Object Name -match '^\d+\.bin$')
        if ($members.Count -ne 1) { throw 'Expected the single native member archive for the fault test.' }
        $target = $members[0].FullName
        $reasons = @('member_write_failed')
    }
    $archive = Get-Item -LiteralPath $target
    foreach ($path in @($archive, $archive.Directory)) {
        if ($path.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Expected independent isolated archive paths.' }
    }
    $lock = [IO.File]::Open($archive.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $hash = (Get-FileHash -InputStream $lock -Algorithm SHA256).Hash
        $guardHash = (Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash
        $proof.checkpointFailureReason = Wait-RestoreCheckpoint 'retained' $reasons
        $lock.Position = 0
        if ((Get-FileHash -InputStream $lock -Algorithm SHA256).Hash -ne $hash) { throw 'The locked archive changed.' }
        if ((Get-FileHash -LiteralPath $marker -Algorithm SHA256).Hash -ne $guardHash) { throw 'The restore guard changed on write failure.' }
        $proof.checks += 'locked_archive_and_restore_guard_preserved'
    } finally { $lock.Dispose() }
    $null = Wait-RestoreCheckpoint 'confirmed'
    if (Test-Path -LiteralPath $marker) { throw 'The confirmed checkpoint did not clear its restore guard.' }
    $proof.checks += 'restore_guard_cleared_after_confirmed_retry'
}

function Restart-AfterCheckpoint([string]$BootName = 'cold') {
    Assert-Fixture
    $oldStart = $process.StartTime.ToUniversalTime()
    Set-FixturePhase 'exit'
    if (!$process.WaitForExit(20000)) { throw 'The first isolated process did not exit after its shutdown request.' }
    $proof[$BootName + 'PriorExitCode'] = $process.ExitCode
    if ($BootName -eq 'cold') { $proof.firstExitCode = $process.ExitCode }
    $exitLog = Get-FixtureLog
    if (!$exitLog -or !(Select-String -LiteralPath $exitLog.FullName -Pattern 'phase=exit result=pass detail=isolated_shutdown_requested' -Quiet)) {
        throw 'The isolated mission did not acknowledge the shutdown.'
    }
    $rpt = Join-Path $profile ('DayZDiag_x64_' + $exitLog.BaseName.Substring(7) + '.RPT')
    $termination = Get-Content -LiteralPath $rpt -Tail 60 | Select-String -SimpleMatch '--- Termination successfully completed ---'
    if (!$termination) { throw 'The diagnostic did not record completed engine shutdown.' }
    $proof.checks += 'clean_fixture_shutdown'
    $job.Dispose()
    $script:job = $null
    [IO.File]::Delete($phaseFile)
    [IO.File]::Delete((Join-Path $bridge 'sgc-persistence-test.txt'))
    $proof.checks += 'test_restore_marker_removed'

    $priorFile = Get-Item -LiteralPath $snapshot
    $priorHash = (Get-FileHash -LiteralPath $snapshot).Hash
    $priorWritten = $priorFile.LastWriteTimeUtc
    if ($VerifySessionBinding) {
        $priorSession = (Get-Content -LiteralPath $snapshot -Raw | ConvertFrom-Json).sgc_session
        if (!$priorSession) { throw 'The original survivor snapshot did not identify its bridge session.' }
    }
    $anchorPath = Join-Path $bridge 'state_viktor.json'
    $oldAnchorWritten = (Get-Item -LiteralPath $anchorPath).LastWriteTimeUtc
    # The production classifier tolerates up to 30 seconds of epoch skew.
    $restartNotBefore = $oldStart.AddSeconds(36)
    $remaining = ($restartNotBefore - [DateTime]::UtcNow).TotalMilliseconds
    if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int][Math]::Ceiling($remaining)) }

    Start-FixtureEngine $BootName
    if ($process.StartTime.ToUniversalTime() -le $oldStart) { throw 'The fixture process did not restart.' }
    Wait-FixturePhase 'ready' 65
    Wait-FixturePhase 'cold_empty'
    $anchorDeadline = [DateTime]::UtcNow.AddSeconds(12)
    do {
        Assert-Fixture
        $anchor = Get-Item -LiteralPath $anchorPath -ErrorAction SilentlyContinue
        if ($anchor -and $anchor.LastWriteTimeUtc -gt $oldAnchorWritten -and
            $anchor.LastWriteTimeUtc -ge $process.StartTime.ToUniversalTime()) { break }
        Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $anchorDeadline)
    if (!$anchor -or $anchor.LastWriteTimeUtc -le $oldAnchorWritten -or
        $anchor.LastWriteTimeUtc -lt $process.StartTime.ToUniversalTime()) { throw 'No current anchor heartbeat after restart.' }
    if ($VerifySessionBinding) {
        $currentSession = (Get-Content -LiteralPath $anchorPath -Raw | ConvertFrom-Json).sgc_session
        if (!$currentSession -or $currentSession -eq $priorSession) { throw 'The cold heartbeat did not identify a new bridge session.' }
        $proof.sessionBinding = @{previous=$priorSession;current=$currentSession}
    }
    if ((Get-Item -LiteralPath $snapshot).LastWriteTimeUtc -ne $priorWritten -or
        (Get-FileHash -LiteralPath $snapshot).Hash -ne $priorHash) { throw 'The saved slot produced a new snapshot before the restore.' }

    $badSnapshot = Join-Path $root 'unreadable-control.json'
    [IO.File]::WriteAllText($badSnapshot, '{"npc":', $utf8)
    $output = & node $coldProbe $anchorPath $snapshot (Join-Path $native 'group.bin') $badSnapshot
    if ($LASTEXITCODE -ne 0) { throw 'Planner restart admission or its negative controls failed.' }
    $proof.admission = $output | ConvertFrom-Json
    $proof.checks += 'planner_cold_admission'
}

try {
    Start-FixtureEngine 'initial'
    Wait-FixturePhase 'ready' 65
    Invoke-LifecycleAction 'spawn' 'done' @{x=3389;z=3090}
    Wait-FixturePhase 'metabolism_start'
    Wait-FixturePhase 'metabolism_end' 30
    $log = Get-FixtureLog
    $proof.metabolism = @(Select-String -LiteralPath $log.FullName -Pattern '\[SgcLodMetabolism\] (?<sample>phase=.*)$' |
        ForEach-Object { $_.Matches[0].Groups['sample'].Value })
    if ($proof.metabolism.Count -ne 2) { throw 'Expected two native metabolism observations before setting fixture vitals.' }
    $before = @(Read-ArchiveSignature)
    Wait-FixturePhase 'seed'
    Invoke-LifecycleAction 'sgc_test_save_survivor' 'done'
    $afterExplicitSave = @(Read-ArchiveSignature)
    if ($afterExplicitSave.Count -lt 2 -or !($afterExplicitSave -match '^group\.bin ') -or !($afterExplicitSave -match '^\d+\.bin ')) {
        throw 'Expected nonempty native group and single-member save evidence.'
    }
    if (($before -join '|') -eq ($afterExplicitSave -join '|')) { throw 'The native save did not change after the inventory marker was added.' }
    $proof.archiveBeforeSeed = $before
    $proof.archiveAfterExplicitSave = $afterExplicitSave
    Invoke-LifecycleAction 'sgc_test_restore_survivor' 'failed'
    Wait-FixturePhase 'live'
    $saved = @(Wait-StableArchive)
    if ($saved.Count -lt 2 -or !($saved -match '^group\.bin ') -or !($saved -match '^\d+\.bin ')) {
        throw 'The native archive is incomplete after its first scheduled checkpoint.'
    }
    $proof.nativeFiles = $saved.Count
    $proof.archiveBeforeDespawn = $saved
    Invoke-LifecycleAction 'despawn' 'done'
    Wait-FixturePhase 'absent'
    $afterDespawn = @(Wait-StableArchive)
    $beforeOnly = @($saved | Where-Object { $afterDespawn -notcontains $_ })
    $afterOnly = @($afterDespawn | Where-Object { $saved -notcontains $_ })
    $proof.archiveAfterDespawn = $afterDespawn
    $proof.archiveChangesDuringDespawn = [ordered]@{beforeOnly=$beforeOnly;afterOnly=$afterOnly}
    if ($beforeOnly.Count -gt 0 -or $afterOnly.Count -gt 0) {
        $changed = @($beforeOnly + $afterOnly | ForEach-Object { ($_ -split ' ')[0] } | Select-Object -Unique)
        throw ('The native archive changed after a stable pre-despawn checkpoint: ' + ($changed -join ', '))
    }
    $restoreAction = 'sgc_test_restore_survivor'
    if ($ColdRestart) {
        Restart-AfterCheckpoint
        if ((@(Read-ArchiveSignature) -join '|') -ne ($saved -join '|')) { throw 'The native archive changed across the clean restart.' }
        Invoke-LifecycleAction 'sgc_test_restore_survivor' 'failed'
        $restoreAction = $proof.admission.command
    }
    if ($VerifySessionBinding) {
        Invoke-LifecycleAction $restoreAction 'discarded' @{sgc_session=$proof.sessionBinding.previous}
        if ((@(Read-ArchiveSignature) -join '|') -ne ($saved -join '|')) { throw 'A prior-session restore changed the native archive.' }
        $proof.checks += 'previous_session_mailbox_discarded'
        Invoke-LifecycleAction $restoreAction 'done' @{sgc_session=$proof.sessionBinding.current}
        $proof.checks += 'current_session_restore_receipt'
    } else {
        Invoke-LifecycleAction $restoreAction 'done'
    }
    Wait-FixturePhase 'restored'
    Invoke-LifecycleAction 'sgc_restore_survivor' 'failed'
    Invoke-LifecycleAction 'sgc_test_restore_survivor' 'failed'
    Wait-FixturePhase 'duplicate'
    if ($CheckpointFault) {
        Test-CheckpointFault
        Wait-FixturePhase 'capture_checkpoint'
        $checkpointArchive = @(Wait-StableArchive)
        Invoke-LifecycleAction 'despawn' 'done'
        Wait-FixturePhase 'absent'
        Restart-AfterCheckpoint 'checkpoint-roundtrip'
        if ((@(Read-ArchiveSignature) -join '|') -ne ($checkpointArchive -join '|')) {
            throw 'The checked checkpoint changed across the follow-up shutdown and restart.'
        }
        Invoke-LifecycleAction 'sgc_restore_survivor' 'done'
        Wait-FixturePhase 'restored'
        Invoke-LifecycleAction 'sgc_restore_survivor' 'failed'
        Wait-FixturePhase 'duplicate'
        $proof.checks += 'checked_checkpoint_cold_roundtrip'
    }
    $proof.passed = $true
} catch {
    $proof.failure = $_.Exception.Message
    throw
} finally {
    if ($job) { $job.Dispose() }
    if ($process -and !$process.HasExited -and !$process.WaitForExit(5000)) {
        $process.Kill()
        $null = $process.WaitForExit(5000)
    }
    $proof.offlineMaintenance = [bool]$OfflineMaintenance
    $proof.productionPid = $null
    $proof.productionQuery = 'skipped_after_owner_confirmation'
    $proof.offlineSafety = $script:offlineSafety
    $proof.to = [DateTimeOffset]::Now.ToString('o')
    $proof | ConvertTo-Json -Depth 6 -Compress | Tee-Object -FilePath (Join-Path $root 'result.json')
}
