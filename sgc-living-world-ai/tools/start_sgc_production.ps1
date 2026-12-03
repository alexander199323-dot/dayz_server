[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$AuthorizeProductionStart,
    [switch]$AuthorizeInferenceStartup,
    [switch]$AuthorizeObserverStartup,
    [switch]$AuthorizeSurvivorRecovery,
    [ValidateRange(3, 10)]
    [int]$ObservationCount = 3,
    [ValidateRange(30, 600)]
    [int]$ObservationIntervalSeconds = 30,
    [ValidateRange(60, 1800)]
    [int]$StartupTimeoutSeconds = 600,
    [ValidateRange(0, 2147483647)]
    [int]$ConfirmExistingPlannerPid = 0,
    [string]$ProjectRoot
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
if (![string]::IsNullOrWhiteSpace($ProjectRoot)) {
    $project = (Resolve-Path -LiteralPath $ProjectRoot -ErrorAction Stop).Path
}
$serverRoot = Split-Path -Parent $project
$profileRoot = Join-Path $serverRoot 'profiles\IsuSurvivor'
$startBat = Join-Path $serverRoot 'StartDayZ.bat'
$manager = Join-Path $serverRoot 'ServerManager.ps1'
$serverConfig = Join-Path $serverRoot 'serverDZ.cfg'
$serverExe = Join-Path $serverRoot 'DayZServer_x64.exe'
$installedPbo = Join-Path $serverRoot '@IsuSurvivor\addons\IsuSurvivor.pbo'
$nodeCommand = Get-Command -Name node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
$node = $null
if ($nodeCommand) {
    $node = $nodeCommand.Source
} else {
    $node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
}
$primaryExe = Join-Path $project 'build\sgc-llm-benchmark\vulkan-b12681\llama-server.exe'
$fallbackExe = Join-Path $project 'tools\llama-bin\sgc\llama-server.exe'
$primaryLauncher = Join-Path $project 'tools\start_sgc_primary.ps1'
$fallbackLauncher = Join-Path $project 'tools\start_sgc_fallback.ps1'
$observerScript = Join-Path $project 'tools\sgc_observer.mjs'
$plannerRoot = Join-Path $serverRoot 'sgc-perf05-runtime-5d1d745a'
$plannerManifest = Join-Path $plannerRoot 'runtime-manifest.json'
$plannerScript = Join-Path $plannerRoot 'tools\sgc_world_population.mjs'
$queryScript = Join-Path $project 'build\sgc-performance-261126\query-players.mjs'
$registryPath = Join-Path $plannerRoot 'arena\sgc-agent-registry.json'
$reasoningPath = Join-Path $plannerRoot 'arena\sgc-reasoning.json'
$managerStartupDeadline = [DateTime]::MinValue
$reviewedHashes = @{
    StartDayZ = 'C4FAF749335AE7245DE9910DAD84B9412BE95BC3B307E59C182601E2F09B6057'
    ServerManager = 'C00938A05BF07EF4909BB843A70E5EEBD79E420E2AC5B469B881A323E557540E'
    ServerConfig = '67DCE1DF82DC0FE72F7DF54818C2D4BFAC0345A7E0324EDCBBF10906D1897C53'
    InstalledPbo = '2B7B850BFAF4F8E432BBC06E64E434A0AE8638E934788850E68A7EE8D1F1BE7B'
    PlannerManifest = 'AE73E60E0B6EBC5426F8F3950A552ECA018C28DD395D2ADBE8B474786F793D72'
}
$slots = @('viktor', 'birgit', 'hanna') + @(1..27 | ForEach-Object { 'sgcworld{0:D2}' -f $_ })

if ($CheckOnly -and ($AuthorizeProductionStart -or $AuthorizeInferenceStartup -or $AuthorizeObserverStartup -or $AuthorizeSurvivorRecovery)) {
    throw 'CheckOnly cannot be combined with startup or recovery authorization switches.'
}
if ($ConfirmExistingPlannerPid -gt 0 -and !$AuthorizeSurvivorRecovery) {
    throw 'ConfirmExistingPlannerPid is only valid with AuthorizeSurvivorRecovery.'
}
if (!$CheckOnly -and !$AuthorizeProductionStart -and !$AuthorizeInferenceStartup -and !$AuthorizeObserverStartup -and !$AuthorizeSurvivorRecovery) {
    $CheckOnly = $true
}

function Get-Hash([string]$Path) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required file is missing: $Path"
    }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Assert-ReviewedInstallation {
    $checks = @(
        @{ Name = 'StartDayZ'; Path = $startBat },
        @{ Name = 'ServerManager'; Path = $manager },
        @{ Name = 'ServerConfig'; Path = $serverConfig },
        @{ Name = 'InstalledPbo'; Path = $installedPbo }
        @{ Name = 'PlannerManifest'; Path = $plannerManifest }
    )
    foreach ($check in $checks) {
        $actual = Get-Hash $check.Path
        if ($actual -ne $reviewedHashes[$check.Name]) {
            throw "$($check.Name) differs from the reviewed production artifact. Refusing startup."
        }
    }
    $manifest = Get-Content -LiteralPath $plannerManifest -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($manifest.target -ne 30 -or $manifest.anchors -ne 3 -or $manifest.managed -ne 27) {
        throw 'The planner runtime does not match the reviewed roster.'
    }
    foreach ($record in $manifest.sha256.PSObject.Properties) {
        if ((Get-Hash (Join-Path $plannerRoot $record.Name)) -ne $record.Value) {
            throw ('The reviewed planner runtime differs on disk: ' + $record.Name)
        }
    }
    if (!(Test-Path -LiteralPath $serverExe -PathType Leaf)) {
        throw 'The production DayZ server executable is unavailable.'
    }
    foreach ($path in @($node, $primaryExe, $fallbackExe, $primaryLauncher, $fallbackLauncher, $observerScript, $plannerScript, $queryScript)) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "A reviewed startup dependency is unavailable: $path"
        }
    }

    $managerText = Get-Content -LiteralPath $manager -Raw -Encoding UTF8
    $escapedServerRoot = [regex]::Escape($serverRoot)
    if ($managerText -notmatch "(?m)^\s*\`$serverDir\s*=\s*'$escapedServerRoot'\s*$" -or
        $managerText -notmatch "(?m)^\s*\`$serverMods\s*=\s*'-serverMod=@RZ_AsteroidEvent;@ShipEvents;@IsuSurvivor'\s*$") {
        throw 'The production manager root or server-mod list differs from the reviewed launch path.'
    }
    $modsMatch = [regex]::Match($managerText, "(?m)^\s*\`$mods\s*=\s*'(?<args>[^']+)'\s*$")
    if (!$modsMatch.Success) {
        throw 'The production manager mod-order argument could not be validated.'
    }
    $script:expectedProductionMods = $modsMatch.Groups['args'].Value
    $configText = Get-Content -LiteralPath $serverConfig -Raw -Encoding UTF8
    if ($configText -notmatch '(?m)^\s*steamQueryPort\s*=\s*2305\s*;' -or
        $configText -notmatch '(?m)^\s*instanceId\s*=\s*1\s*;' -or
        $configText -notmatch '(?m)^\s*template\s*=\s*"empty\.deerisle"\s*;') {
        throw 'Production query port, instance, or mission differs from the reviewed configuration.'
    }
    $registry = Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($registry.version -ne 1) {
        throw 'Unsupported survivor identity registry version.'
    }
    $identityMap = @{}
    foreach ($slot in $slots) {
        $profile = $registry.profiles.$slot
        if (!$profile -or [string]::IsNullOrWhiteSpace([string]$profile.name)) {
            throw "The persistent identity registry is incomplete for $slot."
        }
        $identityMap[$slot] = [string]$profile.name
    }
    if (@($identityMap.Values | Select-Object -Unique).Count -ne 30) {
        throw 'The target-30 roster does not resolve to 30 unique registered survivor identities.'
    }
    return $identityMap
}

