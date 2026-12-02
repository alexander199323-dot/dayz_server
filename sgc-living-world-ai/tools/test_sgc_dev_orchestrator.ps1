[CmdletBinding()]
param(
    [switch]$LiveCodex,
    [switch]$LiveCopilot,
    [string]$CopilotExecutable
)

$ErrorActionPreference = 'Stop'
$controller = Join-Path $PSScriptRoot 'sgc_dev_orchestrator.ps1'
$build = Join-Path $PSScriptRoot '..\build'
New-Item -ItemType Directory -Force -Path $build | Out-Null
$build = (Resolve-Path -LiteralPath $build).Path

function Assert-That($Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function New-Sandbox([string]$Name) {
    $root = Join-Path $build ('sgc-dev-sandbox-' + $Name + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
    New-Item -ItemType Directory -Path $root | Out-Null
    git -C $root init -q
    Assert-That (!$LASTEXITCODE) 'Could not initialize the sandbox.'
    [IO.File]::WriteAllText((Join-Path $root 'fixture.txt'), "baseline`n")
    git -C $root -c core.autocrlf=false add -- fixture.txt
    Assert-That (!$LASTEXITCODE) 'Could not add the sandbox fixture.'
    git -C $root -c user.email=sgc-fixture@example.invalid -c 'user.name=SGC Fixture' commit -qm 'Smoke baseline'
    Assert-That (!$LASTEXITCODE) 'Could not commit the sandbox baseline.'
    return $root
}
function Get-State([string]$Root) {
    & $controller -Action Status -Sandbox $Root | ConvertFrom-Json
}
function Wait-Until([scriptblock]$Condition, [string]$Message) {
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)
    do {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 150
    } while ([DateTimeOffset]::UtcNow -lt $deadline)
    throw $Message
}
function Start-WaitFixture([string]$Root) {
    $cli = Join-Path $PSHOME 'powershell.exe'
    $startArgs = '-NoProfile -NonInteractive -File "' + $controller +
        '" -Action Start -Sandbox "' + $Root + '" -Fixture -FixtureScenario wait -AgentTimeoutSeconds 45 -RunSeconds 60'
    Start-Process -FilePath $cli -ArgumentList $startArgs -WindowStyle Hidden -PassThru
}
function Wait-ForDescendant([string]$Root) {
    $marker = Join-Path $Root '.git\sgc-dev-fixture-child'
    Wait-Until { (Get-State $Root).status -eq 'running' -and (Test-Path -LiteralPath $marker) } 'No owned fixture process tree appeared.'
    $identity = [int](Get-Content -LiteralPath $marker -Raw)
    return [Diagnostics.Process]::GetProcessById($identity)
}

foreach ($scenario in 'handoff','crash','unavailable') {
    $root = New-Sandbox $scenario
    & $controller -Action Start -Sandbox $root -Fixture -FixtureScenario $scenario -RunSeconds 15
    $state = Get-State $root
    $expected = @{handoff='quota';crash='unexpected_exit';unavailable='unavailable'}[$scenario]
    Assert-That ($state.attempts.Count -eq 2 -and $state.attempts[0].outcome -eq $expected) "Incorrect $scenario checkpoint."
    if ($scenario -eq 'unavailable') {
        Assert-That ($state.status -eq 'standby' -and $state.attempts[1].outcome -eq 'unavailable') 'Both unavailable agents should enter standby.'
    } else {
        Assert-That ($state.status -eq 'verified' -and $state.agent -eq 'copilot') "The secondary agent did not verify $scenario recovery."
    }
    & $controller -Action Start -Sandbox $root -Fixture -FixtureScenario $scenario -RunSeconds 15 | Out-Null
    Assert-That ((Get-State $root).attempts.Count -eq 2) "Redispatched $scenario before it was eligible."
    Write-Output "PASS $scenario and repeat-start deduplication"
    if ($scenario -eq 'unavailable') {
        $elapsed = Get-State $root
        foreach ($attempt in $elapsed.attempts) {
            $attempt.retryAfter = [DateTimeOffset]::UtcNow.AddSeconds(-1).ToString('o')
        }
        $elapsed | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $root '.git\sgc-dev-status.json') -Encoding UTF8
        & $controller -Action Start -Sandbox $root -Fixture -RunSeconds 15
        Assert-That ((Get-State $root).status -eq 'verified') 'The sandbox did not recover after the fixture cooldown elapsed.'
        Write-Output 'PASS provider availability recovery after fixture cooldown'
    }
}

