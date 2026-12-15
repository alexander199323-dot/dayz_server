param(
    [Parameter(Mandatory)]
    [string]$Profile,
    [ValidateSet('handoff', 'clan-delivery', 'saw', 'rags', 'pile', 'harvest', 'settlement-hq', 'survival')]
    [string[]]$Case = @('handoff', 'saw', 'rags', 'pile'),
    [double]$SpawnX = [double]::NaN,
    [double]$SpawnZ = [double]::NaN,
    [switch]$RequireConstructionProof
)

$ErrorActionPreference = 'Stop'
$isolated = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../build/sgc-test')).Path
$profileDir = Get-Item -LiteralPath $Profile
$bridge = Get-Item -LiteralPath (Join-Path $profileDir.FullName 'IsuSurvivor')
$isProfileLink = $profileDir.Attributes -band [IO.FileAttributes]::ReparsePoint
$isBridgeLink = $bridge.Attributes -band [IO.FileAttributes]::ReparsePoint
if ($profileDir.Parent.FullName -ne $isolated -or $profileDir.Name -notlike 'profiles-*' -or $isProfileLink -or $isBridgeLink) {
    throw 'The test requires a separate, local profile under build/sgc-test.'
}
$isolatedPath = Join-Path $isolated 'DayZServer_x64.exe'
$control = $profileDir.Name -like 'profiles-diag-control-*'
$survivalControl = $profileDir.Name -like 'profiles-diag-control-survival-*'
if ($control) {
    $diag = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../../DayZ/DayZDiag_x64.exe')).Path
    $storageName = $profileDir.Name -replace '^profiles-', 'storage-'
    $storage = Get-Item -LiteralPath (Join-Path $isolated $storageName)
    $missionName = if ($survivalControl) {
        'sgcSurvival.chernarusplus'
    } elseif ($profileDir.Name -like 'profiles-diag-control-light-*') {
        'sgcResource.chernarusplus'
    } else {
        'dayzOffline.chernarusplus'
    }
    $mission = Get-Item -LiteralPath (Join-Path $isolated ('mpmissions/' + $missionName))
    foreach ($directory in @($storage, $mission)) {
        if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'The diagnostic fixture requires separate local storage and mission files.'
        }
    }
    $running = @(Get-CimInstance Win32_Process -Filter "Name='DayZDiag_x64.exe'" | Where-Object {
        $_.ExecutablePath -eq $diag -and $_.CommandLine -match '\s-server\s' -and
        $_.CommandLine.Contains('"-profiles=' + $profileDir.FullName + '"') -and
        $_.CommandLine.Contains('"-storage=' + $storage.FullName + '"') -and
        $_.CommandLine.Contains('"-mission=' + $mission.FullName + '"')
    })
} else {
    $running = @(Get-CimInstance Win32_Process -Filter "Name='DayZServer_x64.exe'" | Where-Object {
        $_.ExecutablePath -eq $isolatedPath -and $_.CommandLine -like ('*' + $profileDir.Name + '*')
    })
}
if ($running.Count -ne 1) { throw 'The matching isolated DayZ process is unavailable.' }
$isolatedPid = $running[0].ProcessId

function Assert-ResourceFixtureIsolation {
    if (Get-Process -Name DayZServer_x64 -ErrorAction SilentlyContinue | Where-Object {
        $_.Id -ne $isolatedPid -or $_.Path -ne $isolatedPath
    }) {
        throw 'Resource fixture refused: a live or unrecognized DayZ server is running.'
    }
}

Assert-ResourceFixtureIsolation