function Get-ProcessInventory {
    $currentProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $PID"
    $ignoredIds = @([int]$PID)
    if ($currentProcess.ParentProcessId) {
        $ignoredIds += [int]$currentProcess.ParentProcessId
    }
    $processes = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -notin $ignoredIds })
    $serverProcesses = @($processes | Where-Object { $_.Name -ieq 'DayZServer_x64.exe' })
    $diagnosticProcesses = @($processes | Where-Object { $_.Name -ieq 'DayZDiag_x64.exe' })
    $productionServers = @($serverProcesses | Where-Object {
        [string]::Equals($_.ExecutablePath, $serverExe, [System.StringComparison]::OrdinalIgnoreCase)
    })
    $otherServers = @($serverProcesses | Where-Object {
        ![string]::Equals($_.ExecutablePath, $serverExe, [System.StringComparison]::OrdinalIgnoreCase)
    })
    $managerProcesses = @($processes | Where-Object {
        $_.CommandLine -and $_.CommandLine -match [regex]::Escape($manager)
    })
    $otherManagers = @($processes | Where-Object {
        $_.CommandLine -and $_.CommandLine -match 'ServerManager\.ps1' -and $_.CommandLine -notmatch [regex]::Escape($manager)
    })
    $launchers = @($processes | Where-Object {
        $_.Name -ieq 'cmd.exe' -and $_.CommandLine -and $_.CommandLine -match [regex]::Escape($startBat)
    })
    $planners = @($processes | Where-Object {
        $_.CommandLine -and $_.CommandLine -match 'sgc_world_population\.mjs'
    })
    $observers = @($processes | Where-Object {
        $_.CommandLine -and $_.CommandLine -match 'sgc_observer\.mjs'
    })
    $llamaServers = @($processes | Where-Object { $_.Name -ieq 'llama-server.exe' })
    return [pscustomobject]@{
        ProductionServers = $productionServers
        OtherServers = $otherServers
        DiagnosticProcesses = $diagnosticProcesses
        Managers = $managerProcesses
        OtherManagers = $otherManagers
        Launchers = $launchers
        Planners = $planners
        Observers = $observers
        LlamaServers = $llamaServers
    }
}

