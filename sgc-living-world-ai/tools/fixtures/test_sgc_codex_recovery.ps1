$ErrorActionPreference = 'Stop'
$checker = Join-Path (Split-Path $PSScriptRoot -Parent) 'check_sgc_codex_recovery.ps1'
$build = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'build'
$test = (New-Item -ItemType Directory -Force -Path (Join-Path $build ("codex-recovery-test-" + [Guid]::NewGuid().ToString('N')))).FullName
$evidence = Join-Path $test 'evidence.json'
$threadId = 'test-thread-12345'
$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$state = Join-Path $test 'state'
$script:passed = 0

function Write-Sample(
    [long]$At, [int]$Primary, [string]$Goal = 'usageLimited', [string]$Thread = 'idle',
    [int]$Secondary = 0, [long]$Created = ($now - 1000), [string]$Id = $threadId
) {
    $sample = @{
        observedAt = $At
        thread = @{ id = $Id; status = @{ type = $Thread } }
        goal = @{ threadId = $Id; status = $Goal; createdAt = $Created }
        rateLimits = @{
            limitId = 'test-plan'
            primary = @{ usedPercent = $Primary; resetsAt = ($now - 70) }
            secondary = @{ usedPercent = $Secondary; resetsAt = ($now - 60) }
        }
    }
    if ($Secondary -lt 0) { $sample.rateLimits.Remove('secondary') }
    $sample | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $evidence -Encoding UTF8
}

function Expect([string]$Status, [switch]$Disabled) {
    $actual = & $checker -ThreadId $threadId -EvidencePath $evidence -StateDirectory $state -Disabled:$Disabled -WarningAction SilentlyContinue
    if ($actual.status -cne $Status) { throw "Expected $Status but got $($actual.status)." }
    $script:passed++
}

Write-Sample ($now - 400) 100
Expect 'invalid_or_stale_evidence'
Write-Sample ($now - 105) 100 -Id 'another-thread-123'
Expect 'different_thread'
Write-Sample ($now - 105) 100 -Thread 'active'
Expect 'no_usage_limited_idle_goal'
Write-Sample ($now - 100) 100 -Thread 'systemError'
Expect 'no_usage_limited_idle_goal'
Write-Sample ($now - 90) 100 -Secondary 100
Expect 'waiting_for_reset'
Expect 'already_checked'
Write-Sample ($now - 65) 5 -Secondary 100
Expect 'waiting_for_reset'
Write-Sample ($now - 64) 5
Expect 'reset_unconfirmed'
Write-Sample ($now - 55) 5 -Secondary -1
Expect 'insufficient_limit_evidence'
Write-Sample ($now - 49) 5
Expect 'disabled' -Disabled

$lockPath = Join-Path $state "$threadId.lock"
$other = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
try { Expect 'busy' } finally { $other.Dispose() }
Expect 'manual_continuation_available'
Write-Sample ($now - 48) 5
Expect 'already_notified'
Write-Sample ($now - 47) 5 -Created ($now - 999)
Expect 'reset_unconfirmed'

$state = Join-Path $test 'paused'
Write-Sample ($now - 90) 100
Expect 'waiting_for_reset'
Write-Sample ($now - 50) 5 -Goal 'paused'
Expect 'no_usage_limited_idle_goal'
Write-Sample ($now - 49) 5 -Goal 'complete'
Expect 'no_usage_limited_idle_goal'
Write-Sample ($now - 48) 5 -Goal 'blocked'
Expect 'no_usage_limited_idle_goal'
Write-Sample ($now - 47) 5
Expect 'reset_unconfirmed'
"Passed $passed notification scenarios."