if ($Case -contains 'settlement-hq') {
    if (!$control -or !$running[0].CommandLine.Contains('@BS Base Building') -or
        !(Test-Path -LiteralPath (Join-Path $bridge.FullName 'sgc-bs-foundation.txt') -PathType Leaf)) {
        throw 'The headquarters case requires BS Base Building and the placement flag in the isolated diagnostic profile.'
    }
}
if (($Case -contains 'survival') -and (!$survivalControl -or
    !(Test-Path -LiteralPath (Join-Path $bridge.FullName 'sgc-survival-fixture.txt') -PathType Leaf))) {
    throw 'The survival case requires the isolated survival mission and profile flag.'
}
if (($Case -contains 'clan-delivery') -and (!$control -or $Case.Count -ne 1)) {
    throw 'Run clan-delivery separately on a diagnostic control profile so its actors can start apart.'
}
$heartbeat = Get-Item -LiteralPath (Join-Path $bridge.FullName 'state_viktor.json')
if ((New-TimeSpan -Start $heartbeat.LastWriteTime).TotalSeconds -gt 8) {
    throw 'The isolated bridge has no recent heartbeat.'
}

function Read-FixtureState([string]$Slot) {
    $path = Join-Path $bridge.FullName "state_$Slot.json"
    if (Test-Path -LiteralPath $path) {
        try { return (Get-Content -LiteralPath $path -Raw | ConvertFrom-Json) } catch { return $null }
    }
    return $null
}

function Invoke-FixtureAction([string]$Slot, [string]$Action, [hashtable]$Fields = @{}, [int]$Timeout = 32) {
    Assert-ResourceFixtureIsolation
    $id = 'resource-fixture-' + [guid]::NewGuid().ToString('N')
    $command = @{ id = $id; action = $Action; text = ''; x = 0; y = 0; z = 0 }
    foreach ($key in $Fields.Keys) { $command[$key] = $Fields[$key] }
    $mailbox = Join-Path $bridge.FullName "commands_$Slot.json"
    if (Test-Path -LiteralPath $mailbox) { throw "The fixture mailbox is occupied for $Slot." }
    $temporary = Join-Path $bridge.FullName "$id.tmp"
    [IO.File]::WriteAllText($temporary, (@{ commands = @($command) } | ConvertTo-Json -Depth 4 -Compress))
    Move-Item -LiteralPath $temporary -Destination $mailbox
    foreach ($attempt in 1..$Timeout) {
        Start-Sleep -Seconds 1
        Assert-ResourceFixtureIsolation
        $state = Read-FixtureState $Slot
        if ($state.command.id -eq $id -and $state.command.status -in @('done', 'failed')) { return $state }
    }
    throw "The fixture did not receive a matching $Action receipt."
}

function Measure-HeldQuantity([object]$State, [string]$ClassName) {
    return [double]($State.inventory | Where-Object classname -eq $ClassName | Measure-Object quantity -Sum).Sum
}

function Measure-ActorDistance($First, $Second) {
    if (!$First.npc.alive -or !$Second.npc.alive) { throw 'Both fixture actors must be alive.' }
    $dx = $First.npc.pos_x - $Second.npc.pos_x
    $dy = $First.npc.pos_y - $Second.npc.pos_y
    $dz = $First.npc.pos_z - $Second.npc.pos_z
    return [math]::Sqrt($dx * $dx + $dy * $dy + $dz * $dz)
}

function Invoke-RequiredAction([string]$Slot, [string]$Action, [hashtable]$Fields = @{}, [int]$Timeout = 32) {
    $result = Invoke-FixtureAction $Slot $Action $Fields $Timeout
    if ($result.command.status -ne 'done') { throw $result.command.detail }
    return $result
}

function Invoke-SurvivalVerification([hashtable]$Evidence) {
    $verifier = Join-Path $PSScriptRoot 'fixtures/verify_sgc_survival.mjs'
    $result = $Evidence | ConvertTo-Json -Depth 14 -Compress | & node $verifier
    if ($LASTEXITCODE) { throw 'The survival decision or recovery did not match the native observations.' }
    return $result | ConvertFrom-Json
}

