# Gate the exact commit and clean source checkout before/after native build
# and smoke. Only environment-owned runtime/output paths sit outside Git.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidatePattern('^[a-f0-9]{40}$')] [string] $ExpectedCommit,
    [switch] $EmitCIEnvironment
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'

$commitOutput = @(git rev-parse HEAD)
if ($LASTEXITCODE -ne 0 -or $commitOutput.Count -ne 1) { throw 'Cannot determine exact source commit' }
$commit = $commitOutput[0].Trim()
if ($commit -cne $ExpectedCommit) { throw 'Unexpected source commit' }
$treeOutput = @(git rev-parse 'HEAD^{tree}')
if ($LASTEXITCODE -ne 0 -or $treeOutput.Count -ne 1) { throw 'Cannot determine exact source tree' }
$tree = $treeOutput[0].Trim()
if ($tree -cnotmatch '^[a-f0-9]{40}$') { throw 'Cannot verify source tree' }

# Porcelain v1 uses repository-relative paths and quotes control characters.
# Bound and prefix logs, with ASCII only: a filename cannot become a
# GitHub Actions workflow command.
$dirty = @(git -c core.quotePath=true status --porcelain=v1 --untracked-files=normal)
if ($LASTEXITCODE -ne 0) { throw 'Cannot verify clean source checkout' }
if ($dirty.Count -ne 0) {
    Write-Host "Source check found $($dirty.Count) dirty status entries:"
    foreach ($line in ($dirty | Select-Object -First 20)) {
        $safe = ([string]$line) -replace '[^\x20-\x7e]', '?'
        if ($safe.Length -gt 240) { $safe = $safe.Substring(0, 240) + '...' }
        Write-Host "  repo status: $safe"
    }
    if ($dirty.Count -gt 20) { Write-Host '  Additional statuses omitted.' }
    throw 'Build changed the tracked checkout or introduced untracked files'
}
Write-Host "Verified clean preview source commit $commit / tree $tree"
if ($EmitCIEnvironment) {
    if (-not $env:GITHUB_ENV) { throw 'CI environment file missing' }
    "PREVIEW_SOURCE_COMMIT=$commit" >> $env:GITHUB_ENV
    "PREVIEW_SOURCE_TREE=$tree" >> $env:GITHUB_ENV
}
