# Compile only the exact, already verified Wails preview executable.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $InputExe,
    [Parameter(Mandatory)] [ValidatePattern('^[a-fA-F0-9]{64}$')] [string] $ExpectedSha256,
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $MakeNsis,
    [ValidatePattern('^[a-f0-9]{40}$')] [string] $SourceCommit,
    [ValidatePattern('^[a-f0-9]{40}$')] [string] $SourceTree
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# These optional fields describe the validated CI checkout, not an
# Authenticode signature or proof of a reproducible local build.
if ([string]::IsNullOrEmpty($SourceCommit) -ne [string]::IsNullOrEmpty($SourceTree)) {
    throw 'Source commit and tree must be supplied together'
}

$inputFile = Get-Item -LiteralPath $InputExe
if ($inputFile.PSIsContainer -or $inputFile.Name -cne 'OpenBrowser-preview.exe' -or
    (($inputFile.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw 'Expected an ordinary OpenBrowser-preview.exe file'
}
$expected = $ExpectedSha256.ToLowerInvariant()
if ((Get-FileHash -LiteralPath $inputFile.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
    throw 'Preview executable hash does not match the tested input'
}
if (-not $MakeNsis) {
    $toolName = if ($IsWindows) { 'makensis.exe' } else { 'makensis' }
    $command = Get-Command $toolName -ErrorAction SilentlyContinue
    if ($command) { $MakeNsis = $command.Source }
    elseif ($IsWindows) { $MakeNsis = Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe' }
    else { throw 'Set -MakeNsis to the installed official NSIS compiler' }
}
$compiler = Get-Item -LiteralPath $MakeNsis
if ($compiler.PSIsContainer) { throw 'Expected the official NSIS compiler executable' }

# Use a private, fresh staging directory and verify the copied bytes again.
# A caller cannot mutate the original between verification and packaging.
$stage = Join-Path ([IO.Path]::GetTempPath()) ("openbrowser-preview-package-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $stage
$stagedExe = Join-Path $stage 'OpenBrowser-preview.exe'
$artifactName = 'OpenBrowser-Migration-Preview-x64-Setup.exe'
$stagedSetup = Join-Path $stage $artifactName
$manifestName = 'OpenBrowser-Migration-Preview-x64-Setup.json'
$stagedManifest = Join-Path $stage $manifestName
try {
    [IO.File]::Copy($inputFile.FullName, $stagedExe, $false)
    if ((Get-FileHash -LiteralPath $stagedExe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected) {
        throw 'Staged preview executable hash mismatch'
    }

    # Basic architecture and GUI executable sanity checks, not code signing.
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($stagedExe))
    try {
        if ($reader.BaseStream.Length -lt 256 -or $reader.ReadUInt16() -ne 0x5a4d) { throw 'Input is not a PE executable' }
        $reader.BaseStream.Position = 0x3c
        $peOffset = $reader.ReadUInt32()
        if ($peOffset -lt 64 -or [long]$peOffset + 94 -gt $reader.BaseStream.Length) { throw 'Invalid PE offset' }
        $reader.BaseStream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'Input must be Windows amd64' }
        $reader.BaseStream.Position = [long]$peOffset + 20
        $optionalSize = $reader.ReadUInt16()
        $characteristics = $reader.ReadUInt16()
        if ($optionalSize -lt 70 -or ($characteristics -band 2) -eq 0 -or ($characteristics -band 0x2000) -ne 0) {
            throw 'Input is not an executable PE image'
        }
        if ($reader.ReadUInt16() -ne 0x20b) { throw 'Expected PE32+' }
        $reader.BaseStream.Position = [long]$peOffset + 24 + 68
        if ($reader.ReadUInt16() -ne 2) { throw 'Expected GUI subsystem' }
    } finally { $reader.Dispose() }

    $prefix = if ($IsWindows) { '/' } else { '-' }
    $version = & $compiler.FullName "${prefix}VERSION"
    if ($LASTEXITCODE -ne 0) { throw 'Failed to identify NSIS version' }
    & $compiler.FullName "${prefix}V3" "${prefix}WX" "${prefix}NOCONFIG" "${prefix}DPREVIEW_EXE=$stagedExe" "${prefix}DPREVIEW_SHA256=$expected" "${prefix}DOUTPUT_FILE=$stagedSetup" (Join-Path $PSScriptRoot 'preview.nsi')
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $stagedSetup -PathType Leaf)) { throw 'NSIS compilation failed' }
    $setupHash = (Get-FileHash -LiteralPath $stagedSetup -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifestRecord = [ordered]@{
        schema = 1
        artifact = $artifactName
        setupSha256 = $setupHash
        inputFile = 'OpenBrowser-preview.exe'
        inputSha256 = $expected
        architecture = 'windows-amd64'
        compilerVersion = ($version -join ' ').Trim()
        signed = $false
        release = $false
    }
    if ($SourceCommit) {
        $manifestRecord['sourceCommit'] = $SourceCommit
        $manifestRecord['sourceTree'] = $SourceTree
    }
    $manifestRecord | ConvertTo-Json | Set-Content -Encoding utf8NoBOM -LiteralPath $stagedManifest

    $out = [IO.Path]::GetFullPath($OutputDirectory)
    $null = New-Item -ItemType Directory -Path $out -Force
    $destSetup = Join-Path $out $artifactName
    $destManifest = Join-Path $out $manifestName
    if ((Test-Path -LiteralPath $destSetup) -or (Test-Path -LiteralPath $destManifest)) {
        throw 'Refusing to overwrite an existing packaging artifact'
    }
    [IO.File]::Copy($stagedSetup, $destSetup, $false)
    [IO.File]::Copy($stagedManifest, $destManifest, $false)
    Write-Host "Unsigned preview setup: $destSetup"
    Write-Host "Setup SHA-256: $setupHash"
} finally {
    # Remove only known, privately staged build products.
    foreach ($file in @($stagedExe, $stagedSetup, $stagedManifest)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) { [IO.File]::Delete($file) }
    }
    [IO.Directory]::Delete($stage, $false)
}
