# Gate the exact commit and clean source checkout before/after native build
# and smoke. Only environment-owned runtime/output paths sit outside Git.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidatePattern('^[a-f0-9]{40}$')] [string] $ExpectedCommit,
    [switch] $EmitCIEnvironment,
    [switch] $VerifyGeneratedBindings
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

# The generator emits raw LF; compare exact file bytes to commit blobs,
# not just Git's text-normalized status, even with core.autocrlf=true.
$rawBindingMismatch = $false
if ($VerifyGeneratedBindings) {
    $topOutput = @(git rev-parse --show-toplevel)
    if ($LASTEXITCODE -ne 0 -or $topOutput.Count -ne 1) { throw 'Cannot resolve checkout for generated binding verification' }
    $top = $topOutput[0].Trim()
    $bindingPaths = @(
        'desktop/frontend/wailsjs/go/main/App.d.ts',
        'desktop/frontend/wailsjs/go/main/App.js',
        'desktop/frontend/wailsjs/go/models.ts'
    )
    foreach ($path in $bindingPaths) {
        $expectedOutput = @(git -C $top rev-parse "HEAD:$path")
        if ($LASTEXITCODE -ne 0 -or $expectedOutput.Count -ne 1) { throw 'Missing expected generated binding in source tree' }
        $actualOutput = @(git -C $top hash-object --no-filters -- $path)
        if ($LASTEXITCODE -ne 0 -or $actualOutput.Count -ne 1) { throw 'Cannot hash generated binding' }
        $expected = $expectedOutput[0].Trim()
        $actual = $actualOutput[0].Trim()
        if ($expected -cnotmatch '^[a-f0-9]{40}$' -or $actual -cnotmatch '^[a-f0-9]{40}$' -or $expected -cne $actual) {
            $rawBindingMismatch = $true
            Write-Host "  binding blob mismatch: $path expected=$expected actual=$actual"
        }
    }
    if ($rawBindingMismatch -or $dirty.Count -ne 0) {
        # Only the three known generated source paths. No unrelated file
        # contents are printed. Show mode, LF/CRLF and concise diff evidence.
        $diagnostics = @(
            git -C $top -c core.quotePath=true ls-files --eol -- $bindingPaths
            git -C $top -c core.quotePath=true diff --numstat -- $bindingPaths
            git -C $top -c core.quotePath=true diff --summary -- $bindingPaths
            git -C $top -c core.quotePath=true diff --no-ext-diff --no-textconv -U1 -- $bindingPaths
        )
        foreach ($line in ($diagnostics | Select-Object -First 60)) {
            $safe = ([string]$line) -replace '[^\x20-\x7e]', '?'
            if ($safe.Length -gt 240) { $safe = $safe.Substring(0, 240) + '...' }
            Write-Host "  binding diagnostic: $safe"
        }
        if ($diagnostics.Count -gt 60) { Write-Host '  Additional binding diagnostics omitted.' }
    }
    if (-not $rawBindingMismatch) { Write-Host 'Verified exact unfiltered generated binding bytes' }
}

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
if ($rawBindingMismatch) { throw 'Generated binding bytes differ from committed source' }
Write-Host "Verified clean preview source commit $commit / tree $tree"
if ($EmitCIEnvironment) {
    if (-not $env:GITHUB_ENV) { throw 'CI environment file missing' }
    "PREVIEW_SOURCE_COMMIT=$commit" >> $env:GITHUB_ENV
    "PREVIEW_SOURCE_TREE=$tree" >> $env:GITHUB_ENV
}
