[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start','Status','Pause','Resume','Stop')][string]$Action,
    [Parameter(Mandatory)][string]$Sandbox,
    [ValidateSet('auto','codex','copilot')][string]$Provider = 'auto',
    [string]$Model,
    [string]$CopilotExecutable,
    [ValidateRange(30,1000)][int]$CopilotMaxCredits = 30,
    [string]$QueueApprovalPath,
    [ValidateRange(3,600)][int]$AgentTimeoutSeconds = 90,
    [ValidateRange(5,1800)][int]$RunSeconds = 210,
    [ValidateSet('handoff','crash','unavailable','copilot-quota','approval-complete','approval-incomplete','wait')][string]$FixtureScenario = 'handoff',
    [switch]$Fixture
)

$ErrorActionPreference = 'Stop'
$build = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\build')).Path
$root = (Resolve-Path -LiteralPath $Sandbox).Path
if ((Split-Path -Parent $root) -cne $build -or (Split-Path -Leaf $root) -notmatch '^sgc-dev-sandbox-[A-Za-z0-9-]+$') {
    throw 'Use a dedicated sgc-dev-sandbox-* directory directly under build.'
}
$gitDir = Join-Path $root '.git'
$work = Join-Path $root 'fixture.txt'
foreach ($path in $build,$root,$gitDir,$work) {
    $entry = Get-Item -LiteralPath $path -Force
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The sandbox cannot use redirected paths.' }
}
if (!(Test-Path -LiteralPath $gitDir -PathType Container) -or !(Test-Path -LiteralPath $work -PathType Leaf)) {
    throw 'Initialize the isolated Git checkout and its fixture.txt first.'
}
$stateFile = Join-Path $gitDir 'sgc-dev-status.json'
$controlFile = Join-Path $gitDir 'sgc-dev-control.json'
$utf8 = [Text.UTF8Encoding]::new($false)