$root = New-Sandbox 'copilot-quota'
& $controller -Action Start -Sandbox $root -Fixture -FixtureScenario copilot-quota -RunSeconds 15
$state = Get-State $root
Assert-That ($state.status -eq 'standby' -and $state.attempts.Count -eq 2 -and
    $state.attempts[1].agent -eq 'copilot' -and $state.attempts[1].outcome -eq 'quota' -and
    $state.attempts[1].retryAfter -and $state.changes -eq 0) 'The structured Copilot quota response did not preserve a clean standby checkpoint.'
& $controller -Action Start -Sandbox $root -Fixture -FixtureScenario copilot-quota -RunSeconds 15 | Out-Null
Assert-That ((Get-State $root).attempts.Count -eq 2) 'The Copilot quota response allowed an immediate retry.'
Write-Output 'PASS structured Copilot quota and cooldown'

foreach ($scenario in 'approval-incomplete','approval-complete') {
    $root = New-Sandbox $scenario
    & $controller -Action Start -Sandbox $root -Provider copilot -Fixture -FixtureScenario $scenario -RunSeconds 15
    $state = Get-State $root
    $expected = if ($scenario -eq 'approval-complete') { 'verified' } else { 'review_required' }
    Assert-That ($state.status -eq $expected -and $state.attempts.Count -eq 1 -and
        $state.attempts[0].outcome -eq 'approval') "Incorrect approval checkpoint for $scenario."
    if ($expected -eq 'verified') {
        $state.status = 'review_required'
        $state.agent = ''
        $state.verification = $false
        $state | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $root '.git\sgc-dev-status.json') -Encoding UTF8
        & $controller -Action Start -Sandbox $root -Provider copilot -Fixture -FixtureScenario approval-incomplete -RunSeconds 15
        $state = Get-State $root
        Assert-That ($state.status -eq 'verified' -and $state.attempts.Count -eq 1) 'The previous completed edit was not reconciled without a retry.'
    }
}
Write-Output 'PASS approval with complete and incomplete work, including no-retry reconciliation'

& {
    $root = New-Sandbox 'queue-resume'
    $probe = [pscustomobject]@{ Calls = 0; Mode = 'throttled'; Issue = 3; NotBefore = $null }
    function node {
        if ($probe.NotBefore) {
            Assert-That ([DateTimeOffset]::UtcNow -ge $probe.NotBefore) 'The queue polled before its saved retry time.'
        }
        $probe.Calls++
        if ($probe.Calls -eq 1) {
            Assert-That ($args.Count -eq 2) 'Unexpected retained issue on first dispatch.'
            '{"status":"ok","assignments":[{"number":9,"taskId":"BLD-10"},{"number":3,"taskId":"ORCH-MVP"}]}'
        } else {
            Assert-That ($args[2] -eq '3') 'The handoff lost the original issue number.'
            if ($probe.Mode -eq 'throttled') {
                '{"status":"throttled","assignments":[],"retryAfterSeconds":3600}'
            } elseif ($probe.Mode -eq 'offline') {
                '{"status":"offline","assignments":[]}'
            } else {
                @{status='ok';assignments=@(@{number=$probe.Issue;taskId='ORCH-MVP'})} | ConvertTo-Json -Compress
            }
        }
        $global:LASTEXITCODE = 0
    }
    $run = @{Action='Start';Sandbox=$root;Fixture=$true;RunSeconds=15}
    $approval = Join-Path $root '.git\fixture-approval.json'
    & $controller @run -QueueApprovalPath $approval
    $held = Get-State $root
    Assert-That ($held.status -eq 'queue_waiting' -and $held.approvedIssue -eq 3 -and $held.queueReason -eq 'throttled' -and
        $held.queueRetryAt -and $held.attempts.Count -eq 1 -and $held.fixtureChanged) 'Throttling did not retain the first worker and its dirty state.'
    & $controller @run -QueueApprovalPath $approval
    Assert-That ($probe.Calls -eq 2) 'A repeated start ignored the queue backoff.'
    & $controller @run
    Assert-That ((Get-State $root).queueReason -eq 'approval_path_required') 'Omitting the approval file bypassed the queue.'
    Assert-That (([DateTimeOffset]::Parse($held.queueRetryAt) - [DateTimeOffset]::UtcNow).TotalSeconds -ge 3570) 'The provider reset window was shortened.'
    $held.queueRetryAt = [DateTimeOffset]::UtcNow.AddSeconds(-1).ToString('o')
    $held | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $root '.git\sgc-dev-status.json') -Encoding UTF8
    $probe.Mode = 'offline'
    & $controller @run -QueueApprovalPath $approval
    $held = Get-State $root
    Assert-That ($held.queueFailures -eq 2 -and $held.queueReason -eq 'offline' -and
        ([DateTimeOffset]::Parse($held.queueRetryAt) - [DateTimeOffset]::UtcNow).TotalSeconds -ge 115) 'Queue failure did not increase the retained backoff.'
    $probe.NotBefore = [DateTimeOffset]::UtcNow.AddSeconds(2)
    $held.queueRetryAt = $probe.NotBefore.ToString('o')
    $held | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $root '.git\sgc-dev-status.json') -Encoding UTF8
    $probe.Mode = 'available'
    $probe.Issue = 2
    & $controller @run -QueueApprovalPath $approval
    $different = Get-State $root
    Assert-That ($different.queueReason -eq 'assignment_not_eligible' -and $different.approvedIssue -eq 3 -and
        $different.attempts.Count -eq 1 -and $different.fixtureChanged) 'A different issue replaced the held assignment.'
    $probe.Issue = 3
    & $controller @run -QueueApprovalPath $approval
    $verified = Get-State $root
    Assert-That ($verified.status -eq 'verified' -and $verified.agent -eq 'copilot' -and
        $verified.approvedIssue -eq 3 -and $verified.attempts.Count -eq 2) 'The queued handoff did not resume the retained issue.'
    & $controller @run -QueueApprovalPath $approval | Out-Null
    Assert-That ($probe.Calls -eq 5 -and $verified.queueFailures -eq 0 -and (Get-State $root).attempts.Count -eq 2) 'Verified work polled or dispatched again.'
    Write-Output 'PASS queue authorization, automatic cooldown recovery and same-issue handoff'
}

