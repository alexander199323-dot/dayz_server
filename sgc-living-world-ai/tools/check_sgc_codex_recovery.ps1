param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{5,100}$')]
    [string]$ThreadId,
    [Parameter(Mandatory = $true)][string]$EvidencePath,
    [string]$StateDirectory = (Join-Path $PSScriptRoot '..\build\sgc-codex-recovery'),
    [switch]$Disabled,
    [switch]$Audible
)

$ErrorActionPreference = 'Stop'
if ($Disabled) {
    [pscustomobject]@{ status = 'disabled' }
    return
}

$dir = (New-Item -ItemType Directory -Force -Path $StateDirectory).FullName
$statePath = Join-Path $dir "$ThreadId.json"
$lockPath = Join-Path $dir "$ThreadId.lock"
try {
    $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
} catch [IO.IOException] {
    [pscustomobject]@{ status = 'busy' }
    return
}

function Write-RecoveryState($State) {
    $temporary = Join-Path $dir ("recovery-" + [guid]::NewGuid().ToString('N') + '.tmp')
    [IO.File]::WriteAllText($temporary, ($State | ConvertTo-Json -Compress))
    if ([IO.File]::Exists($statePath)) {
        [IO.File]::Replace($temporary, $statePath, [NullString]::Value)
    } else {
        [IO.File]::Move($temporary, $statePath)
    }
}

try {
    $inputFile = Get-Item -LiteralPath $EvidencePath
    if ($inputFile.PSIsContainer -or $inputFile.Length -gt 65536) { throw 'Invalid evidence file.' }
    $sample = Get-Content -LiteralPath $inputFile.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($sample.thread.id -cne $ThreadId -or $sample.goal.threadId -cne $ThreadId) {
        [pscustomobject]@{ status = 'different_thread' }
        return
    }

    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $observedAt = [long]$sample.observedAt
    $createdAt = [long]$sample.goal.createdAt
    if ($observedAt -gt $now -or $observedAt -lt ($now - 300) -or $createdAt -le 0 -or $createdAt -gt $observedAt) {
        [pscustomobject]@{ status = 'invalid_or_stale_evidence' }
        return
    }

    $previous = $null
    if (Test-Path -LiteralPath $statePath) {
        $previous = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($observedAt -le $previous.observedAt) {
            [pscustomobject]@{ status = 'already_checked' }
            return
        }
    }
    $limitId = [string]$sample.rateLimits.limitId
    $state = [ordered]@{
        createdAt = $createdAt
        observedAt = $observedAt
        limitId = $limitId
        reportedWindows = @()
        resetAt = 0
        notified = $false
    }
    $sameLimit = $previous.createdAt -eq $createdAt -and $previous.limitId -ceq $limitId
    if ($sample.goal.status -cne 'usageLimited' -or $sample.thread.status.type -cne 'idle') {
        Write-RecoveryState $state
        [pscustomobject]@{ status = 'no_usage_limited_idle_goal' }
        return
    }

    $windows = @{}
    foreach ($name in 'primary', 'secondary') {
        if ($null -ne $sample.rateLimits.$name) { $windows[$name] = $sample.rateLimits.$name }
    }
    $state.reportedWindows = @($windows.Keys)
    $missingWindows = @($previous.reportedWindows | Where-Object { $_ -and !$windows.ContainsKey($_) })
    if (!$limitId -or !$windows.Count -or ($sameLimit -and $previous.resetAt -and $missingWindows.Count)) {
        [pscustomobject]@{ status = 'insufficient_limit_evidence' }
        return
    }
    foreach ($window in $windows.Values) {
        if ($window.usedPercent -isnot [ValueType] -or $window.usedPercent -lt 0) {
            [pscustomobject]@{ status = 'insufficient_limit_evidence' }
            return
        }
    }
    $exhausted = @($windows.Values | Where-Object usedPercent -ge 100)
    if ($exhausted.Count) {
        if (@($exhausted | Where-Object { !$_.resetsAt }).Count) {
            [pscustomobject]@{ status = 'unknown_reset_time' }
            return
        }
        $state.resetAt = [long](($exhausted | Measure-Object -Property resetsAt -Maximum).Maximum)
        if ($sameLimit -and !$previous.notified) { $state.resetAt = [Math]::Max($state.resetAt, [long]$previous.resetAt) }
        $state.notified = $sameLimit -and $previous.resetAt -eq $state.resetAt -and $previous.notified
        Write-RecoveryState $state
        [pscustomobject]@{ status = 'waiting_for_reset'; resetsAt = $state.resetAt }
        return
    }
    if (!$sameLimit -or !$previous.resetAt -or $observedAt -lt $previous.resetAt -or $sample.rateLimits.rateLimitReachedType) {
        [pscustomobject]@{ status = 'reset_unconfirmed' }
        return
    }

    $state.resetAt = $previous.resetAt
    $state.notified = $true
    Write-RecoveryState $state
    if ($previous.notified) {
        [pscustomobject]@{ status = 'already_notified' }
        return
    }
    if ($Audible) { [System.Media.SystemSounds]::Asterisk.Play() }
    Write-Warning 'Codex usage is available again. Open the original SGC goal and select Continue Goal.'
    [pscustomobject]@{ status = 'manual_continuation_available' }
} finally {
    $lock.Dispose()
}