function Get-ModelStatus([string]$Endpoint, [string]$ExpectedModel, [string]$ExpectedExecutable) {
    $port = ([Uri]$Endpoint).Port
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
    $inventory = Get-ProcessInventory
    $matchingExecutables = @($inventory.LlamaServers | Where-Object {
        [string]::Equals($_.ExecutablePath, $ExpectedExecutable, [System.StringComparison]::OrdinalIgnoreCase)
    })
    if (!$listeners.Count) {
        return [pscustomobject]@{ Healthy = $false; Listener = $false; ProcessCount = $matchingExecutables.Count; ProcessId = $null; Model = $null; Error = 'No loopback listener.' }
    }
    if (@($listeners | Where-Object { $_.LocalAddress -ne '127.0.0.1' }).Count) {
        return [pscustomobject]@{ Healthy = $false; Listener = $true; ProcessCount = 0; ProcessId = $null; Model = $null; Error = 'Inference port is not restricted to IPv4 loopback.' }
    }
    $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
    $processes = @($matchingExecutables | Where-Object { $owners -contains $_.ProcessId })
    if ($owners.Count -ne 1 -or $processes.Count -ne 1 -or $matchingExecutables.Count -ne 1) {
        return [pscustomobject]@{ Healthy = $false; Listener = $true; ProcessCount = $matchingExecutables.Count; ProcessId = $null; Model = $null; Error = 'Inference listener does not match one unique reviewed model process.' }
    }
    try {
        $health = Invoke-RestMethod -Uri ($Endpoint.TrimEnd('/') + '/health') -TimeoutSec 3
        $models = Invoke-RestMethod -Uri ($Endpoint.TrimEnd('/') + '/v1/models') -TimeoutSec 3
        $ids = @($models.data | ForEach-Object { [string]$_.id })
        $healthy = $health.status -eq 'ok' -and $ids -contains $ExpectedModel
        $message = $null
        if (!$healthy) {
            $message = 'Endpoint is responding but does not expose the configured model.'
        }
        return [pscustomobject]@{
            Healthy = $healthy
            Listener = $true
            ProcessCount = $matchingExecutables.Count
            ProcessId = $processes[0].ProcessId
            Model = ($ids -join ',')
            Error = $message
        }
    } catch {
        return [pscustomobject]@{
            Healthy = $false
            Listener = $true
            ProcessCount = $matchingExecutables.Count
            ProcessId = $processes[0].ProcessId
            Model = $null
            Error = $_.Exception.Message
        }
    }
}

function Get-ConfiguredModelRoutes {
    $settings = Get-Content -LiteralPath $reasoningPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($settings.version -ne 1 -or $settings.mode -notin @('local','hybrid') -or
        $settings.primary.model -ne 'sgc-qwen3-8b' -or $settings.primary.url -ne 'http://127.0.0.1:8088' -or
        $settings.fallback.model -ne 'sgc-local' -or $settings.fallback.url -ne 'http://127.0.0.1:8080') {
        throw 'The deployed Qwen settings differ from the reviewed setup.'
    }
    return [pscustomobject]@{
        Mode = $settings.mode
        Primary = [pscustomobject]@{ Endpoint = $settings.primary.url; Model = $settings.primary.model; Executable = $primaryExe }
        Fallback = [pscustomobject]@{ Endpoint = $settings.fallback.url; Model = $settings.fallback.model; Executable = $fallbackExe }
    }
}

function Get-PrimaryModelStatus($Routes) {
    $status = Get-ModelStatus $Routes.Primary.Endpoint $Routes.Primary.Model $Routes.Primary.Executable
    $status | Add-Member -NotePropertyName Required -NotePropertyValue ($Routes.Mode -eq 'hybrid')
    return $status
}

function Get-BridgeState([string]$Slot) {
    $path = Join-Path $profileRoot ('state_' + $Slot + '.json')
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) {
            if ($attempt -eq 2) {
                return $null
            }
            Start-Sleep -Milliseconds 100
            continue
        }
        try {
            $file = Get-Item -LiteralPath $path
            $snapshot = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
            $afterRead = Get-Item -LiteralPath $path
            if ($file.Length -ne $afterRead.Length -or $file.LastWriteTimeUtc -ne $afterRead.LastWriteTimeUtc) {
                throw 'The bridge snapshot changed during the read.'
            }
            if ($null -eq $snapshot.npc -or $null -eq $snapshot.seq -or $null -eq $snapshot.uptime) {
                throw 'The bridge snapshot is incomplete.'
            }
            break
        } catch {
            if ($attempt -eq 2) {
                throw "Incomplete bridge snapshot for $Slot after 3 reads: $($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds 100
        }
    }
    return [pscustomobject]@{
        Slot = $Slot
        Name = [string]$snapshot.npc.name
        Alive = ($snapshot.npc.alive -eq $true -or $snapshot.npc.alive -eq 1)
        Spawned = ($snapshot.npc.spawned -eq $true -or $snapshot.npc.spawned -eq 1)
        Health = $snapshot.npc.health
        Sequence = [long]$snapshot.seq
        Uptime = [double]$snapshot.uptime
        LodTier = [int]$snapshot.npc.sgc_lod_tier
        VirtualCandidate = ($snapshot.npc.sgc_lod_virtual_candidate -eq $true -or $snapshot.npc.sgc_lod_virtual_candidate -eq 1)
        Action = [string]$snapshot.command.action
        ActionStatus = [string]$snapshot.command.status
        WrittenUtc = $file.LastWriteTimeUtc
        AgeSeconds = [math]::Max(0, ([DateTime]::UtcNow - $file.LastWriteTimeUtc).TotalSeconds)
    }
}

function Get-BridgeInventory($IdentityMap) {
    $states = @()
    foreach ($slot in $slots) {
        $state = Get-BridgeState $slot
        if ($state) {
            $states += $state
        }
    }
    $fresh = @($states | Where-Object { $_.AgeSeconds -lt 15 }).Count
    $alive = @($states | Where-Object { $_.Alive }).Count
    $spawned = @($states | Where-Object { $_.Spawned }).Count
    $deceased = @($states | Where-Object { !$_.Alive }).Count
    $identityMatches = @($states | Where-Object {
        $_.Name -and $IdentityMap.ContainsKey($_.Slot) -and $_.Name -ceq $IdentityMap[$_.Slot]
    }).Count
    return [pscustomobject]@{
        Expected = 30
        Present = $states.Count
        Fresh = $fresh
        Alive = $alive
        Spawned = $spawned
        Deceased = $deceased
        IdentityMatches = $identityMatches
        States = $states
    }
}

