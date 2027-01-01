# Pure artifact validation: does not execute the setup or inspect host/user data.
function Read-VerifiedPreviewInstallerManifest {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)] [string] $OutputDirectory,
        [ValidatePattern('^[a-f0-9]{40}$')] [string] $ExpectedSourceCommit,
        [ValidatePattern('^[a-f0-9]{40}$')] [string] $ExpectedSourceTree,
        [ValidatePattern('^[a-fA-F0-9]{64}$')] [string] $ExpectedInputSha256
    )
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'

    if ([string]::IsNullOrEmpty($ExpectedSourceCommit) -ne [string]::IsNullOrEmpty($ExpectedSourceTree)) {
        throw 'Expected source commit and tree must be supplied together'
    }
    $artifactName = 'OpenBrowser-Migration-Preview-x64-Setup.exe'
    $artifact = Get-Item -LiteralPath (Join-Path $OutputDirectory $artifactName)
    $manifestFile = Get-Item -LiteralPath (Join-Path $OutputDirectory 'OpenBrowser-Migration-Preview-x64-Setup.json')
    foreach ($file in @($artifact, $manifestFile)) {
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Expected ordinary installer artifact and manifest files'
        }
    }
    $manifest = Get-Content -Raw -LiteralPath $manifestFile.FullName | ConvertFrom-Json
    if ($manifest.schema -ne 1 -or $manifest.architecture -cne 'windows-amd64' -or
        $manifest.artifact -cne $artifactName -or $manifest.inputFile -cne 'OpenBrowser-preview.exe' -or
        $manifest.signed -isnot [bool] -or $manifest.signed -or $manifest.release -isnot [bool] -or $manifest.release -or
        $manifest.inputSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        $manifest.setupSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        [string]::IsNullOrWhiteSpace($manifest.compilerVersion) -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $artifact.FullName).Hash.ToLowerInvariant() -cne $manifest.setupSha256) {
        throw 'Unsigned preview setup manifest/hash mismatch'
    }
    $hasCommit = 'sourceCommit' -cin $manifest.PSObject.Properties.Name
    $hasTree = 'sourceTree' -cin $manifest.PSObject.Properties.Name
    if ($hasCommit -ne $hasTree -or ($hasCommit -and (
        $manifest.sourceCommit -cnotmatch '^[a-f0-9]{40}$' -or $manifest.sourceTree -cnotmatch '^[a-f0-9]{40}$'))) {
        throw 'Incomplete or malformed preview source provenance'
    }
    if ($ExpectedSourceCommit -and (-not $hasCommit -or
        $manifest.sourceCommit -cne $ExpectedSourceCommit -or $manifest.sourceTree -cne $ExpectedSourceTree)) {
        throw 'Preview installer source checkout mismatch'
    }
    if ($ExpectedInputSha256 -and $manifest.inputSha256 -cne $ExpectedInputSha256.ToLowerInvariant()) {
        throw 'Preview installer payload differs from the previously tested executable'
    }
    return $manifest
}