$root = New-Sandbox 'controls'
& $controller -Action Pause -Sandbox $root
$supervisor = Start-WaitFixture $root
try {
    Wait-Until { (Get-State $root).status -eq 'paused' } 'Owner pause did not take effect.'
    try {
        & $controller -Action Start -Sandbox $root -Fixture -RunSeconds 10 | Out-Null
        throw 'Second supervisor was accepted.'
    } catch {
        if ($_ -notmatch 'already owns this sandbox') { throw }
    }
    & $controller -Action Resume -Sandbox $root
    $descendant = Wait-ForDescendant $root
    & $controller -Action Pause -Sandbox $root
    Wait-Until { (Get-State $root).status -eq 'paused' -and $descendant.HasExited } 'Pause did not stop the owned descendant.'
    Remove-Item -LiteralPath (Join-Path $root '.git\sgc-dev-fixture-child')
    & $controller -Action Resume -Sandbox $root
    $descendant = Wait-ForDescendant $root
    & $controller -Action Stop -Sandbox $root
    Wait-Until { $supervisor.HasExited -and $descendant.HasExited } 'Stop did not remove the owned tree.'
    Assert-That ((Get-State $root).status -eq 'stopped') 'Stop checkpoint was not persisted.'
    Write-Output 'PASS owner pause, resume, stop and single-instance enforcement'
} finally {
    if (!$supervisor.HasExited) { $supervisor.Kill() }
}

$root = New-Sandbox 'orphan'
$supervisor = Start-WaitFixture $root
try {
    $descendant = Wait-ForDescendant $root
    $supervisor.Kill()
    Wait-Until { $supervisor.HasExited -and $descendant.HasExited } 'Abrupt supervisor exit left an orphan writer.'
    & $controller -Action Start -Sandbox $root -Fixture -RunSeconds 15
    Assert-That ((Get-State $root).status -eq 'verified') 'The next supervisor could not recover the sandbox.'
    Write-Output 'PASS abrupt supervisor exit and restart recovery'
} finally {
    if (!$supervisor.HasExited) { $supervisor.Kill() }
}

if ($LiveCodex) {
    $root = New-Sandbox 'live-codex'
    & $controller -Action Start -Sandbox $root -Provider codex -AgentTimeoutSeconds 90 -RunSeconds 100
    $state = Get-State $root
    Assert-That ($state.status -eq 'verified' -and $state.agent -eq 'codex') ('Real Codex did not verify. Inspect status for ' + (Split-Path -Leaf $root))
    Write-Output ('PASS real Codex on ' + (Split-Path -Leaf $root))
}

if ($LiveCopilot) {
    $root = New-Sandbox 'live-copilot'
    & $controller -Action Start -Sandbox $root -Provider copilot -CopilotExecutable $CopilotExecutable -AgentTimeoutSeconds 90 -RunSeconds 100
    $state = Get-State $root
    if ($state.status -ne 'verified' -or $state.agent -ne 'copilot') {
        $attempt = $state.attempts | Select-Object -Last 1
        throw ('Real Copilot did not verify. Outcome: ' + $attempt.outcome + '. Sandbox: ' + (Split-Path -Leaf $root))
    }
    Write-Output ('PASS real Copilot on ' + (Split-Path -Leaf $root))
}