function Get-BridgeLifecycleSummary($States, [Nullable[DateTime]]$ServerStartedUtc) {
    $current = @($States | Where-Object {
        $ServerStartedUtc -and $_.WrittenUtc -ge $ServerStartedUtc -and $_.AgeSeconds -lt 15
    })
    $native = @($current | Where-Object { $_.Alive -and $_.Spawned })
    $lastCommandStatuses = [ordered]@{}
    foreach ($group in @($native | Where-Object { $_.Action } | Group-Object -Property ActionStatus)) {
        if ($group.Name) {
            $lastCommandStatuses[$group.Name] = $group.Count
        }
    }
    [pscustomobject]@{
        Current = [pscustomobject]@{
            Snapshots = $current.Count
            PhysicalAlive = $native.Count
            Unspawned = @($current | Where-Object { !$_.Spawned }).Count
            SpawnedReportingDead = @($current | Where-Object { $_.Spawned -and !$_.Alive }).Count
            Full = @($native | Where-Object { $_.LodTier -eq 1 }).Count
            Reduced = @($native | Where-Object { $_.LodTier -eq 2 }).Count
            UnreportedTier = @($native | Where-Object { $_.LodTier -notin 1,2 }).Count
            VirtualCandidates = @($native | Where-Object VirtualCandidate).Count
            LastCommandStatuses = [pscustomobject]$lastCommandStatuses
        }
        Historical = [pscustomobject]@{
            Snapshots = $States.Count - $current.Count
            BeforeServerStart = if ($ServerStartedUtc) {
                @($States | Where-Object { $_.WrittenUtc -lt $ServerStartedUtc }).Count
            } else { $null }
        }
    }
}

function Get-ObserverStatus {
    $inventory = Get-ProcessInventory
    $processCount = $inventory.Observers.Count
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue)
    if (!$listeners.Count) {
        return [pscustomobject]@{ Healthy = $false; Listener = $false; ProcessCount = $processCount; Snapshot = $null; Error = 'Observer port is not listening.' }
    }
    if (@($listeners | Where-Object { $_.LocalAddress -ne '127.0.0.1' }).Count) {
        return [pscustomobject]@{ Healthy = $false; Listener = $true; ProcessCount = $processCount; Snapshot = $null; Error = 'Observer port is not restricted to IPv4 loopback.' }
    }
    $owners = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
    if ($inventory.Observers.Count -ne 1 -or $owners.Count -ne 1 -or
        $inventory.Observers[0].Name -ine 'node.exe' -or
        ![string]::Equals($inventory.Observers[0].ExecutablePath, $node, [System.StringComparison]::OrdinalIgnoreCase) -or
        $inventory.Observers[0].ProcessId -ne $owners[0]) {
        return [pscustomobject]@{ Healthy = $false; Listener = $true; ProcessCount = $inventory.Observers.Count; Snapshot = $null; Error = 'Observer listener and unique observer process do not match.' }
    }
    try {
        $response = Invoke-RestMethod -Uri 'http://127.0.0.1:8790/api/agents' -TimeoutSec 4
        if (!$response.sampledAt -or $null -eq $response.agents -or $null -eq $response.population) {
            throw 'Observer response is missing its expected schema.'
        }
        return [pscustomobject]@{ Healthy = $true; Listener = $true; ProcessCount = 1; Snapshot = $response; Error = $null }
    } catch {
        return [pscustomobject]@{ Healthy = $false; Listener = $true; ProcessCount = 1; Snapshot = $null; Error = $_.Exception.Message }
    }
}

function Get-ProcessConflicts($Inventory) {
    $conflicts = @()
    if ($Inventory.OtherServers.Count -or $Inventory.DiagnosticProcesses.Count) {
        $conflicts += 'A non-production DayZ server or diagnostic process is running.'
    }
    if ($Inventory.OtherManagers.Count) {
        $conflicts += 'A different ServerManager.ps1 process is running.'
    }
    if ($Inventory.ProductionServers.Count -gt 1 -or $Inventory.Managers.Count -gt 1 -or $Inventory.Launchers.Count -gt 1) {
        $conflicts += ('Multiple production server, manager, or StartDayZ processes were detected (servers={0}, managers={1}, launchers={2}).' -f
            $Inventory.ProductionServers.Count, $Inventory.Managers.Count, $Inventory.Launchers.Count)
    }
    return $conflicts
}

function Assert-NoProcessConflicts($Inventory) {
    $conflicts = @(Get-ProcessConflicts $Inventory)
    if ($conflicts.Count) {
        throw ($conflicts -join ' ')
    }
}

function Invoke-PlayerQuery {
    $output = @(& $node $queryScript 2>$null)
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0 -or $output.Count -ne 1 -or [string]$output[0] -notmatch '^\d+$') {
        return [pscustomobject]@{ Ready = $false; Players = $null }
    }
    return [pscustomobject]@{ Ready = $true; Players = [int]$output[0] }
}