$donor = 'sgcworld46'
$recipient = 'sgcworld47'
$x = if ($control) { 6199.78 } else { 3880.17 }
$z = if ($control) { 2241.81 } else { 6791.46 }
if ([double]::IsNaN($SpawnX) -ne [double]::IsNaN($SpawnZ)) { throw 'Specify both fixture spawn coordinates.' }
if (![double]::IsNaN($SpawnX)) { $x = $SpawnX; $z = $SpawnZ }
$spacing = if ($Case -contains 'clan-delivery') { 10 } else { 1.4 }
foreach ($index in 0..1) {
    $slot = @($donor, $recipient)[$index]
    if ((Read-FixtureState $slot).npc.spawned) {
        throw 'Use fresh fixture slots in a new isolated profile.'
    }
    $spawn = Invoke-RequiredAction $slot 'spawn' @{
        x = $x + $spacing * $index; z = $z; text = "Resource fixture $index"
        faction = 'raiders'; target = 'sgc-squad-1'; count = 1
    }
    if ($index -eq 0) {
        $x = $spawn.npc.pos_x
        $z = $spawn.npc.pos_z
    }
}

$failed = 0
foreach ($scenario in $Case) {
    try {
        $extra = @{}
        switch ($scenario) {
            { $_ -in 'handoff', 'clan-delivery' } {
                $before = Invoke-RequiredAction $donor 'give_item' @{ text = 'Nail' }
                $expected = Measure-HeldQuantity $before 'Nail'
                if ($expected -le 0) { throw 'The fixture donor has no nail stack in inventory.' }
                $receivingBefore = Read-FixtureState $recipient
                if ($scenario -eq 'clan-delivery') {
                    $startingDistance = Measure-ActorDistance $before $receivingBefore
                    if ($startingDistance -le 2 -or $startingDistance -gt 18) {
                        throw 'The fixture actors must start between handoff and approach range.'
                    }
                    $refusal = Invoke-FixtureAction $donor 'sgc_transfer_clan_material' @{ text = 'Nail'; target = $recipient }
                    if ($refusal.command.status -ne 'failed' -or (Measure-HeldQuantity $refusal 'Nail') -ne $expected) {
                        throw 'The out-of-range handoff changed the donor inventory.'
                    }
                    $arrival = Invoke-RequiredAction $donor 'move_to' @{ text = 'sgc_handoff_approach'; target = $recipient } 52
                    $finalDistance = Measure-ActorDistance $arrival (Read-FixtureState $recipient)
                    if ($finalDistance -gt 2 -or (Measure-HeldQuantity $arrival 'Nail') -ne $expected) {
                        throw 'The approach did not bring the original stack into native handoff range.'
                    }
                    $extra = @{ ApproachReceipt = $arrival.command.id; OutOfRangeReceipt = $refusal.command.id
                        RangeBefore = $startingDistance; RangeAfter = $finalDistance; Quantity = $expected }
                }
                $after = Invoke-RequiredAction $donor 'sgc_transfer_clan_material' @{ text = 'Nail'; target = $recipient }
                Start-Sleep -Seconds 2
                $receivingAfter = Read-FixtureState $recipient
                $sent = (Measure-HeldQuantity $before 'Nail') - (Measure-HeldQuantity $after 'Nail')
                $received = (Measure-HeldQuantity $receivingAfter 'Nail') - (Measure-HeldQuantity $receivingBefore 'Nail')
                if ($sent -ne $expected -or $received -ne $expected) {
                    throw 'The native handoff failed inventory conservation.'
                }
            }
            'saw' {
                $withLog = Invoke-RequiredAction $donor 'give_item' @{ text = 'WoodenLog' }
                if ((Measure-HeldQuantity $withLog 'WoodenLog') -le 0) {
                    $null = Invoke-RequiredAction $donor 'pickup' @{ text = 'WoodenLog' }
                }
                $before = Invoke-RequiredAction $donor 'give_item' @{ text = 'HandSaw' }
                if ($before.inventory.classname -notcontains 'HandSaw' -or
                    (Measure-HeldQuantity $before 'WoodenLog') -le 0) {
                    throw 'Sawing fixture requires a real log and saw in the donor inventory.'
                }
                $after = Invoke-RequiredAction $donor 'sgc_saw_planks'
                $logsUsed = (Measure-HeldQuantity $before 'WoodenLog') - (Measure-HeldQuantity $after 'WoodenLog')
                $toolBefore = $before.inventory | Where-Object classname -eq 'HandSaw'
                $toolAfter = $after.inventory | Where-Object classname -eq 'HandSaw'
                if ($logsUsed -ne 1 -or $toolAfter.health -ge $toolBefore.health -or
                    $after.command.detail -notmatch 'four ground planks') {
                    throw 'Sawing did not confirm one consumed log and four new planks.'
                }
            }
            'rags' {
                $null = Invoke-RequiredAction $recipient 'give_item' @{ text = 'Flashlight' }
                $holding = Invoke-RequiredAction $recipient 'equip' @{ text = 'Flashlight' }
                if ($holding.npc.in_hands -ne 'Flashlight') {
                    throw 'The fixture needs an unrelated item in the recipient hands before crafting.'
                }
                $null = Invoke-RequiredAction $recipient 'give_item' @{ text = 'KitchenKnife' }
                $before = Invoke-RequiredAction $recipient 'give_item' @{ text = 'TShirt_Blue' }
                $after = Invoke-RequiredAction $recipient 'sgc_cut_spare_rags' @{ text = 'TShirt_Blue'; target = 'KitchenKnife' }
                $knifeBefore = $before.inventory | Where-Object classname -eq 'KitchenKnife'
                $knifeAfter = $after.inventory | Where-Object classname -eq 'KitchenKnife'
                if ($before.inventory.classname -notcontains 'TShirt_Blue' -or $after.inventory.classname -contains 'TShirt_Blue' -or
                    $after.inventory.classname -notcontains 'Flashlight' -or $after.npc.in_hands -ne 'KitchenKnife' -or
                    $knifeAfter.health -ge $knifeBefore.health -or $after.command.detail -notmatch 'ground rag quantity \d+') {
                    throw 'Rag crafting did not confirm garment consumption, tool wear and output.'
                }
            }
            'pile' {
                if ((Read-FixtureState $donor).inventory.classname -notcontains 'HandSaw') {
                    $null = Invoke-RequiredAction $donor 'give_item' @{ text = 'HandSaw' }
                }
                $before = Invoke-RequiredAction $donor 'spawn_item' @{ text = 'PileOfWoodenPlanks' }
                $stockBefore = $before.nearby | Where-Object classname -eq 'PileOfWoodenPlanks' | Select-Object -First 1
                if (!$stockBefore -or $stockBefore.resource_quantity -lt 6) {
                    throw 'The isolated fixture did not observe a stocked plank pile.'
                }
                $after = Invoke-RequiredAction $donor 'sgc_salvage_local_planks'
                $output = [regex]::Match($after.command.detail, '^Native plank pile sawed (\d+(?:\.\d+)?) planks with matching stock loss and tool wear$')
                if (!$output.Success) { throw 'The native plank pile receipt did not contain a produced quantity.' }
                $produced = [double]::Parse($output.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture)
                $sawBefore = $before.inventory | Where-Object classname -eq 'HandSaw' | Select-Object -First 1
                $confirmed = $false
                for ($sample = 0; $sample -lt 5; $sample++) {
                    $observation = Read-FixtureState $donor
                    $stockAfter = $observation.nearby | Where-Object classname -eq 'PileOfWoodenPlanks' | Select-Object -First 1
                    $sawAfter = $observation.inventory | Where-Object classname -eq 'HandSaw' | Select-Object -First 1
                    $stockLoss = $stockBefore.resource_quantity - $stockAfter.resource_quantity
                    if ($observation.command.id -eq $after.command.id -and $stockAfter -and $stockLoss -ge 3 -and
                        $sawAfter -and $sawAfter.health -lt $sawBefore.health -and
                        $observation.nearby.classname -contains 'WoodenPlank' -and $produced -eq $stockLoss) {
                        $confirmed = $true
                        break
                    }
                    Start-Sleep -Seconds 1
                }
                if (!$confirmed) {
                    throw "Plank pile evidence disagreed with the receipt. Observed stock loss $stockLoss, saw health before $($sawBefore.health) and after $($sawAfter.health)."
                }
            }
            'harvest' {
                $backpack = Invoke-RequiredAction $recipient 'give_item' @{ text = 'TaloonBag_Green' }
                if (!($backpack.inventory | Where-Object { $_.classname -eq 'TaloonBag_Green' -and $_.worn })) {
                    $backpack = Invoke-RequiredAction $recipient 'wear' @{ text = 'TaloonBag_Green' }
                }
                if (!($backpack.inventory | Where-Object { $_.classname -eq 'TaloonBag_Green' -and $_.worn })) {
                    throw 'The timber fixture needs a backpack to stow the hatchet while carrying a log.'
                }
                $before = Invoke-RequiredAction $recipient 'give_item' @{ text = 'Hatchet' }
                $tree = $before.nearby | Where-Object kind -eq 'log_tree' | Sort-Object distance | Select-Object -First 1
                if (!$tree -or $tree.resource_quantity -le 0) { throw 'No standing log-producing tree was observed near the fixture start.' }
                $offsetX = $before.npc.pos_x - $tree.x
                $offsetZ = $before.npc.pos_z - $tree.z
                $horizontal = [math]::Sqrt($offsetX * $offsetX + $offsetZ * $offsetZ)
                if ($horizontal -gt 1.1) {
                    $fraction = 1.1 / $horizontal
                    $before = Invoke-RequiredAction $recipient 'move_to' @{
                        x = $tree.x + $offsetX * $fraction; z = $tree.z + $offsetZ * $fraction; text = 'sgc_timber_approach'
                    } 48
                    @{ Case = 'harvest-approach'; Status = 'confirmed'; Receipt = $before.command.id } | ConvertTo-Json -Compress
                }
                $axeBefore = $before.inventory | Where-Object classname -eq 'Hatchet' | Select-Object -First 1
                $heldBefore = Measure-HeldQuantity $before 'WoodenLog'
                $after = Invoke-RequiredAction $recipient 'sgc_harvest_local_logs' @{ x = $tree.x; z = $tree.z } 58
                $axeAfter = $after.inventory | Where-Object classname -eq 'Hatchet' | Select-Object -First 1
                if (!$axeBefore -or !$axeAfter -or $axeAfter.health -ge $axeBefore.health -or
                    $after.command.detail -notmatch '^Native harvest verified source use, tool wear and new ground WoodenLog x[1-9]' -or
                    $after.nearby.classname -notcontains 'WoodenLog') {
                    throw 'The harvest receipt did not match the observed wood and axe wear.'
                }
                $repeat = Invoke-FixtureAction $recipient 'sgc_harvest_local_logs' @{ x = $tree.x; z = $tree.z } 58
                $axeAfterRetry = $repeat.inventory | Where-Object classname -eq 'Hatchet' | Select-Object -First 1
                if ($repeat.command.status -ne 'failed' -or !$axeAfterRetry -or $axeAfterRetry.health -ne $axeAfter.health -or
                    @($after.nearby | Where-Object classname -eq 'WoodenLog').Count -ne
                    @($repeat.nearby | Where-Object classname -eq 'WoodenLog').Count) {
                    throw 'A second attempt at the depleted tree must leave both tool wear and log count unchanged.'
                }
                @{ Case = 'harvest-depletion'; Status = 'confirmed'; Receipt = $repeat.command.id; Detail = $repeat.command.detail } |
                    ConvertTo-Json -Compress
                $collected = Invoke-RequiredAction $recipient 'pickup' @{ text = 'WoodenLog' }
                if ((Measure-HeldQuantity $collected 'WoodenLog') -le $heldBefore -or
                    $collected.inventory.classname -notcontains 'Hatchet') {
                    throw 'Collecting the log must increase the carried quantity and retain the hatchet.'
                }
                @{ Case = 'harvest-pickup'; Status = 'confirmed'; Receipt = $collected.command.id; Detail = $collected.command.detail } |
                    ConvertTo-Json -Compress
                $beforeSaw = Invoke-RequiredAction $recipient 'give_item' @{ text = 'HandSaw' }
                $plankReceipt = Invoke-RequiredAction $recipient 'sgc_saw_planks'
                $sawBefore = $beforeSaw.inventory | Where-Object classname -eq 'HandSaw' | Select-Object -First 1
                $sawAfter = $plankReceipt.inventory | Where-Object classname -eq 'HandSaw' | Select-Object -First 1
                if ((Measure-HeldQuantity $beforeSaw 'WoodenLog') - (Measure-HeldQuantity $plankReceipt 'WoodenLog') -ne 1 -or
                    !$sawBefore -or !$sawAfter -or $sawAfter.health -ge $sawBefore.health) {
                    throw 'Sawing a collected log must consume one carried log and wear the saw.'
                }
                $planks = Invoke-RequiredAction $recipient 'pickup' @{ text = 'WoodenPlank' }
                if ((Measure-HeldQuantity $planks 'WoodenPlank') - (Measure-HeldQuantity $beforeSaw 'WoodenPlank') -ne 4 -or
                    $planks.inventory.classname -notcontains 'HandSaw' -or $planks.inventory.classname -notcontains 'Hatchet') {
                    throw 'The chain must collect four planks from a harvested log and retain both tools.'
                }
                @{ Case = 'harvest-to-planks'; Status = 'confirmed'; SawReceipt = $plankReceipt.command.id; Receipt = $planks.command.id } |
                    ConvertTo-Json -Compress
            }
            'settlement-hq' {
                $null = Invoke-RequiredAction $recipient 'give_item' @{ text = 'Paper' }
                $builder = Invoke-RequiredAction $recipient 'sgc_draw_bs_blueprint'
                if ($builder.inventory.classname -notcontains 'BSBB_Blueprint') { throw 'The fixture builder has no drawn BS blueprint.' }

                $supply = @{ x = $builder.npc.pos_x + 1; z = $builder.npc.pos_z }
                foreach ($material in @('WoodenPlank', 'Nail', 'MetalWire', 'MetalWire')) {
                    $null = Invoke-RequiredAction $recipient 'spawn_item' @{ text = $material; x = $supply.x; z = $supply.z }
                }
                $carrier = Read-FixtureState $donor
                $null = Invoke-RequiredAction $donor 'spawn_item' @{ text = 'MetalPlate'; x = $carrier.npc.pos_x; z = $carrier.npc.pos_z }
                $carrier = Invoke-RequiredAction $donor 'pickup' @{ text = 'MetalPlate' }
                if ((Measure-HeldQuantity $carrier 'MetalPlate') -lt 4) { throw 'The second clan member must be carrying the four required plates.' }

                $site = @{ x = $builder.npc.pos_x; z = $builder.npc.pos_z + 3 }
                $missing = Invoke-FixtureAction $recipient 'sgc_place_bs_hq' $site
                if ($missing.command.status -ne 'failed' -or $missing.command.detail -notmatch '(?i)lacking|missing|material') {
                    throw "Native HQ placement must report a shortage while the plates are carried by the other survivor. $($missing.command.detail)"
                }
                $dropped = Invoke-RequiredAction $donor 'drop' @{ text = 'MetalPlate' }
                if ((Measure-HeldQuantity $dropped 'MetalPlate') -gt 0 -or $dropped.nearby.classname -notcontains 'MetalPlate') {
                    throw 'The contributor must transfer the actual plate stack to the ground near the builder.'
                }
                $after = Invoke-RequiredAction $recipient 'sgc_place_bs_hq' $site
                if ($after.command.detail -notmatch '^Placed native BSBB_HQ_T1 at ') {
                    throw 'The native receipt must identify a newly placed headquarters at the fixture site.'
                }
                if ($RequireConstructionProof) {
                    $config = Join-Path $profileDir.FullName 'BS_BaseBuilding/bs_config.json'
                    $building = (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).CostOverrides |
                        Where-Object ClassName -eq 'BSBB_HQ_T1' | Select-Object -First 1
                    $receipt = @{
                        donor = $donor; builder = $recipient; command = $after.command; site = $site
                        expectedMaterials = @($building.Materials)
                    }
                    $verifier = Join-Path $PSScriptRoot 'fixtures/verify_sgc_build_receipt.mjs'
                    $confirmed = $receipt | ConvertTo-Json -Depth 8 -Compress | & node $verifier
                    if ($LASTEXITCODE -ne 0) { throw 'The exact construction bill was not verified.' }
                    $confirmed
                }
                $retry = Invoke-FixtureAction $recipient 'sgc_place_bs_hq' $site
                if ($retry.command.detail -match '^Placed native BSBB_HQ_T1 at ') {
                    throw 'A retry must not place a duplicate headquarters.'
                }
                @{ Case = 'settlement-material-delivery'; Status = 'confirmed'; Receipt = $dropped.command.id } | ConvertTo-Json -Compress
            }
            'survival' {
                $observations = @()
                foreach ($need in @(
                    @{slot = $donor; vital = 'water'; intent = 'drink'; item = 'SodaCan_Cola'},
                    @{slot = $recipient; vital = 'energy'; intent = 'eat'; item = 'Crackers'}
                )) {
                    $before = Invoke-RequiredAction $need.slot 'give_item' @{ text = $need.item }
                    $field = $need.vital
                    for ($wait = 0; $wait -lt 8 -and $before.npc.$field -ge 1800; $wait++) {
                        Start-Sleep -Seconds 1
                        $before = Read-FixtureState $need.slot
                    }
                    if (!$before -or $before.npc.$field -ge 1800) { throw 'The survival mission did not set the intended low vital.' }
                    $evidence = @{ snapshot = $before; slot = $need.slot; intent = $need.intent; consumable = $need.item }
                    $evidence.checkpoint = Invoke-SurvivalVerification $evidence
                    $after = Invoke-RequiredAction $need.slot $evidence.checkpoint.action @{ text = $need.item }
                    $evidence.receiptId = $after.command.id
                    $observations += @{ need = $need; evidence = $evidence }
                }
                foreach ($entry in $observations) {
                    $field = $entry.need.vital
                    $after = $null
                    foreach ($attempt in 1..60) {
                        $after = Read-FixtureState $entry.need.slot
                        if ($after.npc.$field -ge 1800) { break }
                        Start-Sleep -Seconds 1
                    }
                    if (!$after -or $after.npc.$field -lt 1800) { throw "Native digestion did not recover $field after a successful consumption receipt." }
                    $entry.evidence.snapshot = $after
                    (Invoke-SurvivalVerification $entry.evidence) | ConvertTo-Json -Compress
                }
            }
        }
        ($extra + @{ Case = $scenario; Status = 'confirmed'; Receipt = $after.command.id; Detail = $after.command.detail }) |
            ConvertTo-Json -Compress
    } catch {
        $failed++
        @{ Case = $scenario; Status = 'failed'; Detail = $_.Exception.Message } | ConvertTo-Json -Compress
    }
}
if ($failed) { exit 1 }