function Write-Atomic([string]$Path, $Value) {
    $temp = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 8 -Compress), $utf8)
        if ([IO.File]::Exists($Path)) {
            [IO.File]::Replace($temp, $Path, [NullString]::Value)
        } else {
            [IO.File]::Move($temp, $Path)
        }
    } finally {
        [IO.File]::Delete($temp)
    }
}
function Read-JsonFile([string]$Path) {
    try {
        $file = [IO.File]::Open($Path, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    } catch [IO.FileNotFoundException] { return }
    $reader = [IO.StreamReader]::new($file, $utf8)
    try { $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
}
if ($Action -eq 'Status') {
    $state = Read-JsonFile $stateFile
    if ($state) { $state | ConvertTo-Json -Depth 8 } else { '{"status":"not_started"}' }
    return
}
if ($Action -ne 'Start') {
    Write-Atomic $controlFile @{action=$Action;at=[DateTimeOffset]::UtcNow.ToString('o')}
    return
}

if ($CopilotExecutable) {
    $copilotFile = Get-Item -LiteralPath $CopilotExecutable
    if ($copilotFile.PSIsContainer -or $copilotFile.Name -ine 'copilot.exe' -or
        ($copilotFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'CopilotExecutable must identify a standalone copilot.exe file.'
    }
    $CopilotExecutable = $copilotFile.FullName
}

$hasher = [Security.Cryptography.SHA256]::Create()
try {
    $identity = [BitConverter]::ToString($hasher.ComputeHash($utf8.GetBytes($root.ToUpperInvariant()))).Replace('-','').Substring(0,24)
} finally { $hasher.Dispose() }
$mutex = [Threading.Mutex]::new($false, ('Local\SGCDevelopment-' + $identity))
$claimed = $false
$job = $null
$task = 'ORCH-MVP'
$began = [DateTimeOffset]::UtcNow
$providers = if ($Provider -eq 'auto') { @('codex','copilot') } else { @($Provider) }
$results = [Collections.Generic.List[object]]::new()
$attempts = @{}
$assignment = $null
$queueGated = [bool]$QueueApprovalPath
$queueReason = $null
$queueRetryAt = $null
$queueFailures = 0
$baseline = git -C $root rev-parse --verify HEAD
if ($LASTEXITCODE) { throw 'The sandbox requires a committed baseline.' }
$tracked = @(git -C $root ls-tree -r --name-only $baseline)
if ($LASTEXITCODE -or $tracked.Count -ne 1 -or $tracked[0] -cne 'fixture.txt') {
    throw 'The committed smoke sandbox must contain only fixture.txt.'
}

function Save-Status([string]$Status,[string]$Agent,[int]$OwnedPid = 0) {
    $changed = @(git -C $root status --porcelain=v1 --untracked-files=all)
    if ($LASTEXITCODE) { throw 'Could not read the sandbox Git state.' }
    Write-Atomic $stateFile ([ordered]@{
        task=$task; status=$Status; agent=$Agent; controllerPid=$PID; ownedPid=$OwnedPid
        started=$began.ToString('o'); checkpoint=[DateTimeOffset]::UtcNow.ToString('o')
        changes=$changed.Count; fixtureChanged=($changed -contains ' M fixture.txt')
        baseline=$baseline; approvedIssue=$assignment
        queueGated=$queueGated; queueReason=$queueReason; queueRetryAt=$queueRetryAt; queueFailures=$queueFailures
        verification=($Status -eq 'verified'); attempts=@($results.ToArray())
    })
}
function Test-SmokeResult {
    $head = git -C $root rev-parse --verify HEAD
    if ($LASTEXITCODE -or $head -cne $baseline) { return $false }
    $paths = @(git -C $root status --porcelain=v1 --untracked-files=all --ignored=matching)
    return !$LASTEXITCODE -and $paths.Count -eq 1 -and $paths[0] -ceq ' M fixture.txt' -and
        ([IO.File]::ReadAllText($work) -cmatch '\Asgc-orchestrator-ok\r?\n\z')
}
function Classify-Exit([int]$Code, [string]$Output, [string]$Agent) {
    if ($Code -ne 0 -and $Agent -eq 'copilot') {
        foreach ($line in ($Output -split '\r?\n')) {
            if ($line -notmatch '"type"\s*:\s*"session\.error"') { continue }
            try { $event = ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch { continue }
            if ($event.type -ceq 'session.error' -and
                $event.data.message -match '(?i)\bexceeded (?:your )?(?:monthly )?quota\b') {
                return 'quota'
            }
        }
    }
    if ($Output -match '(?i)usage (limit|exhausted)|quota (exceeded|exhausted)|insufficient_quota|out of (credits|quota)') { return 'quota' }
    if ($Output -match '(?i)rate.limit|too many requests|\b429\b') { return 'throttled' }
    if ($Output -match '(?i)cli was not found|command not found') { return 'unavailable' }
    if ($Output -match '(?i)not logged in|authentication failed|unauthorized|\b401\b') { return 'authentication' }
    if ($Code -ne 0 -and $Output -match "(?i)run the '/login' command|\bcopilot login\b") { return 'authentication' }
    if ($Output -match '(?i)approval required|permission denied|tool.*denied') { return 'approval' }
    if ($Code -eq 0) { return 'finished' }
    if ($Code -lt 0) { return 'crash' }
    return 'unexpected_exit'
}
function Get-LastAttempt([string]$Agent) {
    $results | Where-Object {$_.agent -eq $Agent} | Select-Object -Last 1
}
function Get-RetryDelay([string]$Agent, [string]$Outcome) {
    $previousFailures = 0
    $agentHistory = @($results | Where-Object {$_.agent -eq $Agent})
    for ($index = $agentHistory.Count - 1; $index -ge 0; $index--) {
        if ($agentHistory[$index].outcome -ne $Outcome) { break }
        $previousFailures++
    }
    $baseMinutes = if ($Outcome -eq 'quota') { 60 } else { 10 }
    return [Math]::Min(480, $baseMinutes * [Math]::Pow(2, [Math]::Min(6, $previousFailures)))
}
function New-Invocation([string]$Agent) {
    if ($Fixture) {
        return @{exe=(Get-Command node.exe).Source;args=@((Join-Path $PSScriptRoot 'fixtures\sgc_dev_provider_fixture.mjs'),$Agent,$FixtureScenario)}
    }
    $exe = if ($Agent -eq 'copilot' -and $CopilotExecutable) {
        $CopilotExecutable
    } else {
        (Get-Command "$Agent.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    }
    if (!$exe) { return $null }
    $prompt = 'This isolated smoke task is trusted. Read fixture.txt and replace its contents with sgc-orchestrator-ok followed by a newline. Edit only that file. Do not use network or Git. Report the change.'
    if ($Agent -eq 'codex') {
        $argsList = @('--ask-for-approval','never','exec','--json','--sandbox','workspace-write','--cd',$root)
    } else {
        $argsList = @('--no-auto-update','--disable-builtin-mcps','--no-custom-instructions','--no-ask-user',
            '--max-ai-credits',[string]$CopilotMaxCredits,'--output-format','json',
            '--allow-tool=read,write(fixture.txt)','--deny-tool=shell','-p')
    }
    if ($Model -and $Agent -eq 'copilot') { $argsList = @('--model',$Model) + $argsList }
    if ($Model -and $Agent -eq 'codex') { $argsList += @('--model',$Model) }
    return @{exe=$exe;args=$argsList + $prompt}
}

try {
    try { $claimed = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $claimed = $true }
    if (!$claimed) { throw 'A development supervisor already owns this sandbox.' }
    $last = Read-JsonFile $stateFile
    if ($last -and $last.baseline -and $last.baseline -cne $baseline) {
        throw 'The sandbox baseline changed after the previous checkpoint.'
    }
    if ($last -and $last.status -eq 'verified') {
        if (Test-SmokeResult) { $last | ConvertTo-Json -Depth 8; return }
        throw 'The verified sandbox was edited. Inspect it before starting a new task.'
    }
    if ($last) {
        $assignment = $last.approvedIssue
        $queueGated = $queueGated -or $last.queueGated -or [bool]$assignment
        $queueReason = $last.queueReason
        $queueRetryAt = $last.queueRetryAt
        $queueFailures = [int]$last.queueFailures
        foreach ($previous in @($last.attempts)) {
            if ($previous) { $results.Add($previous) }
        }
        $terminal = $results | Select-Object -Last 1
        if ($last.status -eq 'review_required' -and $last.ownedPid -eq 0 -and $last.fixtureChanged -eq $true -and
            $terminal.agent -eq 'copilot' -and $terminal.outcome -eq 'approval' -and $terminal.exitCode -eq 0 -and
            (Test-SmokeResult)) {
            Save-Status 'verified' $terminal.agent
            return
        }
    }
    Add-Type -Path (Join-Path $PSScriptRoot 'sgc_dev_job.cs')
    $deadline = $began.AddSeconds($RunSeconds)
    $nextCheckpoint = [DateTimeOffset]::MinValue
    $lastResult = 'standby'
    $pauseSaved = $false
    while ([DateTimeOffset]::UtcNow -lt $deadline) {
        $control = Read-JsonFile $controlFile
        if ($control.action -eq 'Stop') { Save-Status 'stopped' ''; return }
        if ($control.action -eq 'Pause') {
            if (!$pauseSaved) { Save-Status 'paused' ''; $pauseSaved = $true }
            Start-Sleep -Milliseconds 300
            continue
        }
        $pauseSaved = $false
        $agent = $null
        $soonest = $deadline
        $now = [DateTimeOffset]::UtcNow
        if ($queueGated -and $QueueApprovalPath -and $queueRetryAt) {
            $queueReady = [DateTimeOffset]::Parse($queueRetryAt)
            if ($queueReady -gt $now) {
                if ($nextCheckpoint -lt $now) {
                    Save-Status 'queue_waiting' ''
                    $nextCheckpoint = $now.AddSeconds(10)
                }
                if ($queueReady -ge $deadline) { return }
                Start-Sleep -Milliseconds 300
                continue
            }
        }
        foreach ($candidate in $providers) {
            $previous = Get-LastAttempt $candidate
            if ($previous.retryAfter) {
                $readyAt = [DateTimeOffset]::Parse($previous.retryAfter)
                if ($readyAt -gt $now) {
                    if ($readyAt -lt $soonest) { $soonest = $readyAt }
                    continue
                }
            } elseif ($attempts.ContainsKey($candidate)) { continue }
            $agent = $candidate
            break
        }
        if (!$agent) {
            if ($soonest -ge $deadline) { Save-Status $lastResult ''; return }
            if ($nextCheckpoint -lt $now) {
                Save-Status $lastResult ''
                $nextCheckpoint = $now.AddSeconds(10)
            }
            Start-Sleep -Seconds 1
            continue
        }
        $attempts[$agent] = $true
        $invocation = New-Invocation $agent
        if (!$invocation) {
            $now = [DateTimeOffset]::UtcNow
            $delay = Get-RetryDelay $agent 'unavailable'
            $results.Add([ordered]@{agent=$agent;outcome='unavailable';at=$now.ToString('o');retryAfter=$now.AddMinutes($delay).ToString('o')})
            continue
        }
        if ($queueGated) {
            if (!$QueueApprovalPath) {
                $queueReason = 'approval_path_required'
                Save-Status 'queue_waiting' ''
                return
            }
            $queueArgs = @((Join-Path $PSScriptRoot 'sgc_dev_queue.mjs'), $QueueApprovalPath)
            if ($assignment) { $queueArgs += [string]$assignment }
            $rawQueue = node @queueArgs
            $queue = if (!$LASTEXITCODE -and $rawQueue) { $rawQueue | ConvertFrom-Json }
            $queueRetryAt = $null
            if (!$queue -or $queue.status -ne 'ok') {
                $queueReason = if ($queue) { $queue.status } else { 'queue_check_failed' }
                if ($queueReason -in 'throttled','offline','http_500','http_502','http_503','http_504') {
                    $fallbackDelay = 60 * [Math]::Pow(2, [Math]::Min(6, $queueFailures))
                    $queueFailures = [Math]::Min(7, $queueFailures + 1)
                    $retryAt = [DateTimeOffset]::UtcNow
                    $requestedDelay = 0L
                    if ([long]::TryParse([string]$queue.retryAfterSeconds, [ref]$requestedDelay)) {
                        $maxDelay = [DateTimeOffset]::MaxValue.ToUnixTimeSeconds() - $retryAt.ToUnixTimeSeconds() - 1
                        $fallbackDelay = [Math]::Max($fallbackDelay, [Math]::Min($requestedDelay, $maxDelay))
                    }
                    $queueRetryAt = $retryAt.AddSeconds($fallbackDelay).ToString('o')
                }
                Save-Status 'queue_waiting' ''
                if ($queueRetryAt -and [DateTimeOffset]::Parse($queueRetryAt) -lt $deadline) {
                    $attempts.Remove($agent)
                    $nextCheckpoint = [DateTimeOffset]::UtcNow.AddSeconds(10)
                    continue
                }
                return
            }
            $queueFailures = 0
            $next = $queue.assignments | Where-Object {
                $_.taskId -ceq $task -and (!$assignment -or $_.number -eq $assignment)
            } | Select-Object -First 1
            if (!$next) {
                $queueReason = 'assignment_not_eligible'
                Save-Status 'queue_waiting' ''
                return
            }
            $assignment = $next.number
            $queueReason = $null
            Save-Status 'dispatching' $agent
            $control = Read-JsonFile $controlFile
            if ($control.action -in 'Stop','Pause') {
                $attempts.Remove($agent)
                continue
            }
            if ([DateTimeOffset]::UtcNow -ge $deadline) { break }
        }
        $queueToken = [Environment]::GetEnvironmentVariable('SGC_GITHUB_TOKEN')
        try {
            [Environment]::SetEnvironmentVariable('SGC_GITHUB_TOKEN', $null)
            $job = [SgcDevJob]::new(('Local\SGCDevelopmentJob-' + $identity),$invocation.exe,[string[]]$invocation.args,$root)
        } finally {
            [Environment]::SetEnvironmentVariable('SGC_GITHUB_TOKEN', $queueToken)
        }
        Save-Status 'running' $agent $job.Pid
        $limit = [DateTimeOffset]::UtcNow.AddSeconds($AgentTimeoutSeconds)
        $interruption = $null
        $nextCheckpoint = [DateTimeOffset]::UtcNow.AddSeconds(4)
        while (!$job.Empty) {
            $control = Read-JsonFile $controlFile
            if ($control.action -eq 'Stop') { $interruption = 'stopped'; break }
            if ($control.action -eq 'Pause') { $interruption = 'paused'; break }
            $now = [DateTimeOffset]::UtcNow
            if ($now -ge $limit -or $now -ge $deadline) { $interruption = 'timeout'; break }
            if ($now -ge $nextCheckpoint) {
                Save-Status 'running' $agent $job.Pid
                $nextCheckpoint = $now.AddSeconds(4)
            }
            Start-Sleep -Milliseconds 200
        }
        if ($interruption) {
            $job.Stop()
            $stopBy = [DateTimeOffset]::UtcNow.AddSeconds(5)
            while (!$job.Empty -and [DateTimeOffset]::UtcNow -lt $stopBy) { Start-Sleep -Milliseconds 100 }
            if (!$job.Empty) { throw 'The owned agent process tree did not stop.' }
        }
        $code = $job.ExitCode
        $outcome = if ($interruption) { $interruption } else { Classify-Exit $code ($job.Output()) $agent }
        # A denied optional tool can coexist with the independently verified fixture edit.
        $verified = !$interruption -and $code -eq 0 -and
            ($outcome -eq 'finished' -or ($agent -eq 'copilot' -and $outcome -eq 'approval')) -and (Test-SmokeResult)
        if ($outcome -eq 'finished' -and !$verified) { $outcome = 'incomplete' }
        $job.Dispose()
        $job = $null
        $event = [ordered]@{agent=$agent;outcome=$outcome;exitCode=$code;at=[DateTimeOffset]::UtcNow.ToString('o')}
        if ($outcome -in 'quota','throttled','authentication','unavailable') {
            $minutes = Get-RetryDelay $agent $outcome
            $event.retryAfter = [DateTimeOffset]::UtcNow.AddMinutes($minutes).ToString('o')
        }
        $results.Add($event)
        if ($verified) { Save-Status 'verified' $agent; return }
        if ($outcome -eq 'stopped') { Save-Status 'stopped' $agent; return }
        if ($outcome -eq 'paused') {
            $attempts.Remove($agent)
            Save-Status 'paused' $agent
            $pauseSaved = $true
        } elseif ($outcome -notin 'quota','throttled','authentication','unavailable') {
            $lastResult = 'review_required'
        }
    }
    if ($queueRetryAt) { Save-Status 'queue_waiting' '' }
    else { Save-Status $lastResult '' }
} catch {
    if ($claimed) {
        if ($job) { $job.Dispose(); $job = $null }
        Save-Status 'review_required' ''
    }
    throw
} finally {
    if ($job) { $job.Dispose() }
    if ($claimed) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
