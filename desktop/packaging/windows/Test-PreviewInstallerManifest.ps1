# Cross-platform synthetic artifact checks. No setup or uninstaller executes.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Read-PreviewInstallerManifest.ps1')
$root = Join-Path ([IO.Path]::GetTempPath()) ('preview-manifest-test-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$exeName = 'OpenBrowser-Migration-Preview-x64-Setup.exe'
$exe = Join-Path $root $exeName
$recordPath = Join-Path $root 'OpenBrowser-Migration-Preview-x64-Setup.json'
$commit = 'a' * 40
$tree = 'b' * 40
$payloadHash = 'c' * 64
$badHash = 'd' * 64
$passed = 0

function Write-Manifest($Record) {
    $Record | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8NoBOM
}
function Assert-Rejected([scriptblock] $Operation, [string] $Expected) {
    try {
        $null = & $Operation
    } catch {
        if ($_.Exception.Message -cnotlike "*$Expected*") { throw }
        return
    }
    throw "Expected validation to reject: $Expected"
}
try {
    [IO.File]::WriteAllText($exe, 'synthetic inert setup bytes')
    $base = [ordered]@{
        schema = 1
        architecture = 'windows-amd64'
        artifact = $exeName
        inputFile = 'OpenBrowser-preview.exe'
        inputSha256 = $payloadHash
        setupSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLowerInvariant()
        compilerVersion = 'v3.11'
        signed = $false
        release = $false
    }
    Write-Manifest $base
    $old = Read-VerifiedPreviewInstallerManifest -OutputDirectory $root
    if ($old.inputSha256 -cne $payloadHash) { throw 'Historical manifest failed' }
    $passed++
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root -ExpectedSourceCommit $commit -ExpectedSourceTree $tree } 'source checkout mismatch'
    $passed++
    $base['sourceCommit'] = $commit
    Write-Manifest $base
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root } 'Incomplete or malformed'
    $passed++
    $base['sourceTree'] = $tree
    Write-Manifest $base
    $verified = Read-VerifiedPreviewInstallerManifest -OutputDirectory $root -ExpectedSourceCommit $commit -ExpectedSourceTree $tree -ExpectedInputSha256 $payloadHash.ToUpperInvariant()
    if ($verified.sourceCommit -cne $commit -or $verified.sourceTree -cne $tree) { throw 'Expected provenance not returned' }
    $passed++
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root -ExpectedSourceCommit ('f' * 40) -ExpectedSourceTree $tree } 'source checkout mismatch'
    $passed++
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root -ExpectedSourceCommit $commit -ExpectedSourceTree ('f' * 40) } 'source checkout mismatch'
    $passed++
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root -ExpectedInputSha256 $badHash } 'previously tested executable'
    $passed++
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root -ExpectedSourceCommit $commit } 'must be supplied together'
    $passed++
    $base['sourceCommit'] = 'G' * 40
    Write-Manifest $base
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root } 'Incomplete or malformed'
    $passed++
    $base['sourceCommit'] = $commit
    $base['signed'] = 'false'
    Write-Manifest $base
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root } 'manifest/hash mismatch'
    $passed++
    $base['signed'] = $false
    $base['inputSha256'] = 'not-a-digest'
    Write-Manifest $base
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root } 'manifest/hash mismatch'
    $passed++
    $base['inputSha256'] = $payloadHash
    Write-Manifest $base
    [IO.File]::AppendAllText($exe, ' changed')
    Assert-Rejected { Read-VerifiedPreviewInstallerManifest -OutputDirectory $root } 'manifest/hash mismatch'
    $passed++
    Write-Host "PASS: $passed synthetic package manifest integrity/provenance checks (no setup execution)."
} finally {
    foreach ($file in @($exe, $recordPath)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) { [IO.File]::Delete($file) }
    }
    [IO.Directory]::Delete($root, $false)
}