function Wait-ProductionReady($IdentityMap, [int]$TimeoutSeconds) {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $lastQueryAt = [DateTime]::MinValue
    $playerQuery = [pscustomobject]@{ Ready = $false; Players = $null }
    $previousSequence = @{}
    $advanced = @{}
    while ([DateTime]::UtcNow -lt $deadline) {
        $inventory = Get-ProcessInventory
        Assert-NoProcessConflicts $inventory
        if ($inventory.ProductionServers.Count -gt 1) {
            throw 'More than one production DayZ server process appeared during startup.'
        }
        if (!$inventory.ProductionServers.Count -and !$inventory.Managers.Count -and
            $script:managerStartupDeadline -ne [DateTime]::MinValue -and [DateTime]::UtcNow -gt $script:managerStartupDeadline) {
            throw 'The authorized StartDayZ launch did not produce a running server manager.'
        }
        if ($inventory.ProductionServers.Count -eq 1) {
            $serverPid = $inventory.ProductionServers[0].ProcessId
            $commandLine = [string]$inventory.ProductionServers[0].CommandLine
            $requiredArguments = @(
                '-config=serverDZ.cfg',
                '-port=2302',
                '-profiles=profiles',
                '-BEpath=battleye',
                $script:expectedProductionMods,
                '-serverMod=@RZ_AsteroidEvent;@ShipEvents;@IsuSurvivor'
            )
            foreach ($argument in $requiredArguments) {
                if ($commandLine.IndexOf($argument, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
                    throw 'The running production server arguments do not match the reviewed launcher configuration.'
                }
            }
            $gamePort = @(Get-NetUDPEndpoint -LocalPort 2302 -ErrorAction SilentlyContinue |
                Where-Object { $_.OwningProcess -eq $serverPid })
            if ($gamePort.Count -and ([DateTime]::UtcNow - $lastQueryAt).TotalSeconds -ge 5) {
                $playerQuery = Invoke-PlayerQuery
                $lastQueryAt = [DateTime]::UtcNow
            }
            if ($gamePort.Count -and $playerQuery.Ready) {
                foreach ($slot in @('viktor', 'birgit', 'hanna')) {
                    $state = Get-BridgeState $slot
                    if ($state -and $state.AgeSeconds -lt 15) {
                        if ($previousSequence.ContainsKey($slot) -and $state.Sequence -gt $previousSequence[$slot]) {
                            $advanced[$slot] = $true
                        }
                        $previousSequence[$slot] = $state.Sequence
                    }
                }
                if ($advanced.Count -eq 3) {
                    return [pscustomobject]@{
                        Ready = $true
                        ProcessId = $serverPid
                        GamePortOwned = $true
                        PlayerQuerySucceeded = $true
                        ConnectedPlayers = $playerQuery.Players
                        FreshAnchorHeartbeats = 3
                    }
                }
            }
        }
        Start-Sleep -Seconds 2
    }
    throw 'Production readiness timed out before the server query and advancing fresh anchor heartbeats were both confirmed.'
}

function Start-ProductionIfAuthorized($Inventory) {
    if ($Inventory.ProductionServers.Count -eq 1 -or $Inventory.Managers.Count -eq 1) {
        return $false
    }
    if ($Inventory.Launchers.Count -eq 1) {
        throw 'A StartDayZ wrapper exists without its expected manager; refusing to create another launcher.'
    }
    if (!$AuthorizeProductionStart) {
        throw 'Production is offline. Pass AuthorizeProductionStart only after separate owner authorization.'
    }
    $argumentLine = '/c ""' + $startBat + '""'
    $null = Start-Process -FilePath $env:ComSpec -ArgumentList $argumentLine -WorkingDirectory $serverRoot -PassThru
    $script:managerStartupDeadline = [DateTime]::UtcNow.AddSeconds(20)
    return $true
}

function Assert-StartupPreflight($Inventory, $Routes, $Primary, $Fallback, $Observer) {
    if (!$Inventory.ProductionServers.Count -and !$Inventory.Managers.Count -and !$AuthorizeProductionStart) {
        throw 'Production is offline. Pass AuthorizeProductionStart only after separate owner authorization.'
    }
    if (($Primary.Required -and !$Primary.Healthy) -or !$Fallback.Healthy) {
        if (!$AuthorizeInferenceStartup) {
            throw 'A configured Qwen route is unhealthy and inference startup is not authorized; production was not started.'
        }
        if (!$Fallback.Healthy) {
            if ($Fallback.Listener -or $Fallback.ProcessCount -gt 0) {
                throw 'Fallback process or port exists but is unhealthy; refusing a duplicate.'
            }
            $check = (& $fallbackLauncher -Check | ConvertFrom-Json)
            if (!$check.Ready -and !$check.AlreadyRunning) {
                throw ('Fallback startup preflight refused: ' + (@($check.Blockers) -join '; '))
            }
        }
        if ($Primary.Required -and !$Primary.Healthy) {
            if ($Primary.Listener -or $Primary.ProcessCount -gt 0) {
                throw 'Primary process or port exists but is unhealthy; refusing a duplicate.'
            }
            $check = (& $primaryLauncher -Check -Slots 2 | ConvertFrom-Json)
            if (!$check.ReadyToLaunch) {
                throw ('Primary startup preflight refused: ' + (@($check.Blockers) -join '; '))
            }
        }
    }
    if (!$Observer.Healthy) {
        if ($Observer.Listener -or $Observer.ProcessCount -gt 0) {
            throw 'An observer process or listener exists but is not healthy; refusing a duplicate.'
        }
        if (!$AuthorizeObserverStartup) {
            throw 'Observer startup is required for full recovery but is not authorized.'
        }
    }
    if ($AuthorizeSurvivorRecovery) {
        if ($Inventory.Planners.Count -gt 1) {
            throw 'Multiple world population planners are running; refusing to choose or add another.'
        }
        if ($Inventory.Planners.Count -eq 1) {
            $process = $Inventory.Planners[0]
            if ($process.Name -ine 'node.exe' -or
                ![string]::Equals($process.ExecutablePath, $node, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw 'The existing planner is not running under the reviewed Node executable.'
            }
            if ($process.CommandLine -notmatch '--apply' -or $process.CommandLine -notmatch '--target=30') {
                throw 'An existing planner has unexpected arguments; production was not started.'
            }
            if ($process.CommandLine -notmatch [regex]::Escape($plannerScript) -and
                $ConfirmExistingPlannerPid -ne $process.ProcessId) {
                throw ('Existing planner PID ' + $process.ProcessId + ' uses a relative script path. Confirm its authoritative checkout, then pass ConfirmExistingPlannerPid.')
            }
        }
    }
}

function Ensure-Inference($Routes) {
    $fallback = Get-ModelStatus $Routes.Fallback.Endpoint $Routes.Fallback.Model $Routes.Fallback.Executable
    $primary = Get-PrimaryModelStatus $Routes
    if ((!$fallback.Healthy -or ($primary.Required -and !$primary.Healthy)) -and !$AuthorizeInferenceStartup) {
        throw 'A required Qwen route is unhealthy. AuthorizeInferenceStartup is required to start a missing route.'
    }
    if (!$fallback.Healthy) {
        if ($fallback.Listener -or $fallback.ProcessCount -gt 0) {
            throw 'Fallback port is occupied by an unhealthy or unexpected service; refusing to replace it.'
        }
        $check = (& $fallbackLauncher -Check | ConvertFrom-Json)
        if (!$check.Ready -and !$check.AlreadyRunning) {
            throw ('Fallback startup preflight refused: ' + (@($check.Blockers) -join '; '))
        }
        $null = & $fallbackLauncher
        $fallback = Get-ModelStatus $Routes.Fallback.Endpoint $Routes.Fallback.Model $Routes.Fallback.Executable
    }
    if ($primary.Required -and !$primary.Healthy) {
        if ($primary.Listener -or $primary.ProcessCount -gt 0) {
            throw 'Primary port is occupied by an unhealthy or unexpected service; refusing to replace it.'
        }
        $check = (& $primaryLauncher -Check -Slots 2 | ConvertFrom-Json)
        if (!$check.ReadyToLaunch) {
            throw ('Primary startup preflight refused: ' + (@($check.Blockers) -join '; '))
        }
        $null = & $primaryLauncher -Slots 2
        $primary = Get-PrimaryModelStatus $Routes
    }
    if (!$fallback.Healthy -or ($primary.Required -and !$primary.Healthy)) {
        throw 'A required Qwen route failed a health or model identity check.'
    }
    return [pscustomobject]@{
        Mode = $Routes.Mode
        Primary = $primary
        Fallback = $fallback
    }
}

function Ensure-Observer {
    $status = Get-ObserverStatus
    if ($status.Healthy) {
        return $status
    }
    if ($status.Listener -or $status.ProcessCount -gt 0) {
        throw 'Observer port is occupied by an unhealthy or unexpected service.'
    }
    if (!$AuthorizeObserverStartup) {
        throw 'The observer is not healthy. AuthorizeObserverStartup is required to start it.'
    }
    $previousTarget = $env:SGC_OBSERVER_TARGET
    $env:SGC_OBSERVER_TARGET = '30'
    try {
        $null = Start-Process -FilePath $node -ArgumentList ('"' + $observerScript + '"') -WorkingDirectory $project -PassThru
    } finally {
        if ($null -eq $previousTarget) {
            Remove-Item Env:\SGC_OBSERVER_TARGET -ErrorAction SilentlyContinue
        } else {
            $env:SGC_OBSERVER_TARGET = $previousTarget
        }
    }
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Start-Sleep -Seconds 1
        $status = Get-ObserverStatus
        if ($status.Healthy) {
            return $status
        }
    }
    throw 'The observer did not become healthy on loopback port 8790.'
}

function Ensure-Planner($Inventory) {
    if ($Inventory.Planners.Count -gt 1) {
        throw 'Multiple world population planners are running; refusing to add or select another.'
    }
    if ($Inventory.Planners.Count -eq 1) {
        $process = $Inventory.Planners[0]
        if ($process.Name -ine 'node.exe' -or
            ![string]::Equals($process.ExecutablePath, $node, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw 'The existing planner is not running under the reviewed Node executable.'
        }
        if ($process.CommandLine -notmatch '--apply' -or $process.CommandLine -notmatch '--target=30') {
            throw 'An existing world population planner has unexpected arguments; refusing a second planner.'
        }
        $absoluteScriptKnown = $process.CommandLine -match [regex]::Escape($plannerScript)
        if (!$absoluteScriptKnown -and $ConfirmExistingPlannerPid -ne $process.ProcessId) {
            throw ('Existing planner PID ' + $process.ProcessId + ' uses a relative script path. Confirm its authoritative checkout, then pass ConfirmExistingPlannerPid.')
        }
        return [pscustomobject]@{ Started = $false; ProcessId = $process.ProcessId; Reused = $true }
    }
    if (!$AuthorizeSurvivorRecovery) {
        throw 'The planner is not running. AuthorizeSurvivorRecovery is required to start target-30 persistent recovery.'
    }
    if ($env:SGC_REASONING_MODE -and $env:SGC_REASONING_MODE -cne (Get-ConfiguredModelRoutes).Mode) {
        throw 'SGC_REASONING_MODE would override the reviewed planner configuration.'
    }
    $null = Start-Process -FilePath $node -ArgumentList ('"' + $plannerScript + '" --apply --target=30') -WorkingDirectory $plannerRoot -WindowStyle Hidden -PassThru
    Start-Sleep -Seconds 2
    $after = Get-ProcessInventory
    if ($after.Planners.Count -ne 1 -or $after.Planners[0].CommandLine -notmatch [regex]::Escape($plannerScript) -or
        $after.Planners[0].CommandLine -notmatch '--apply' -or $after.Planners[0].CommandLine -notmatch '--target=30') {
        throw 'The authorized target-30 planner did not start as a unique process from the reviewed project path.'
    }
    return [pscustomobject]@{ Started = $true; ProcessId = $after.Planners[0].ProcessId; Reused = $false }
}

function Get-Activity($Agent) {
    $action = [string]$Agent.command.action
    $status = [string]$Agent.command.status
    $activeCommand = ![string]::IsNullOrWhiteSpace($action) -and $action -ne 'idle' -and $status -in @('running', 'done', 'pending')
    $activeGoal = $Agent.goalPlan.status -eq 'active'
    return [pscustomobject]@{
        Meaningful = ($activeCommand -or $activeGoal)
        Action = $action
        GoalActive = $activeGoal
    }
}

function Observe-Population($IdentityMap, [int]$Count, [int]$IntervalSeconds) {
    $activitySeen = @{}
    $actionCounts = @{}
    $observations = @()
    for ($observation = 1; $observation -le $Count; $observation++) {
        if ($observation -gt 1) {
            Start-Sleep -Seconds $IntervalSeconds
        }
        $observer = Get-ObserverStatus
        if (!$observer.Healthy) {
            throw 'Observer became unhealthy during population verification.'
        }
        $observerAge = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [double]$observer.Snapshot.sampledAt) / 1000
        if ($observerAge -gt 6) {
            throw 'Observer sample is stale; refusing to count it as a live measurement.'
        }
        $agentsBySlot = @{}
        foreach ($agent in $observer.Snapshot.agents) {
            if ($agent.slot) {
                $agentsBySlot[[string]$agent.slot] = $agent
            }
        }
        $inventory = Get-BridgeInventory $IdentityMap
        if ($inventory.Present -ne 30 -or $inventory.Fresh -ne 30 -or $inventory.Alive -ne 30 -or
            $inventory.Spawned -ne 30 -or $inventory.IdentityMatches -ne 30) {
            throw ('Roster check failed: expected 30 fresh, living, spawned identities; found present={0}, fresh={1}, alive={2}, spawned={3}, identityMatches={4}, deceased={5}.' -f
                $inventory.Present, $inventory.Fresh, $inventory.Alive, $inventory.Spawned, $inventory.IdentityMatches, $inventory.Deceased)
        }
        $liveObserved = 0
        $virtualCandidates = 0
        $reduced = 0
        foreach ($slot in $slots) {
            if (!$agentsBySlot.ContainsKey($slot)) {
                throw "Observer omitted expected survivor slot $slot."
            }
            $agent = $agentsBySlot[$slot]
            if (!$agent.live -or !$agent.fresh) {
                throw "Observer did not confirm a fresh live actor for slot $slot."
            }
            $liveObserved++
            if ($agent.simulation.virtualCandidate) { $virtualCandidates++ }
            if ($agent.simulation.tier -eq 'reduced') { $reduced++ }
            $activity = Get-Activity $agent
            if ($activity.Meaningful) { $activitySeen[$slot] = $true }
            if ($activity.Action) {
                if (!$actionCounts.ContainsKey($activity.Action)) { $actionCounts[$activity.Action] = 0 }
                $actionCounts[$activity.Action]++
            }
        }
        $observations += [pscustomobject]@{
            Number = $observation
            SampledAt = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$observer.Snapshot.sampledAt).UtcDateTime.ToString('o')
            Active = $liveObserved
            Fresh = $inventory.Fresh
            Alive = $inventory.Alive
            Spawned = $inventory.Spawned
            Reduced = $reduced
            VirtualCandidates = $virtualCandidates
            Virtualized = 'not exposed by the current bridge; candidates are not counted as virtualized'
            ClanCount = [int]$observer.Snapshot.population.clans
            ExpeditionCount = [int]$observer.Snapshot.population.expeditions
            ConfirmedConstructionSteps = [int](($observer.Snapshot.projects | ForEach-Object { @($_.confirmedConstruction).Count } | Measure-Object -Sum).Sum)
        }
    }
    $inactiveActivities = @($slots | Where-Object { !$activitySeen.ContainsKey($_) })
    if ($inactiveActivities.Count) {
        throw ('Meaningful command or active goal evidence was not observed for every survivor: ' + ($inactiveActivities -join ', '))
    }
    return [pscustomobject]@{
        Observations = $observations
        UniqueActions = $actionCounts
        MeaningfulActivitySlots = $activitySeen.Count
        ActivityGaps = $inactiveActivities
        PhysicalPopulation = 30
        VirtualizedPopulation = 'not reported by the current bridge schema'
    }
}

function Invoke-SgcProductionController {
    $identityMap = Assert-ReviewedInstallation
    $routes = Get-ConfiguredModelRoutes
    $processInventory = Get-ProcessInventory
    $processConflicts = @(Get-ProcessConflicts $processInventory)
    $fallbackStatus = Get-ModelStatus $routes.Fallback.Endpoint $routes.Fallback.Model $routes.Fallback.Executable
    $primaryStatus = Get-PrimaryModelStatus $routes
    $observerStatus = Get-ObserverStatus
    $bridgeInventory = Get-BridgeInventory $identityMap
    $plannerStatus = @($processInventory.Planners | ForEach-Object {
        [pscustomobject]@{
            ProcessId = $_.ProcessId
            Target30 = ($_.CommandLine -match '--target=30')
            Apply = ($_.CommandLine -match '--apply')
            AbsoluteScriptPath = ($_.CommandLine -match [regex]::Escape($plannerScript))
            ConfirmationRequired = ($_.CommandLine -notmatch [regex]::Escape($plannerScript))
        }
    })

    if ($CheckOnly) {
        $serverStartedUtc = $null
        if ($processInventory.ProductionServers.Count -eq 1 -and $processInventory.ProductionServers[0].CreationDate) {
            $serverStartedUtc = $processInventory.ProductionServers[0].CreationDate.ToUniversalTime()
        }
        $lifecycle = Get-BridgeLifecycleSummary $bridgeInventory.States $serverStartedUtc
        [pscustomobject]@{
            Mode = 'check-only'
            Production = [pscustomobject]@{
                Running = ($processInventory.ProductionServers.Count -eq 1)
                ManagerRunning = ($processInventory.Managers.Count -eq 1)
                StartDayZLauncherCount = $processInventory.Launchers.Count
                ProcessConflicts = $processConflicts
                PlayerQuery = 'skipped; check-only never requires or sends a production player query'
                LaunchAuthorizationRequiredIfOffline = $true
            }
            Installation = [pscustomobject]@{
                StartDayZSHA256 = $reviewedHashes.StartDayZ
                ServerManagerSHA256 = $reviewedHashes.ServerManager
                ServerConfigSHA256 = $reviewedHashes.ServerConfig
                InstalledPboSHA256 = $reviewedHashes.InstalledPbo
                PlannerManifestSHA256 = $reviewedHashes.PlannerManifest
                Target = 30
                Mission = 'empty.deerisle'
            }
            Inference = [pscustomobject]@{ Mode = $routes.Mode; Primary = $primaryStatus; Fallback = $fallbackStatus }
            Observer = [pscustomobject]@{
                Healthy = $observerStatus.Healthy
                Listener = $observerStatus.Listener
                Error = $observerStatus.Error
                Active = if ($observerStatus.Snapshot) { $observerStatus.Snapshot.population.active } else { $null }
                SampledAt = if ($observerStatus.Snapshot) { $observerStatus.Snapshot.sampledAt } else { $null }
            }
            Planner = $plannerStatus
            SnapshotInventory = [pscustomobject]@{
                Expected = 30
                Present = $bridgeInventory.Present
                Fresh = $bridgeInventory.Fresh
                Alive = $bridgeInventory.Alive
                Spawned = $bridgeInventory.Spawned
                Deceased = $bridgeInventory.Deceased
                IdentityMatches = $bridgeInventory.IdentityMatches
                Current = $lifecycle.Current
                Historical = $lifecycle.Historical
                Note = 'Current snapshots require a confirmed server start and an age under 15 seconds. VirtualCandidates counts diagnostic flags among current living spawned actors.'
            }
            NoProductionActionTaken = $true
        } | ConvertTo-Json -Depth 8
        return
    }

    Assert-NoProcessConflicts $processInventory
    Assert-StartupPreflight $processInventory $routes $primaryStatus $fallbackStatus $observerStatus
    $startedProduction = Start-ProductionIfAuthorized $processInventory
    $readiness = Wait-ProductionReady $identityMap $StartupTimeoutSeconds
    $inferenceStatus = Ensure-Inference $routes
    $observerStatus = Ensure-Observer
    $recovery = $null
    $population = $null
    if ($AuthorizeSurvivorRecovery) {
        $processInventory = Get-ProcessInventory
        $recovery = Ensure-Planner $processInventory
        $population = Observe-Population $identityMap $ObservationCount $ObservationIntervalSeconds
    }

    [pscustomobject]@{
        Mode = 'authorized-production-startup'
        ProductionStarted = $startedProduction
        Readiness = $readiness
        Inference = $inferenceStatus
        ObserverHealthy = $observerStatus.Healthy
        Recovery = $recovery
        Population = $population
        InstalledPboSHA256 = $reviewedHashes.InstalledPbo
        ProductionDataReset = $false
    } | ConvertTo-Json -Depth 8
}

$startupMutex = [System.Threading.Mutex]::new($false, 'Local\SGCProductionStartup')
$startupMutexHeld = $false
try {
    try {
        $startupMutexHeld = $startupMutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $startupMutexHeld = $true
    }
    if (!$startupMutexHeld) {
        throw 'Another SGC production startup/recovery controller is active.'
    }
    Invoke-SgcProductionController
} finally {
    if ($startupMutexHeld) {
        $startupMutex.ReleaseMutex()
    }
    $startupMutex.Dispose()
}
